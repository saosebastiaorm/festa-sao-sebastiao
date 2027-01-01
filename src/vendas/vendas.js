/* =====================================================================
   FPSS 2027 — VENDAS: carrinho (vários itens por pedido), entrega
   parcial, controle de estoque, termo de retirada e caixa (PDV).

   Tudo que mexe em estoque/entrega passa por funções SQL atômicas no
   Supabase (fpss_*), criadas pelo arquivo
   database/2026-10-04-carrinho-estoque-caixa.sql — assim 15 caixas
   vendendo ao mesmo tempo não "atropelam" uns aos outros.

   registrarRotasVendas(app, deps) registra as rotas novas; as funções
   auxiliares exportadas são usadas também pelo server.js (criar-pix,
   verificar-pagamento, retirada, painel do cliente).
===================================================================== */

const lotesProduto = require("./lotes-produto");
const crypto = require("crypto");

const TERMO_VERSAO = "2026-10-04";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_QTD_ITEM = 100;
const MAX_ITENS_DIFERENTES = 30;

function arred(v) {
  return Math.round(Number(v || 0) * 100) / 100;
}

function intPos(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* Erros de RAISE EXCEPTION das funções SQL chegam com a mensagem pronta
   pra mostrar ao usuário; outros erros viram mensagem genérica. */
function mensagemErroSql(error, padrao) {
  const msg = error && (error.message || error.details);
  if (msg && error.code === "P0001") return msg;
  return padrao;
}

/* ---------------------------------------------------------------------
   ITENS: normaliza o carrinho que veio do navegador e confere com o banco.
   NUNCA usa preço vindo do navegador — sempre o preço do banco.
--------------------------------------------------------------------- */
/* produto "só na festa": pelo site só vende entre venda_inicio e venda_fim (datas de Rondônia).
   Sem datas = nunca pelo site. Produto normal: sempre. O caixa não usa esta regra. */
function hojeRondonia(agora) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Porto_Velho", year: "numeric", month: "2-digit", day: "2-digit" }).format(agora || new Date());
}
function vendaSiteLiberada(p, agora) {
  if (!p || p.so_na_festa !== true) return true;
  const ini = p.venda_inicio ? String(p.venda_inicio).slice(0, 10) : null;
  const fim = p.venda_fim ? String(p.venda_fim).slice(0, 10) : null;
  if (!ini && !fim) return false;
  const hoje = hojeRondonia(agora);
  return (!ini || hoje >= ini) && (!fim || hoje <= fim);
}

async function montarItensDoCarrinho(supabase, itensBrutos, { conferirEstoque = true } = {}) {

  if (!Array.isArray(itensBrutos) || !itensBrutos.length) {
    return { erro: "Sua lista de compras está vazia." };
  }

  /* junta itens repetidos do mesmo produto (e guarda o horário de
     retirada escolhido para cada produto, quando houver) */
  const porCodigo = new Map();
  const horarioPorCodigo = new Map();
  for (const bruto of itensBrutos) {
    const codigo = String(bruto?.codigo || bruto?.produto_codigo || "").trim().toUpperCase();
    const qtd = intPos(bruto?.quantidade);
    if (!codigo || !qtd) continue;
    porCodigo.set(codigo, (porCodigo.get(codigo) || 0) + qtd);
    const horario = String(bruto?.horario_retirada || "").trim();
    if (/^\d{2}:\d{2}$/.test(horario) && !horarioPorCodigo.has(codigo)) horarioPorCodigo.set(codigo, horario);
  }

  if (!porCodigo.size) return { erro: "Sua lista de compras está vazia." };
  if (porCodigo.size > MAX_ITENS_DIFERENTES) return { erro: "Itens demais no mesmo pedido." };

  const codigos = [...porCodigo.keys()];

  const { data: produtos, error } = await supabase
    .from("produtos")
    .select("id,codigo,nome,preco,ativo,estoque,imagem,descricao,exige_horario,so_na_festa,venda_inicio,venda_fim")
    .in("codigo", codigos);

  if (error) return { erro: "Erro ao conferir os produtos.", status: 500 };

  /* lotes de preço (só produtos que têm lotes ativos) */
  let lotesPorProduto = new Map();
  try {
    lotesPorProduto = await lotesProduto.carregarLotes(supabase, (produtos || []).map(p => p.id));
  } catch (e) {
    console.error("[LOTES]", e.message);
    return { erro: "Erro ao conferir os preços. Tente novamente.", status: 500 };
  }

  const itens = [];
  for (const codigo of codigos) {
    const produto = (produtos || []).find(p => p.codigo === codigo);
    const qtd = porCodigo.get(codigo);

    if (!produto || produto.ativo !== true) {
      return { erro: `Produto indisponível: ${codigo}.` };
    }
    if (qtd > MAX_QTD_ITEM) {
      return { erro: `Quantidade máxima por produto é ${MAX_QTD_ITEM}.` };
    }
    const disponivel = Number(produto.estoque || 0);
    if (conferirEstoque && qtd > disponivel) {
      return {
        erro: disponivel > 0
          ? `Estoque insuficiente de ${produto.nome}: restam ${disponivel}.`
          : `${produto.nome} esgotado.`,
        esgotado: produto.codigo
      };
    }

    const base = {
      produto_id: produto.id,
      produto_codigo: produto.codigo,
      produto_nome: produto.nome,
      exige_horario: produto.exige_horario === true,
      so_na_festa: produto.so_na_festa === true,
      venda_site_liberada: vendaSiteLiberada(produto),
      venda_inicio: produto.venda_inicio || null,
      venda_fim: produto.venda_fim || null,
      horario_retirada: produto.exige_horario === true ? (horarioPorCodigo.get(produto.codigo) || null) : null,
      imagem: produto.imagem || null,
      descricao: produto.descricao || null
    };

    const lotes = lotesPorProduto.get(produto.id);
    if (lotes && lotes.length) {
      /* produto com lotes: preço vem do lote vigente; compra grande divide em 2+ linhas */
      if (!lotes.some(l => l.vigente)) {
        return { erro: `${produto.nome}: vendas indisponíveis no momento (nenhum lote aberto).`, esgotado: produto.codigo };
      }
      const { faixas, faltou } = lotesProduto.alocarQuantidade(lotes, qtd);
      if (faltou > 0) {
        const restam = qtd - faltou;
        return {
          erro: `Restam apenas ${restam} unidade(s) de ${produto.nome} nos lotes abertos.`,
          esgotado: produto.codigo
        };
      }
      for (const f of faixas) {
        itens.push({
          ...base,
          preco_unitario: arred(f.lote.preco),
          quantidade: f.quantidade,
          lote_id: f.lote.id,
          lote_nome: f.lote.nome
        });
      }
    } else {
      itens.push({ ...base, preco_unitario: arred(produto.preco), quantidade: qtd });
    }
  }

  const total = arred(itens.reduce((s, i) => s + i.preco_unitario * i.quantidade, 0));
  const quantidadeTotal = itens.reduce((s, i) => s + i.quantidade, 0);

  return { itens, total, quantidadeTotal };
}

function cpfValido(cpf) {
  cpf = String(cpf || "").replace(/\D/g, "");
  if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false;
  let soma = 0;
  for (let i = 0; i < 9; i++) soma += Number(cpf[i]) * (10 - i);
  let d1 = (soma * 10) % 11; if (d1 === 10) d1 = 0;
  if (d1 !== Number(cpf[9])) return false;
  soma = 0;
  for (let i = 0; i < 10; i++) soma += Number(cpf[i]) * (11 - i);
  let d2 = (soma * 10) % 11; if (d2 === 10) d2 = 0;
  return d2 === Number(cpf[10]);
}

/* Na venda do caixa: vai ficar item pendente? (entregar < comprado) */
function vendaTemPendencia(itens, entregar) {
  if (!Array.isArray(entregar)) return false; // sem lista = entrega tudo
  /* soma por produto (um produto pode ter 2 linhas, de lotes diferentes) */
  const compradoPor = new Map();
  for (const i of itens) compradoPor.set(i.produto_codigo, (compradoPor.get(i.produto_codigo) || 0) + i.quantidade);
  return [...compradoPor.entries()].some(([codigo, comprado]) => {
    const e = entregar.find(x => String(x?.codigo || "").trim().toUpperCase() === codigo);
    return !e || intPos(e.quantidade) < comprado;
  });
}

/* Se todos os itens são do mesmo produto, devolve a primeira linha; senão null */
function itemUnico(itens) {
  if (!itens || !itens.length) return null;
  return itens.every(i => i.produto_codigo === itens[0].produto_codigo) ? itens[0] : null;
}

/* Produto como o site/caixa mostram: preço = lote atual; `lotes` = lotes abertos (para somar totais) */
function produtoComLotes(p, lotes) {
  const base = { ...p, disponivel: Math.max(Number(p.estoque || 0), 0), esgotado: Number(p.estoque || 0) <= 0 };
  if (!lotes || !lotes.length) return base;
  const atual = lotesProduto.loteAtual(lotes);
  if (!atual) return { ...base, tem_lotes: true, lotes: [], lote_atual: null, esgotado: true, sem_lote: true };
  const abertos = lotes.filter(l => l.vigente).map(lotesProduto.lotePublico);
  const saldo = lotesProduto.saldoTotal(lotes);
  const disponivel = Math.min(base.disponivel, saldo === Infinity ? base.disponivel : saldo);
  return {
    ...base,
    preco: atual.preco,
    tem_lotes: true,
    lote_atual: lotesProduto.lotePublico(atual),
    lotes: abertos,
    disponivel,
    esgotado: base.esgotado || disponivel <= 0
  };
}

function resumoItensTexto(itens) {
  const por = new Map();
  for (const i of itens || []) {
    const k = i.produto_codigo || i.produto_nome;
    const atual = por.get(k) || { nome: i.produto_nome, quantidade: 0 };
    atual.quantidade += i.quantidade;
    por.set(k, atual);
  }
  return [...por.values()].map(i => `${i.quantidade}x ${i.nome}`).join(" + ");
}

function itensParaSql(itens) {
  return itens.map(i => ({
    produto_id: i.produto_id,
    produto_codigo: i.produto_codigo,
    produto_nome: i.produto_nome,
    preco_unitario: i.preco_unitario,
    quantidade: i.quantidade,
    exige_horario: i.exige_horario,
    horario_retirada: i.horario_retirada || null
  }));
}

/* grava débito/crédito de cada parte em cartão (coluna pedido_pagamentos.cartao_tipo;
   SQL 2026-10-11b). Não mexe na função do banco: atualiza as linhas na ordem em que foram criadas. */
async function gravarTipoCartao(supabase, pedidoId, pagamentos) {
  try {
    const comTipo = (pagamentos || []).filter(p => p.forma === "cartao" && p.cartao_tipo);
    if (!comTipo.length) return;
    const { data: linhas, error } = await supabase
      .from("pedido_pagamentos").select("id,forma").eq("pedido_id", pedidoId).order("id", { ascending: true });
    if (error) { console.error("[CAIXA] tipo do cartão:", error.message); return; }
    const linhasCartao = (linhas || []).filter(l => l.forma === "cartao");
    for (let i = 0; i < linhasCartao.length && i < comTipo.length; i++) {
      const { error: e2 } = await supabase.from("pedido_pagamentos").update({ cartao_tipo: comTipo[i].cartao_tipo }).eq("id", linhasCartao[i].id);
      if (e2) { console.error("[CAIXA] tipo do cartão:", e2.message); return; }
    }
  } catch (e) { console.error("[CAIXA] tipo do cartão:", e.message); }
}

async function criarPedidoComItens(supabase, pedido, itens, prefixo, pagamentos, opId) {
  const args = {
    p_pedido: pedido,
    p_itens: itensParaSql(itens),
    p_prefixo: prefixo,
    p_pagamentos: Array.isArray(pagamentos) ? pagamentos : []
  };
  /* com opId (venda do caixa / modo offline) o pedido é criado UMA vez só por código de operação:
     reenviar a mesma venda devolve o pedido que já existe (SQL 2026-11-30-sync-offline) */
  const { data, error } = opId
    ? await supabase.rpc("fpss_criar_pedido_sync", { p_op_id: opId, ...args })
    : await supabase.rpc("fpss_criar_pedido", args);
  if (error || !data) {
    console.error("[VENDAS] ERRO fpss_criar_pedido:", error);
    return { erro: "Erro ao salvar pedido." };
  }
  if (!data.ja_existia) {
    await gravarTipoCartao(supabase, data.id, pagamentos);
    await lotesProduto.gravarLotesNosItens(supabase, data.id, itens);
  }
  return { id: data.id, codigo_pedido: data.codigo_pedido, ja_existia: data.ja_existia === true };
}

/* ---------------------------------------------------------------------
   ITENS + ENTREGAS de um ou vários pedidos (pra telas)
--------------------------------------------------------------------- */
async function anexarItens(supabase, pedidos, { comEntregas = false } = {}) {
  const lista = Array.isArray(pedidos) ? pedidos : [pedidos];
  const ids = lista.filter(Boolean).map(p => p.id);
  if (!ids.length) return lista;

  const { data: itens } = await supabase
    .from("pedido_itens")
    .select("id,pedido_id,produto_id,produto_codigo,produto_nome,preco_unitario,quantidade,quantidade_entregue,exige_horario,horario_retirada,lote_id,lote_nome")
    .in("pedido_id", ids)
    .order("id", { ascending: true });

  let entregas = [];
  if (comEntregas) {
    const { data } = await supabase
      .from("pedido_entregas")
      .select("id,pedido_id,pedido_item_id,quantidade,entregue_em,entregue_por_nome,origem")
      .in("pedido_id", ids)
      .order("entregue_em", { ascending: true });
    entregas = data || [];
  }

  for (const p of lista) {
    if (!p) continue;
    const meus = (itens || []).filter(i => i.pedido_id === p.id).map(i => ({
      ...i,
      quantidade_pendente: i.quantidade - i.quantidade_entregue
    }));
    p.itens = meus;
    p.resumo_itens = resumoItensTexto(meus);
    p.quantidade_pendente_total = meus.reduce((s, i) => s + i.quantidade_pendente, 0);
    if (comEntregas) {
      p.entregas = entregas
        .filter(e => e.pedido_id === p.id)
        .map(e => ({
          ...e,
          produto_nome: (meus.find(i => i.id === e.pedido_item_id) || {}).produto_nome || ""
        }));
    }
  }
  return lista;
}

/* ---------------------------------------------------------------------
   CONFIRMAÇÃO DE PAGAMENTO (única pra todo lugar: tela do Pix, caixa,
   retirada, painel admin e conferência automática em segundo plano)
--------------------------------------------------------------------- */
async function marcarPedidoComoPago(supabase, pedido) {

  let tokenRetirada = pedido.token_retirada;
  let qrCodeRetirada = pedido.qr_code_retirada;
  const atualizacao = {};

  if (pedido.status_pagamento !== "pago") {
    atualizacao.status_pagamento = "pago";
    atualizacao.status = "pago";
    atualizacao.data_pagamento = new Date();
  }

  if (!tokenRetirada || !qrCodeRetirada) {
    tokenRetirada = `RET-${pedido.codigo_pedido}-${Date.now()}`.replaceAll(" ", "");
    qrCodeRetirada = `${pedido.codigo_pedido}|${pedido.cpf || ""}|${tokenRetirada}`;
    atualizacao.token_retirada = tokenRetirada;
    atualizacao.qr_code_retirada = qrCodeRetirada;
  }

  if (Object.keys(atualizacao).length) {
    const { error } = await supabase.from("pedidos").update(atualizacao).eq("id", pedido.id);
    if (error) console.error("[VENDAS] Erro ao marcar pedido como pago:", error);
  }

  /* baixa o estoque disponível (a função SQL garante que é uma vez só) */
  if (!pedido.estoque_baixado) {
    const { error } = await supabase.rpc("fpss_baixar_estoque_pedido", { p_pedido_id: pedido.id });
    if (error) console.error("[VENDAS] Erro ao baixar estoque:", error);
  }

  return {
    ...pedido,
    ...atualizacao,
    status_pagamento: "pago",
    token_retirada: tokenRetirada,
    qr_code_retirada: qrCodeRetirada
  };
}

/* Consulta o Sicredi e, se pago, confirma. Devolve o pedido atualizado. */
async function conferirPagamentoPedido(supabase, consultarPix, pedido) {
  if (!pedido || !pedido.txid) return { pedido, statusSicredi: null };
  if (pedido.status_pagamento === "pago") {
    if (!pedido.estoque_baixado) pedido = await marcarPedidoComoPago(supabase, pedido);
    return { pedido, statusSicredi: "CONCLUIDA" };
  }
  try {
    const pagamento = await consultarPix(pedido.txid);
    if (pagamento && pagamento.status === "CONCLUIDA") {
      return { pedido: await marcarPedidoComoPago(supabase, pedido), statusSicredi: "CONCLUIDA" };
    }
    return { pedido, statusSicredi: pagamento ? pagamento.status : null };
  } catch (erro) {
    console.error("[VENDAS] Falha ao consultar Pix", pedido.txid, erro.message);
    return { pedido, statusSicredi: null, falhou: true };
  }
}

/* Conferência automática: pedidos com Pix pendente criados nas últimas
   horas. Resolve o caso de quem pagou e fechou a página antes da
   confirmação (o estoque e o status ficariam errados). */
function iniciarConferenciaAutomatica(supabase, consultarPix) {
  let rodando = false;
  const rodar = async () => {
    if (rodando) return;
    rodando = true;
    try {
      const desde = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
      const { data: pendentes } = await supabase
        .from("pedidos")
        .select("*")
        .neq("status_pagamento", "pago")
        .not("txid", "is", null)
        .is("reembolsado_em", null)
        .neq("status", "cancelado")
        .gte("created_at", desde)
        .order("id", { ascending: false })
        .limit(40);

      for (const pedido of pendentes || []) {
        await conferirPagamentoPedido(supabase, consultarPix, pedido);
      }

      /* pagos cujo estoque ainda não baixou (ex.: falha momentânea) */
      const { data: semBaixa } = await supabase
        .from("pedidos")
        .select("id,estoque_baixado")
        .eq("status_pagamento", "pago")
        .eq("estoque_baixado", false)
        .is("reembolsado_em", null)
        .limit(40);
      for (const p of semBaixa || []) {
        await supabase.rpc("fpss_baixar_estoque_pedido", { p_pedido_id: p.id });
      }
    } catch (erro) {
      console.error("[VENDAS] Erro na conferência automática:", erro.message);
    } finally {
      rodando = false;
    }
  };
  setTimeout(rodar, 20 * 1000);
  return setInterval(rodar, 2 * 60 * 1000);
}

/* ---------------------------------------------------------------------
   ENTREGA (retirada e caixa)
--------------------------------------------------------------------- */
async function registrarEntrega(supabase, pedido, itensEntrega, usuario, origem) {

  let itens = itensEntrega;

  /* sem lista = entrega tudo que falta (compatível com a tela antiga) */
  if (!Array.isArray(itens) || !itens.length) {
    const { data } = await supabase
      .from("pedido_itens")
      .select("id,quantidade,quantidade_entregue")
      .eq("pedido_id", pedido.id);
    itens = (data || [])
      .map(i => ({ item_id: i.id, quantidade: i.quantidade - i.quantidade_entregue }))
      .filter(i => i.quantidade > 0);
  }

  itens = itens
    .map(i => ({ item_id: Number(i.item_id), quantidade: intPos(i.quantidade) }))
    .filter(i => i.item_id && i.quantidade > 0);

  if (!itens.length) {
    return { erro: "Nenhuma quantidade informada para entrega." };
  }

  const { data, error } = await supabase.rpc("fpss_registrar_entrega", {
    p_pedido_id: pedido.id,
    p_itens: itens,
    p_usuario_id: usuario?.id || null,
    p_usuario_nome: usuario?.nome || null,
    p_origem: origem || "retirada"
  });

  if (error) {
    console.error("[VENDAS] Erro ao registrar entrega:", error);
    return { erro: mensagemErroSql(error, "Erro ao registrar a entrega.") };
  }
  return { resultado: data };
}

/* ---------------------------------------------------------------------
   CAIXA — confere a lista de pagamentos de uma venda
   forma única: [{forma, valor: total, valor_recebido?}]
   dividido   : várias linhas; soma dos valores = total; no máximo 1 Pix
                e 1 dinheiro (o troco sai do dinheiro)
--------------------------------------------------------------------- */
function montarPagamentosCaixa(body, total) {
  const formasValidas = ["dinheiro", "pix", "cartao"];
  let brutos;

  if (body?.forma_pagamento === "misto" || Array.isArray(body?.pagamentos)) {
    brutos = Array.isArray(body?.pagamentos) ? body.pagamentos : [];
  } else if (formasValidas.includes(body?.forma_pagamento)) {
    brutos = [{ forma: body.forma_pagamento, valor: total, valor_recebido: body.valor_recebido, cartao_tipo: body.cartao_tipo }];
  } else {
    return { erro: "Escolha a forma de pagamento." };
  }

  const pagamentos = [];
  for (const b of brutos) {
    const forma = String(b?.forma || "");
    const valor = arred(b?.valor);
    if (!formasValidas.includes(forma)) return { erro: "Forma de pagamento inválida." };
    if (!(valor > 0)) return { erro: "Cada pagamento precisa ter valor maior que zero." };
    const linha = { forma, valor, valor_recebido: null, troco: null };
    if (forma === "cartao") {
      const tipo = String(b?.cartao_tipo || "").toLowerCase();
      if (!["debito", "credito"].includes(tipo)) return { erro: "Informe se o cartão é débito ou crédito." };
      linha.cartao_tipo = tipo;
    }
    if (forma === "dinheiro") {
      const recebido = b?.valor_recebido === undefined || b?.valor_recebido === null || b?.valor_recebido === ""
        ? valor
        : arred(b.valor_recebido);
      if (recebido < valor) return { erro: "Valor recebido em dinheiro menor que a parte em dinheiro." };
      linha.valor_recebido = recebido;
      linha.troco = arred(recebido - valor);
    }
    pagamentos.push(linha);
  }

  if (!pagamentos.length) return { erro: "Informe as formas de pagamento." };
  if (pagamentos.filter(p => p.forma === "pix").length > 1) return { erro: "Use no máximo um Pix por venda." };
  if (pagamentos.filter(p => p.forma === "dinheiro").length > 1) return { erro: "Junte as partes em dinheiro numa só." };

  const soma = arred(pagamentos.reduce((s, p) => s + p.valor, 0));
  if (Math.abs(soma - total) > 0.001) {
    return { erro: `A soma dos pagamentos (R$ ${soma.toFixed(2).replace(".", ",")}) não fecha com o total (R$ ${total.toFixed(2).replace(".", ",")}).` };
  }

  const dinheiro = pagamentos.find(p => p.forma === "dinheiro");
  const pix = pagamentos.find(p => p.forma === "pix");

  return {
    pagamentos,
    forma: pagamentos.length > 1 ? "misto" : pagamentos[0].forma,
    valorPix: pix ? pix.valor : 0,
    valorRecebido: dinheiro ? dinheiro.valor_recebido : null,
    troco: dinheiro ? dinheiro.troco : null
  };
}

/* ---------------------------------------------------------------------
   CAIXA — resumo de uma sessão
--------------------------------------------------------------------- */
/* ---------------------------------------------------------------------
   FICHAS DO CAIXA (SQL 2026-12-03-caixa-fichas.sql)
   Por produto: vendidas, entregues no caixa, pendentes (Retirada),
   recebidas e sobra contada. Conta que tem que bater:
     recebidas − entregues no caixa = sobra
--------------------------------------------------------------------- */
async function produtosDaSessao(supabase, sessao, pagas) {
  const porCodigo = new Map();
  const linha = (codigo, nome) => {
    let l = porCodigo.get(codigo);
    if (!l) porCodigo.set(codigo, l = { codigo, nome: nome || codigo, vendidas: 0, valor: 0, entregues_caixa: 0, pendentes: 0, recebidas: 0, sobra: null });
    if (nome && l.nome === codigo) l.nome = nome;
    return l;
  };
  const ids = pagas.map(v => v.id);
  if (ids.length) {
    const { data: itens } = await supabase.from("pedido_itens")
      .select("id,pedido_id,produto_codigo,produto_nome,preco_unitario,quantidade,quantidade_entregue")
      .in("pedido_id", ids).limit(10000);
    const { data: entregas } = await supabase.from("pedido_entregas")
      .select("pedido_item_id,quantidade,origem").in("pedido_id", ids).eq("origem", "caixa").limit(10000);
    const itemPor = new Map((itens || []).map(i => [i.id, i]));
    for (const i of itens || []) {
      const l = linha(i.produto_codigo, i.produto_nome);
      l.vendidas += Number(i.quantidade || 0);
      l.valor = arred(l.valor + Number(i.preco_unitario || 0) * Number(i.quantidade || 0));
      l.pendentes += Math.max(0, Number(i.quantidade || 0) - Number(i.quantidade_entregue || 0));
    }
    for (const e of entregas || []) {
      const i = itemPor.get(e.pedido_item_id);
      if (i) linha(i.produto_codigo, i.produto_nome).entregues_caixa += Number(e.quantidade || 0);
    }
  }
  let fichasAtivas = true, temSobra = false;
  const { data: fichas, error } = await supabase.from("caixa_fichas")
    .select("id,tipo,produto_codigo,produto_nome,quantidade,created_at,lancador_nome").eq("sessao_id", sessao.id).order("id");
  if (error) fichasAtivas = false;
  for (const f of fichas || []) {
    const l = linha(f.produto_codigo, f.produto_nome);
    if (f.tipo === "recebida") l.recebidas += Number(f.quantidade || 0);
    else if (f.tipo === "retirada") l.recebidas -= Number(f.quantidade || 0);   /* SQL 2026-12-06 */
    else if (f.tipo === "sobra") { l.sobra = (l.sobra || 0) + Number(f.quantidade || 0); temSobra = true; }
  }
  /* vendas sem ficha (SQL 2026-12-05) */
  const { data: semF } = await supabase.from("caixa_sem_ficha").select("produto_codigo,produto_nome,quantidade").eq("sessao_id", sessao.id);
  for (const x of semF || []) { const l = linha(x.produto_codigo, x.produto_nome); l.sem_ficha = (l.sem_ficha || 0) + Number(x.quantidade || 0); }
  const produtos = [...porCodigo.values()].map(l => {
    const esperado = l.recebidas - l.entregues_caixa;
    /* produto sem ficha recebida nem contada: fora da conferência (não controlado por ficha) */
    const controlado = l.recebidas > 0 || l.sobra !== null;
    return { ...l, sem_ficha: l.sem_ficha || 0, saldo: Math.max(0, esperado), controlado, sobra_esperada: esperado, diferenca: temSobra && controlado ? (l.sobra || 0) - esperado : null };
  }).sort((a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR"));
  return {
    produtos,
    fichas: {
      ativas: fichasAtivas,
      recebidas_informadas: (fichas || []).some(f => f.tipo === "recebida"),
      sobra_contada: temSobra,
      lancamentos: (fichas || []).filter(f => f.tipo === "recebida" || f.tipo === "retirada").map(f => ({ id: f.id, tipo: f.tipo, produto_nome: f.produto_nome || f.produto_codigo, quantidade: f.tipo === "retirada" ? -Number(f.quantidade || 0) : f.quantidade, em: f.created_at, por: f.lancador_nome }))
    }
  };
}

/* fichas vindas da tela: [{codigo, quantidade}] → linhas válidas, com o nome do produto */
async function lerFichasInformadas(supabase, lista) {
  const brutas = (Array.isArray(lista) ? lista : []).slice(0, 100)
    .map(x => ({ codigo: String(x?.codigo || "").trim().slice(0, 40), quantidade: Math.floor(Number(x?.quantidade)) }))
    .filter(x => x.codigo && Number.isFinite(x.quantidade) && x.quantidade >= 0 && x.quantidade <= 100000);
  if (!brutas.length) return [];
  const { data: prods } = await supabase.from("produtos").select("codigo,nome").in("codigo", brutas.map(x => x.codigo));
  const nome = new Map((prods || []).map(p => [p.codigo, p.nome]));
  return brutas.filter(x => nome.has(x.codigo)).map(x => ({ ...x, nome: nome.get(x.codigo) }));
}
async function gravarFichas(supabase, sessaoId, tipo, fichas, quem) {
  if (!fichas.length) return { ok: true };
  if (tipo === "sobra") await supabase.from("caixa_fichas").delete().eq("sessao_id", sessaoId).eq("tipo", "sobra");
  const linhas = fichas.filter(f => tipo === "sobra" || f.quantidade > 0)
    .map(f => ({ sessao_id: sessaoId, tipo, produto_codigo: f.codigo, produto_nome: f.nome, quantidade: f.quantidade, lancador_nome: quem || null }));
  if (!linhas.length) return { ok: true };
  const { error } = await supabase.from("caixa_fichas").insert(linhas);
  if (error) { console.error("[CAIXA] fichas:", error.message); return { ok: false, aviso: "As fichas não foram gravadas (rode o SQL 2026-12-03-caixa-fichas.sql)." }; }
  return { ok: true };
}

async function resumoSessaoCaixa(supabase, sessao, opcoes = {}) {

  const { data: vendas } = await supabase
    .from("pedidos")
    .select("id,codigo_pedido,valor_total,forma_pagamento,status_pagamento,status_retirada,reembolsado_em,created_at,nome,valor_recebido,troco")
    .eq("caixa_sessao_id", sessao.id)
    .order("id", { ascending: false });

  const { data: movimentos } = await supabase
    .from("caixa_movimentos")
    .select("*")
    .eq("sessao_id", sessao.id)
    .order("id", { ascending: true });

  const pagas = (vendas || []).filter(v => v.status_pagamento === "pago" && !v.reembolsado_em);

  /* totais por forma vêm das linhas de pagamento (venda dividida conta
     cada parte na sua forma); venda sem linhas usa a forma do pedido */
  let linhasPagamento = [];
  if (pagas.length) {
    let r = await supabase
      .from("pedido_pagamentos")
      .select("pedido_id,forma,valor,cartao_tipo")
      .in("pedido_id", pagas.map(v => v.id));
    if (r.error) { /* coluna cartao_tipo ainda não criada */
      r = await supabase.from("pedido_pagamentos").select("pedido_id,forma,valor").in("pedido_id", pagas.map(v => v.id));
    }
    linhasPagamento = r.data || [];
  }
  const comLinhas = new Set(linhasPagamento.map(l => l.pedido_id));
  const soma = forma => arred(
    linhasPagamento.filter(l => l.forma === forma).reduce((s, l) => s + Number(l.valor || 0), 0) +
    pagas.filter(v => !comLinhas.has(v.id) && v.forma_pagamento === forma).reduce((s, v) => s + Number(v.valor_total || 0), 0)
  );

  const totalDinheiro = soma("dinheiro");
  const totalPix = soma("pix");
  const totalCartao = soma("cartao");
  const cartaoPorTipo = tipo => arred(linhasPagamento.filter(l => l.forma === "cartao" && l.cartao_tipo === tipo).reduce((s, l) => s + Number(l.valor || 0), 0));
  const cartaoDebito = cartaoPorTipo("debito");
  const cartaoCredito = cartaoPorTipo("credito");
  const sangrias = arred((movimentos || []).filter(m => m.tipo === "sangria").reduce((s, m) => s + Number(m.valor), 0));
  const suprimentos = arred((movimentos || []).filter(m => m.tipo === "suprimento").reduce((s, m) => s + Number(m.valor), 0));
  const dinheiroEsperado = arred(Number(sessao.troco_inicial || 0) + totalDinheiro + suprimentos - sangrias);
  const extra = opcoes.produtos ? await produtosDaSessao(supabase, sessao, pagas) : {};

  return {
    ...extra,
    sessao,
    vendas: vendas || [],
    movimentos: movimentos || [],
    totais: {
      quantidade_vendas: pagas.length,
      dinheiro: totalDinheiro,
      pix: totalPix,
      cartao: totalCartao,
      cartao_debito: cartaoDebito,
      cartao_credito: cartaoCredito,
      cartao_sem_tipo: arred(totalCartao - cartaoDebito - cartaoCredito),
      geral: arred(totalDinheiro + totalPix + totalCartao),
      sangrias,
      suprimentos,
      troco_inicial: arred(sessao.troco_inicial),
      dinheiro_esperado: dinheiroEsperado,
      pendentes_pix: (vendas || []).filter(v => (v.forma_pagamento === "pix" || v.forma_pagamento === "misto") && v.status_pagamento !== "pago" && v.status_pagamento !== "cancelado").length
    }
  };
}

/* =====================================================================
   ROTAS
===================================================================== */
function registrarRotasVendas(app, deps) {

  const {
    supabase,
    criarPix,
    consultarPix,
    verificarAdminBackend,
    exigirPagina,
    verificarAcessoRetirada,
    limitadorOperador,
    sanitizarTexto,
    codigoPedidoValido,
    cartelas: cartelasDeps
  } = deps;

  /* Caixa: quem tem a tela "Caixa" liberada no perfil (cada um com o próprio login) */
  const acessoCaixa = [verificarAcessoRetirada, limitadorOperador];

  function usuarioDaReq(req) {
    return {
      id: req.usuarioAdmin?.id || null,
      nome: req.nomeUsuario || req.usuarioAdmin?.email || "Equipe",
      email: req.usuarioAdmin?.email || null
    };
  }

  async function sessaoAberta(usuarioId) {
    const { data } = await supabase
      .from("caixa_sessoes")
      .select("*")
      .eq("usuario_id", usuarioId)
      .eq("status", "aberto")
      .maybeSingle();
    return data || null;
  }

  async function buscarVendaDoCaixa(req, id) {
    const { data: pedido } = await supabase
      .from("pedidos")
      .select("*")
      .eq("id", Number(id))
      .eq("origem", "caixa")
      .maybeSingle();
    if (!pedido) return null;
    /* padrão só mexe nas próprias vendas; admin em qualquer uma */
    if (req.papelUsuario !== "admin" && pedido.vendedor_id !== req.usuarioAdmin.id) return null;
    return pedido;
  }

  /* ----------------------- CAIXA: PRODUTOS ------------------------ */
  function comLotesPublico(p, lotes) { return produtoComLotes(p, lotes); }
  app.get("/caixa/produtos", ...acessoCaixa, async (req, res) => {
    const { data, error } = await supabase
      .from("produtos")
      .select("id,codigo,nome,preco,imagem,estoque,exige_horario,ordem,categoria")
      .eq("ativo", true)
      .order("ordem", { ascending: true });
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao carregar produtos." });
    let lotesMapa = new Map();
    try { lotesMapa = await lotesProduto.carregarLotes(supabase, (data || []).map(p => p.id)); }
    catch (e) { console.error("[LOTES]", e.message); }
    return res.json({
      sucesso: true,
      produtos: (data || []).map(p => comLotesPublico(p, lotesMapa.get(p.id)))
    });
  });

  /* ----------------------- CAIXA: SESSÃO -------------------------- */
  app.get("/caixa/sessao", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const sessao = await sessaoAberta(u.id);
    if (!sessao) return res.json({ sucesso: true, aberta: false, operador: u.nome, papel: req.papelUsuario });
    const resumo = await resumoSessaoCaixa(supabase, sessao, { produtos: req.query.produtos === "1" });
    return res.json({ sucesso: true, aberta: true, operador: u.nome, papel: req.papelUsuario, ...resumo });
  });

  app.post("/caixa/abrir", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const trocoInicial = arred(req.body?.troco_inicial);
    if (trocoInicial < 0 || trocoInicial > 100000) {
      return res.status(400).json({ sucesso: false, erro: "Valor de troco inicial inválido." });
    }
    const existente = await sessaoAberta(u.id);
    if (existente) return res.json({ sucesso: true, sessao: existente, ja_aberta: true });

    /* número do caixa (Caixa 1, Caixa 2...) — não pode estar aberto em outro login */
    const numero = Math.floor(Number(req.body?.numero));
    if (!Number.isFinite(numero) || numero < 1 || numero > 99) {
      return res.status(400).json({ sucesso: false, erro: "Informe o número do caixa (1 a 99)." });
    }
    /* fichas preparadas pelo administrador para este número: sem elas o caixa não abre
       (se o SQL 2026-12-03 ainda não foi rodado, segue como antes) */
    const imp = await impressaoDoCaixa(numero);
    const prep = imp.imprime ? { ativa: false, lista: [] } : await fichasPreparadas(numero);
    if (prep.ativa && !prep.lista.length) {
      return res.status(409).json({ sucesso: false, sem_fichas: true, erro: `O administrador ainda não entregou as fichas para o Caixa ${numero}. Peça para ele lançar em Caixas → Entregar fichas.` });
    }
    const { data: ocupado } = await supabase
      .from("caixa_sessoes")
      .select("id,usuario_nome")
      .eq("status", "aberto")
      .eq("numero", numero)
      .maybeSingle();
    if (ocupado) {
      return res.status(409).json({ sucesso: false, erro: `O Caixa ${numero} já está aberto com ${ocupado.usuario_nome || "outra pessoa"}. Escolha outro número.` });
    }

    const { data, error } = await supabase
      .from("caixa_sessoes")
      .insert([{ usuario_id: u.id, usuario_nome: u.nome, usuario_email: u.email, troco_inicial: trocoInicial, numero, ...(imp.imprime ? { imprime: true } : {}) }])
      .select()
      .single();
    if (error && error.code === "23505") {
      return res.status(409).json({ sucesso: false, erro: `O Caixa ${numero} acabou de ser aberto por outra pessoa. Escolha outro número.` });
    }
    if (error) {
      console.error("[CAIXA] erro abrir:", error);
      return res.status(500).json({ sucesso: false, erro: "Erro ao abrir o caixa." });
    }
    /* as fichas preparadas pelo administrador passam a ser deste turno */
    let aviso = null;
    if (prep.lista.length) {
      const { data: usadas } = await supabase.from("caixa_fichas_preparadas")
        .update({ usado_sessao_id: data.id }).in("id", prep.lista.map(x => x.id)).is("usado_sessao_id", null).select("*");
      const gf = await gravarFichas(supabase, data.id, "recebida",
        (usadas || []).map(x => ({ codigo: x.produto_codigo, nome: x.produto_nome, quantidade: x.quantidade })),
        `${(usadas && usadas[0] && usadas[0].preparado_por) || "administrador"} → ${u.nome}`);
      aviso = gf.aviso || null;
    }
    return res.json({ sucesso: true, sessao: data, aviso });
  });

  /* ------------- IMPRESSÃO DA FICHA (SQL 2026-12-23-caixa-impressao.sql) -------------
     Caixa com impressão ligada: não usa fichas de papel; cada venda paga imprime
     1 papel. A 2ª via em diante só sai com o PIN do administrador. */
  async function impressaoDoCaixa(numero) {
    const { data, error } = await supabase.from("caixa_impressao_config").select("imprime").eq("caixa_numero", numero).maybeSingle();
    if (error) return { ativa: false, imprime: false };
    return { ativa: true, imprime: !!(data && data.imprime) };
  }
  const hashPin = (pin, sal) => crypto.scryptSync(String(pin), sal, 32).toString("hex");
  async function lerPin() {
    const { data, error } = await supabase.from("caixa_config").select("valor").eq("chave", "pin_reimpressao").maybeSingle();
    if (error || !data || !data.valor) return null;
    const [sal, hash] = String(data.valor).split(":");
    return sal && hash ? { sal, hash } : null;
  }
  const errosPin = new Map();   /* usuário → { n, ate } (5 erros = espera 10 min) */
  function pinBloqueado(uid) { const e = errosPin.get(uid); return e && e.n >= 5 && e.ate > Date.now(); }
  function errouPin(uid) { const e = errosPin.get(uid) || { n: 0, ate: 0 }; if (e.ate < Date.now()) e.n = 0; e.n++; e.ate = Date.now() + 10 * 60 * 1000; errosPin.set(uid, e); }

  /* o que saiu no caixa (entregue), somado por produto (um produto pode ter 2 linhas de lote).
     A ficha impressa vale só para isso; o pendente continua com o QR da Retirada. */
  async function itensPorProduto(pedidoId) {
    const { data } = await supabase.from("pedido_itens").select("produto_codigo,produto_nome,quantidade_entregue").eq("pedido_id", pedidoId);
    const m = new Map();
    for (const i of data || []) {
      const l = m.get(i.produto_codigo) || { codigo: i.produto_codigo, nome: i.produto_nome || i.produto_codigo, quantidade: 0 };
      l.quantidade += Number(i.quantidade_entregue || 0);
      m.set(i.produto_codigo, l);
    }
    return [...m.values()].filter(l => l.quantidade > 0);
  }
  /* fichas em uso (não anuladas): a via mais alta de cada parte */
  async function fichasEmUso(pedidoId) {
    const { data, error } = await supabase.from("pedido_impressoes").select("parte,via,itens,created_at,impresso_por,autorizado_por")
      .eq("pedido_id", pedidoId).eq("anulada", false).order("via", { ascending: true });
    if (error) return { erro: error };
    const porParte = new Map();
    (data || []).forEach(r => porParte.set(r.parte || "", r));
    return { lista: [...porParte.values()].sort((a, b) => String(a.parte).localeCompare(String(b.parte))) };
  }
  const SEM_SQL = "A impressão ainda não está ativa no servidor (falta rodar o SQL 2026-12-23-caixa-impressao.sql).";

  /* conferir o PIN da 2ª via (5 erros = espera 10 min) */
  async function conferirPin(req, res, u) {
    if (pinBloqueado(u.id)) { res.status(429).json({ sucesso: false, erro: "Muitas tentativas erradas. Espere 10 minutos." }); return false; }
    const pin = await lerPin();
    if (!pin) { res.status(400).json({ sucesso: false, erro: "O administrador ainda não cadastrou o PIN da 2ª via (Caixas → 🖨️ Impressão)." }); return false; }
    const dado = String(req.body?.pin || "").trim();
    const ok = /^[0-9]{4,8}$/.test(dado) && crypto.timingSafeEqual(Buffer.from(hashPin(dado, pin.sal), "hex"), Buffer.from(pin.hash, "hex"));
    if (!ok) { errouPin(u.id); res.status(403).json({ sucesso: false, erro: "PIN errado." }); return false; }
    errosPin.delete(u.id);
    return true;
  }

  /* fichas em uso de uma venda (para 2ª via e troca) */
  app.get("/caixa/venda/:id/fichas", ...acessoCaixa, async (req, res) => {
    const pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    const f = await fichasEmUso(pedido.id);
    if (f.erro) return res.json({ sucesso: true, ativa: false, fichas: [], itens: await itensPorProduto(pedido.id) });
    return res.json({ sucesso: true, ativa: true, fichas: f.lista, itens: await itensPorProduto(pedido.id) });
  });

  /* imprimir: 1ª via livre; outra via da mesma parte só com o PIN do administrador */
  app.post("/caixa/venda/:id/impressao", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    if (pedido.status_pagamento !== "pago") return res.status(400).json({ sucesso: false, erro: "A venda ainda não está paga." });
    const f = await fichasEmUso(pedido.id);
    if (f.erro) {
      /* SQL ainda não rodou: deixa sair a 1ª via, sem registro */
      if (req.body?.reimpressao) return res.status(503).json({ sucesso: false, erro: SEM_SQL });
      return res.json({ sucesso: true, via: 1, parte: "", itens: await itensPorProduto(pedido.id), sem_registro: true });
    }
    const parte = String(req.body?.parte || "").trim().toUpperCase().slice(0, 2);
    const atual = f.lista.find(x => (x.parte || "") === parte);
    let via = 1, itens, autorizado = null;
    if (!f.lista.length) {
      if (parte) return res.status(400).json({ sucesso: false, erro: "Ficha não encontrada." });
      itens = await itensPorProduto(pedido.id);
    } else {
      if (!atual) return res.status(400).json({ sucesso: false, erro: "Essa ficha não existe ou foi anulada." });
      if (!req.body?.reimpressao) return res.status(409).json({ sucesso: false, ja_impressa: true, via: atual.via, erro: "Esta ficha já foi impressa. Para outra via, peça a autorização do administrador." });
      if (!(await conferirPin(req, res, u))) return;
      via = Number(atual.via) + 1;
      itens = atual.itens;
      autorizado = "PIN do administrador";
    }
    const motivo = String(req.body?.motivo || "").trim().slice(0, 200) || null;
    const { error: ei } = await supabase.from("pedido_impressoes").insert([{ pedido_id: pedido.id, codigo_pedido: pedido.codigo_pedido, parte, via, itens,
      sessao_id: pedido.caixa_sessao_id || null, impresso_por: u.nome, autorizado_por: autorizado, motivo }]);
    if (ei) {
      if (ei.code === "23505") return res.status(409).json({ sucesso: false, ja_impressa: true, erro: "Esta via acabou de ser impressa. Tente de novo." });
      console.error("[CAIXA] impressão:", ei.message);
      return res.status(500).json({ sucesso: false, erro: "Não foi possível registrar a impressão." });
    }
    return res.json({ sucesso: true, via, parte, itens, autorizado_por: autorizado });
  });

  /* TROCA DE FICHA: o cliente devolve a(s) ficha(s) no caixa; elas são anuladas e
     saem fichas novas separadas (0127-A, 0127-B...) com as quantidades que ele quer.
     A soma das partes tem que ser igual ao que foi comprado. Só com internet. */
  app.post("/caixa/venda/:id/dividir", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    if (pedido.status_pagamento !== "pago") return res.status(400).json({ sucesso: false, erro: "A venda ainda não está paga." });
    if (req.body?.recebi_fichas !== true) return res.status(400).json({ sucesso: false, erro: "Recolha a ficha antiga do cliente antes de trocar." });
    const f = await fichasEmUso(pedido.id);
    if (f.erro) return res.status(503).json({ sucesso: false, erro: SEM_SQL });
    const comprados = await itensPorProduto(pedido.id);
    const nomePor = new Map(comprados.map(i => [i.codigo, i.nome]));
    const brutas = Array.isArray(req.body?.partes) ? req.body.partes : [];
    const partes = brutas.map(p => (Array.isArray(p) ? p : []).map(e => ({ codigo: String(e?.codigo || "").trim().toUpperCase(), quantidade: Math.floor(Number(e?.quantidade || 0)) }))
      .filter(e => e.quantidade > 0)).filter(p => p.length);
    if (!partes.length || partes.length > 10) return res.status(400).json({ sucesso: false, erro: "Separe em 1 a 10 fichas." });
    const soma = {};
    for (const p of partes) for (const e of p) {
      if (!nomePor.has(e.codigo)) return res.status(400).json({ sucesso: false, erro: "Produto que não está nesta venda: " + e.codigo });
      soma[e.codigo] = (soma[e.codigo] || 0) + e.quantidade;
    }
    for (const c of comprados) if ((soma[c.codigo] || 0) !== c.quantidade) {
      return res.status(400).json({ sucesso: false, erro: `${c.nome}: as fichas somam ${soma[c.codigo] || 0}, mas a ficha tinha ${c.quantidade}.` });
    }
    /* letras novas, sem repetir as já usadas nesta venda (a ficha velha nunca vale de novo) */
    const { data: usadas } = await supabase.from("pedido_impressoes").select("parte").eq("pedido_id", pedido.id);
    const usadasSet = new Set((usadas || []).map(r => r.parte).filter(Boolean));
    const letras = [];
    for (let k = 0; letras.length < partes.length && k < 26 * 27; k++) {
      const l = k < 26 ? String.fromCharCode(65 + k) : String.fromCharCode(65 + Math.floor(k / 26) - 1) + String.fromCharCode(65 + (k % 26));
      if (!usadasSet.has(l)) letras.push(l);
    }
    const agora = new Date().toISOString();
    const anteriores = f.lista.map(x => x.parte ? `${x.parte}` : "única");
    const { error: ea } = await supabase.from("pedido_impressoes").update({ anulada: true, anulada_por: u.nome, anulada_em: agora })
      .eq("pedido_id", pedido.id).eq("anulada", false);
    if (ea) return res.status(500).json({ sucesso: false, erro: "Não foi possível anular a ficha antiga." });
    const motivo = String(req.body?.motivo || "").trim().slice(0, 200) || "Troca de ficha";
    const linhas = partes.map((p, k) => ({ pedido_id: pedido.id, codigo_pedido: pedido.codigo_pedido, parte: letras[k], via: 1,
      itens: p.map(e => ({ codigo: e.codigo, nome: nomePor.get(e.codigo), quantidade: e.quantidade })),
      sessao_id: pedido.caixa_sessao_id || null, impresso_por: u.nome, motivo }));
    const { error: ei } = await supabase.from("pedido_impressoes").insert(linhas);
    if (ei) {
      console.error("[CAIXA] troca de ficha:", ei.message);
      return res.status(500).json({ sucesso: false, erro: "As fichas antigas foram anuladas, mas as novas não foram gravadas. Tente de novo." });
    }
    return res.json({ sucesso: true, anuladas: anteriores, fichas: linhas.map(l => ({ parte: l.parte, via: 1, itens: l.itens })), total_partes: linhas.length });
  });

  /* ADMIN: impressão ligada por caixa + PIN da 2ª via */
  app.get("/admin/caixas/impressao", exigirPagina("caixas"), async (req, res) => {
    const { data, error } = await supabase.from("caixa_impressao_config").select("caixa_numero,imprime,atualizado_por,atualizado_em").order("caixa_numero");
    if (error) return res.json({ sucesso: true, ativa: false, caixas: [], pin_definido: false });
    return res.json({ sucesso: true, ativa: true, caixas: data || [], pin_definido: !!(await lerPin()) });
  });
  app.post("/admin/caixas/impressao", exigirPagina("caixas_fichas"), async (req, res) => {
    const adm = usuarioDaReq(req);
    const numero = Math.floor(Number(req.body?.numero));
    if (!(numero >= 1 && numero <= 99)) return res.status(400).json({ sucesso: false, erro: "Número do caixa inválido (1 a 99)." });
    const { error } = await supabase.from("caixa_impressao_config").upsert({ caixa_numero: numero, imprime: req.body?.imprime === true,
      atualizado_por: adm.nome, atualizado_em: new Date().toISOString() }, { onConflict: "caixa_numero" });
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível gravar (rode o SQL 2026-12-23-caixa-impressao.sql)." });
    return res.json({ sucesso: true });
  });
  app.post("/admin/caixas/impressao/pin", exigirPagina("caixas_fichas"), async (req, res) => {
    const adm = usuarioDaReq(req);
    const pin = String(req.body?.pin || "").trim();
    if (!/^[0-9]{4,8}$/.test(pin)) return res.status(400).json({ sucesso: false, erro: "O PIN precisa ter de 4 a 8 números." });
    const sal = crypto.randomBytes(16).toString("hex");
    const { error } = await supabase.from("caixa_config").upsert({ chave: "pin_reimpressao", valor: sal + ":" + hashPin(pin, sal),
      atualizado_por: adm.nome, atualizado_em: new Date().toISOString() }, { onConflict: "chave" });
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível gravar (rode o SQL 2026-12-23-caixa-impressao.sql)." });
    return res.json({ sucesso: true });
  });
  app.get("/admin/caixas/:id/impressoes", exigirPagina("caixas"), async (req, res) => {
    const { data, error } = await supabase.from("pedido_impressoes").select("codigo_pedido,parte,via,itens,impresso_por,autorizado_por,motivo,anulada,anulada_por,created_at")
      .eq("sessao_id", Number(req.params.id)).order("id", { ascending: false }).limit(2000);
    if (error) return res.json({ sucesso: true, impressoes: [] });
    return res.json({ sucesso: true, impressoes: data || [] });
  });

  /* fichas que o administrador preparou para um número de caixa (o operador confere antes de abrir) */
  async function fichasPreparadas(numero) {
    const { data, error } = await supabase.from("caixa_fichas_preparadas")
      .select("*").eq("caixa_numero", numero).is("usado_sessao_id", null).order("id");
    if (error) return { ativa: false, lista: [] };
    return { ativa: true, lista: data || [] };
  }
  app.get("/caixa/fichas-preparadas", ...acessoCaixa, async (req, res) => {
    const numero = Math.floor(Number(req.query.numero));
    if (!(numero >= 1 && numero <= 99)) return res.status(400).json({ sucesso: false, erro: "Número do caixa inválido." });
    const imp = await impressaoDoCaixa(numero);
    if (imp.imprime) return res.json({ sucesso: true, ativa: false, imprime: true, fichas: [] });
    const p = await fichasPreparadas(numero);
    return res.json({ sucesso: true, ativa: p.ativa, imprime: false, fichas: p.lista.map(x => ({ codigo: x.produto_codigo, nome: x.produto_nome, quantidade: x.quantidade, por: x.preparado_por, em: x.created_at })) });
  });

  app.post("/caixa/movimento", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const sessao = await sessaoAberta(u.id);
    if (!sessao) return res.status(400).json({ sucesso: false, erro: "Abra o caixa primeiro." });
    const tipo = req.body?.tipo === "suprimento" ? "suprimento" : "sangria";
    const valor = arred(req.body?.valor);
    if (!(valor > 0)) return res.status(400).json({ sucesso: false, erro: "Informe um valor maior que zero." });
    const { error } = await supabase.from("caixa_movimentos").insert([{
      sessao_id: sessao.id, tipo, valor, motivo: sanitizarTexto(req.body?.motivo, 200) || null
    }]);
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao registrar." });
    return res.json({ sucesso: true });
  });

  app.post("/caixa/fechar", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const sessao = await sessaoAberta(u.id);
    if (!sessao) return res.status(400).json({ sucesso: false, erro: "Nenhum caixa aberto." });

    const contado = req.body?.dinheiro_contado;
    if (contado === undefined || contado === null || contado === "" || !(Number(contado) >= 0)) {
      return res.status(400).json({ sucesso: false, erro: "Informe quanto de dinheiro foi contado." });
    }

    const resumo = await resumoSessaoCaixa(supabase, sessao);
    if (resumo.totais.pendentes_pix > 0 && req.body?.forcar !== true) {
      return res.status(409).json({
        sucesso: false,
        erro: `Existem ${resumo.totais.pendentes_pix} venda(s) Pix aguardando pagamento. Confirme ou cancele antes de fechar.`,
        pendentes_pix: resumo.totais.pendentes_pix
      });
    }

    /* fichas que sobraram (contadas na gaveta) */
    const sobra = await lerFichasInformadas(supabase, req.body?.fichas_sobra);
    if (sobra.length) await gravarFichas(supabase, sessao.id, "sobra", sobra, u.nome);

    const dinheiroContado = arred(contado);
    const atualizacao = {
      status: "fechado",
      fechado_em: new Date().toISOString(),
      dinheiro_contado: dinheiroContado,
      dinheiro_esperado: resumo.totais.dinheiro_esperado,
      diferenca: arred(dinheiroContado - resumo.totais.dinheiro_esperado),
      total_dinheiro: resumo.totais.dinheiro,
      total_pix: resumo.totais.pix,
      total_cartao: resumo.totais.cartao,
      observacao_fechamento: sanitizarTexto(req.body?.observacao, 500) || null
    };
    const { data, error } = await supabase
      .from("caixa_sessoes").update(atualizacao).eq("id", sessao.id).select().single();
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao fechar o caixa." });
    return res.json({ sucesso: true, sessao: data, totais: resumo.totais });
  });

  /* ------------- CAIXA CHAMA O ADMINISTRADOR (SQL 2026-12-03b) ------------- */
  const SEM_TABELA_CHAMADOS = "O botão de chamar ainda não foi instalado no servidor (SQL 2026-12-03b-caixa-chamados.sql).";
  app.post("/caixa/chamar", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const sessao = await sessaoAberta(u.id);
    const motivo = sanitizarTexto(req.body?.motivo, 200) || "Precisa do administrador";
    /* já tem chamado em aberto: atualiza o motivo e devolve o mesmo (não duplica) */
    const { data: atual, error: e1 } = await supabase.from("caixa_chamados").select("*")
      .eq("operador_id", u.id).in("status", ["aberto", "a_caminho"]).order("id", { ascending: false }).limit(1).maybeSingle();
    if (e1) return res.status(500).json({ sucesso: false, erro: SEM_TABELA_CHAMADOS });
    if (atual) {
      const { data } = await supabase.from("caixa_chamados").update({ motivo, status: "aberto", atualizado_em: new Date().toISOString() }).eq("id", atual.id).select().single();
      return res.json({ sucesso: true, chamado: data || atual });
    }
    const { data, error } = await supabase.from("caixa_chamados").insert([{
      sessao_id: sessao ? sessao.id : null, caixa_numero: sessao ? sessao.numero : null,
      operador_id: u.id, operador_nome: u.nome, motivo
    }]).select().single();
    if (error) return res.status(500).json({ sucesso: false, erro: SEM_TABELA_CHAMADOS });
    return res.json({ sucesso: true, chamado: data });
  });
  app.get("/caixa/chamado", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    const { data, error } = await supabase.from("caixa_chamados").select("*").eq("operador_id", u.id)
      .order("id", { ascending: false }).limit(1).maybeSingle();
    if (error) return res.json({ sucesso: true, ativo: false, chamado: null });
    return res.json({ sucesso: true, ativo: true, chamado: data && ["aberto", "a_caminho"].includes(data.status) ? data : null, ultimo: data || null });
  });
  app.post("/caixa/chamado/cancelar", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    await supabase.from("caixa_chamados").update({ status: "cancelado", atualizado_em: new Date().toISOString() })
      .eq("operador_id", u.id).in("status", ["aberto", "a_caminho"]);
    return res.json({ sucesso: true });
  });
  /* tela Caixas: chamados em aberto (a tela confere a cada poucos segundos) */
  app.get("/admin/caixas/chamados", exigirPagina("caixas"), async (req, res) => {
    const { data, error } = await supabase.from("caixa_chamados").select("*")
      .in("status", ["aberto", "a_caminho"]).order("criado_em", { ascending: true }).limit(50);
    if (error) return res.json({ sucesso: true, ativo: false, chamados: [] });
    return res.json({ sucesso: true, ativo: true, chamados: data || [], agora: new Date().toISOString() });
  });
  app.post("/admin/caixas/chamados/:id/:acao", exigirPagina("caixas"), async (req, res) => {
    const acao = req.params.acao === "resolvido" ? "resolvido" : req.params.acao === "a_caminho" ? "a_caminho" : null;
    if (!acao) return res.status(400).json({ sucesso: false, erro: "Ação inválida." });
    const adm = usuarioDaReq(req);
    const { error } = await supabase.from("caixa_chamados").update({ status: acao, atendido_por: adm.nome, atualizado_em: new Date().toISOString() })
      .eq("id", Number(req.params.id));
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível atualizar." });
    return res.json({ sucesso: true });
  });

  /* ----------------------- CAIXA: VENDA --------------------------- */
  app.post("/caixa/venda", ...acessoCaixa, async (req, res) => {
    try {
      const u = usuarioDaReq(req);
      const sessao = await sessaoAberta(u.id);
      if (!sessao) return res.status(400).json({ sucesso: false, erro: "Abra o caixa antes de vender." });

      const montagem = await montarItensDoCarrinho(supabase, req.body?.itens);
      if (montagem.erro) return res.status(montagem.status || 400).json({ sucesso: false, erro: montagem.erro, esgotado: montagem.esgotado });

      const { itens, total, quantidadeTotal } = montagem;
      if (!(total > 0)) return res.status(400).json({ sucesso: false, erro: "Total inválido." });

      const pg = montarPagamentosCaixa(req.body, total);
      if (pg.erro) return res.status(400).json({ sucesso: false, erro: pg.erro });
      const { pagamentos, forma, valorPix, valorRecebido, troco } = pg;
      /* código único da venda (criado no aparelho): evita venda dobrada se a resposta se perder.
         Venda com Pix não usa (cada tentativa gera um Pix novo). */
      const opIdVenda = valorPix > 0 ? null : (UUID_RE.test(String(req.body?.op_id || "")) ? String(req.body.op_id) : null);

      /* dados do cliente: obrigatórios (e CPF validado) quando fica item
         pendente — a Retirada encontra o pedido pelo CPF ou pelo código */
      const nomeInformado = sanitizarTexto(req.body?.cliente_nome, 100);
      const telefoneCliente = String(req.body?.cliente_telefone || "").replace(/\D/g, "");
      const cpfCliente = String(req.body?.cliente_cpf || "").replace(/\D/g, "");
      if (vendaTemPendencia(itens, req.body?.entregar)) {
        if (!nomeInformado || nomeInformado.length < 3) {
          return res.status(400).json({ sucesso: false, erro: "Vai ficar item pendente: informe o nome do cliente." });
        }
        if (telefoneCliente.length < 10 || telefoneCliente.length > 11) {
          return res.status(400).json({ sucesso: false, erro: "Informe o telefone do cliente com DDD." });
        }
        if (!cpfValido(cpfCliente)) {
          return res.status(400).json({ sucesso: false, erro: "CPF do cliente inválido." });
        }
      }
      const nomeCliente = nomeInformado || "Cliente do caixa";

      let pagamento = null;
      if (valorPix > 0) {
        pagamento = await criarPix(valorPix, null, null, { expiracao: 1800, descricao: "FPSS 2027 - Caixa" });
        if (!pagamento || !pagamento.pixCopiaECola) {
          return res.status(502).json({ sucesso: false, erro: "Não foi possível gerar o Pix agora. Tente de novo." });
        }
      }

      /* com parte em Pix, a venda só fica paga quando o Pix cair */
      const pago = !(valorPix > 0);
      const agora = new Date().toISOString();

      const criado = await criarPedidoComItens(supabase, {
        nome: nomeCliente,
        sobrenome: "",
        cpf: cpfValido(cpfCliente) ? cpfCliente : null,
        telefone: telefoneCliente.length >= 10 ? telefoneCliente : null,
        produto_tipo: itemUnico(itens) ? itens[0].produto_codigo : "MIX",
        quantidade: quantidadeTotal,
        valor_total: total,
        txid: pagamento ? pagamento.txid : null,
        pix_copia_cola: pagamento ? pagamento.pixCopiaECola : null,
        status_pagamento: pago ? "pago" : "pendente",
        status_retirada: "pendente",
        status: pago ? "pago" : "pendente",
        origem: "caixa",
        forma_pagamento: forma,
        valor_recebido: valorRecebido,
        troco,
        vendedor_id: u.id,
        vendedor_nome: u.nome,
        caixa_sessao_id: sessao.id,
        data_pagamento: pago ? agora : null
      }, itens, "CX", pagamentos, opIdVenda);

      if (criado.erro) return res.status(500).json({ sucesso: false, erro: criado.erro });

      let { data: pedido } = await supabase.from("pedidos").select("*").eq("id", criado.id).single();

      let entrega = null;
      if (pago) {
        pedido = await marcarPedidoComoPago(supabase, pedido);
        const entregarAgora = mapearEntregaPorCodigo(req.body?.entregar, pedido.id);
        /* venda repetida (mesmo op_id): se já entregou, não entrega de novo */
        let jaEntregue = false;
        if (criado.ja_existia) {
          const { count } = await supabase.from("pedido_entregas").select("id", { count: "exact", head: true }).eq("pedido_id", pedido.id);
          jaEntregue = (count || 0) > 0;
        }
        if (!jaEntregue) entrega = await entregarPorCodigo(pedido, entregarAgora, u);
        const { data: recarregado } = await supabase.from("pedidos").select("*").eq("id", pedido.id).single();
        if (recarregado) pedido = recarregado;
      }

      await anexarItens(supabase, pedido, { comEntregas: true });

      return res.json({
        sucesso: true,
        pedido: limparPedidoCaixa(pedido),
        total,
        troco,
        pix_copia_cola: pagamento ? pagamento.pixCopiaECola : null,
        valor_pix: valorPix,
        pagamentos,
        entrega
      });
    } catch (erro) {
      console.error("[CAIXA] ERRO VENDA:", erro);
      return res.status(500).json({ sucesso: false, erro: "Erro interno ao registrar a venda." });
    }
  });

  /* entregar = [{codigo, quantidade}] -> converte pra item_id na hora de entregar */
  function mapearEntregaPorCodigo(entregar) {
    if (!Array.isArray(entregar)) return null; // null = entregar tudo
    return entregar.map(e => ({
      codigo: String(e?.codigo || "").trim().toUpperCase(),
      quantidade: intPos(e?.quantidade)
    }));
  }

  async function entregarPorCodigo(pedido, entregarPorCod, u) {
    const { data: itensPedido } = await supabase
      .from("pedido_itens")
      .select("id,produto_codigo,quantidade,quantidade_entregue")
      .eq("pedido_id", pedido.id);

    let lista;
    if (entregarPorCod === null) {
      lista = (itensPedido || []).map(i => ({ item_id: i.id, quantidade: i.quantidade - i.quantidade_entregue }));
    } else {
      /* um produto pode ter 2 linhas (lotes): entrega preenchendo uma linha de cada vez */
      lista = [];
      for (const e of entregarPorCod) {
        let falta = e.quantidade;
        for (const item of (itensPedido || []).filter(i => i.produto_codigo === e.codigo)) {
          if (falta <= 0) break;
          const q = Math.min(falta, item.quantidade - item.quantidade_entregue);
          if (q > 0) { lista.push({ item_id: item.id, quantidade: q }); falta -= q; }
        }
      }
    }
    lista = lista.filter(i => i.quantidade > 0);
    if (!lista.length) return { status_retirada: "pendente", entregue_agora: 0 };

    const r = await registrarEntrega(supabase, pedido, lista, u, "caixa");
    if (r.erro) return { erro: r.erro };
    /* entregou mais do que o caixa tinha de ficha: anota como venda sem ficha */
    let semFicha = [];
    try { semFicha = await registrarSemFicha(pedido, lista, itensPedido || [], u); }
    catch (e) { console.error("[CAIXA] sem ficha:", e.message); }
    return semFicha.length ? { ...(r.resultado || {}), sem_ficha: semFicha } : r.resultado;
  }

  /* recebidas − entregues no caixa (já contando esta entrega): o que passou
     do saldo é "vendido sem ficha" (SQL 2026-12-05-caixa-sem-ficha.sql) */
  async function registrarSemFicha(pedido, lista, itensPedido, u) {
    if (!pedido.caixa_sessao_id) return [];
    /* caixa com impressão: a ficha é o papel impresso, não há ficha de papel para conferir */
    const { data: sess } = await supabase.from("caixa_sessoes").select("imprime").eq("id", pedido.caixa_sessao_id).maybeSingle();
    if (sess && sess.imprime) return [];
    const { data: fichas, error: ef } = await supabase.from("caixa_fichas")
      .select("produto_codigo,quantidade,tipo").eq("sessao_id", pedido.caixa_sessao_id).in("tipo", ["recebida", "retirada"]);
    if (ef) return [];                                   /* controle de fichas não instalado */
    const recebidas = {};
    (fichas || []).forEach(f => { recebidas[f.produto_codigo] = (recebidas[f.produto_codigo] || 0) + (f.tipo === "retirada" ? -1 : 1) * Number(f.quantidade || 0); });
    const { data: vendas } = await supabase.from("pedidos").select("id").eq("caixa_sessao_id", pedido.caixa_sessao_id).limit(10000);
    const ids = (vendas || []).map(v => v.id);
    const { data: itensSessao } = await supabase.from("pedido_itens").select("id,produto_codigo,produto_nome").in("pedido_id", ids.length ? ids : [0]).limit(10000);
    const { data: entregas } = await supabase.from("pedido_entregas").select("pedido_item_id,quantidade").in("pedido_id", ids.length ? ids : [0]).eq("origem", "caixa").limit(10000);
    const itemPor = new Map((itensSessao || []).map(i => [i.id, i]));
    const entregues = {};
    (entregas || []).forEach(e => { const i = itemPor.get(e.pedido_item_id); if (i) entregues[i.produto_codigo] = (entregues[i.produto_codigo] || 0) + Number(e.quantidade || 0); });
    /* o que saiu agora, por produto */
    const agora = {};
    const nomes = {};
    lista.forEach(x => {
      const i = itensPedido.find(y => y.id === x.item_id) || itemPor.get(x.item_id);
      if (!i) return;
      agora[i.produto_codigo] = (agora[i.produto_codigo] || 0) + Number(x.quantidade || 0);
      nomes[i.produto_codigo] = (itemPor.get(x.item_id) || {}).produto_nome || i.produto_nome || i.produto_codigo;
    });
    const linhas = [];
    for (const [cod, qtd] of Object.entries(agora)) {
      const excesso = Math.max(0, (entregues[cod] || 0) - (recebidas[cod] || 0));
      const semFicha = Math.min(qtd, excesso);
      if (semFicha > 0) linhas.push({ sessao_id: pedido.caixa_sessao_id, pedido_id: pedido.id, codigo_pedido: pedido.codigo_pedido, produto_codigo: cod, produto_nome: nomes[cod], quantidade: semFicha, operador_nome: u && u.nome || null });
    }
    if (!linhas.length) return [];
    const { error } = await supabase.from("caixa_sem_ficha").insert(linhas);
    if (error) console.error("[CAIXA] não gravou venda sem ficha (rode o SQL 2026-12-05-caixa-sem-ficha.sql):", error.message);
    return linhas.map(l => ({ codigo: l.produto_codigo, nome: l.produto_nome, quantidade: l.quantidade }));
  }

  function limparPedidoCaixa(p) {
    return {
      id: p.id,
      codigo_pedido: p.codigo_pedido,
      nome: p.nome,
      valor_total: p.valor_total,
      forma_pagamento: p.forma_pagamento,
      valor_recebido: p.valor_recebido,
      troco: p.troco,
      status_pagamento: p.status_pagamento,
      status_retirada: p.status_retirada,
      qr_code_retirada: p.qr_code_retirada,
      created_at: p.created_at,
      itens: p.itens,
      entregas: p.entregas,
      quantidade_pendente_total: p.quantidade_pendente_total,
      resumo_itens: p.resumo_itens
    };
  }

  /* ===================================================================
     CARTELA DIGITAL VENDIDA NO CAIXA (garçom / caixa), 01/2027
     Dinheiro ou cartão (Pix de cartela é pelo site). O servidor separa as
     cartelas digitais (mesma reserva do site), grava a venda no caixa
     (item "CARTELA", sem produto e sem ficha) e já deixa as cartelas pagas,
     no nome do comprador. Mesmo op_id = não vende duas vezes.
     Cartelas da venda: pix_id "CX<id do pedido>-1", "-2"...
  =================================================================== */
  const CODIGO_CARTELA = "CARTELA";
  const prefixoCartelaCaixa = pedidoId => `CX${Number(pedidoId)}-`;

  async function cartelasDaVendaCaixa(pedidoId) {
    const { data } = await supabase.from("cartelas")
      .select("id,tipo,numero_chance1,numero_chance2,nome_comprador,whatsapp_comprador,pdf_url,pix_id,status")
      .like("pix_id", prefixoCartelaCaixa(pedidoId) + "%").order("id", { ascending: true }).limit(50);
    return data || [];
  }
  function cartelaCaixaPublica(c) {
    return { id: c.id, numero_cartela: c.numero_chance1, numero_chance2: c.numero_chance2, nome: c.nome_comprador, whatsapp: c.whatsapp_comprador, pdf_url: c.pdf_url || null, tipo: c.tipo };
  }
  async function respostaVendaCartela(pedido, extra = {}) {
    const lista = await cartelasDaVendaCaixa(pedido.id);
    if (cartelasDeps && cartelasDeps.gerarImagem) lista.forEach(c => { if (!c.pdf_url && c.status === "pago") cartelasDeps.gerarImagem(c); });
    await anexarItens(supabase, pedido, { comEntregas: true });
    return { sucesso: true, pedido: limparPedidoCaixa(pedido), cartelas: lista.map(cartelaCaixaPublica), ...extra };
  }

  app.post("/caixa/cartela", ...acessoCaixa, async (req, res) => {
    const reservadas = [];
    const devolver = async () => {
      if (!reservadas.length) return;
      await supabase.from("cartelas").update({ status: "disponivel", reservado_em: null, pix_id: null })
        .in("id", reservadas).eq("status", "pendente");
    };
    try {
      if (!cartelasDeps) return res.status(503).json({ sucesso: false, erro: "Venda de cartela indisponível." });
      const { buscarLoteAtivo, valorDaCompra, telefoneComDDD, limparCPF, validarCPF, ERRO_TELEFONE } = cartelasDeps;
      const u = usuarioDaReq(req);
      const sessao = await sessaoAberta(u.id);
      if (!sessao) return res.status(400).json({ sucesso: false, erro: "Abra o caixa antes de vender." });

      const b = req.body || {};
      const opId = String(b.op_id || "");
      if (!UUID_RE.test(opId)) return res.status(400).json({ sucesso: false, erro: "Código da venda inválido. Feche e abra a tela de novo." });

      /* venda repetida (a resposta se perdeu): devolve a que já existe */
      const { data: ja } = await supabase.from("pedidos").select("*").eq("sync_op_id", opId).maybeSingle();
      if (ja) {
        if (ja.vendedor_id !== u.id && req.papelUsuario !== "admin") return res.status(409).json({ sucesso: false, erro: "Venda já registrada por outro operador." });
        return res.json(await respostaVendaCartela(ja, { repetida: true }));
      }

      const nome = sanitizarTexto(b.nome, 150);
      const cpf = limparCPF(b.cpf);
      const telefone = telefoneComDDD(b.telefone);
      const quantidade = intPos(b.quantidade);
      if (!nome || nome.length < 3) return res.status(400).json({ sucesso: false, erro: "Informe o nome do comprador." });
      if (!validarCPF(cpf)) return res.status(400).json({ sucesso: false, erro: "CPF do comprador inválido." });
      if (!telefone) return res.status(400).json({ sucesso: false, erro: ERRO_TELEFONE });
      if (!["sim", "talvez", "nao"].includes(b.vai_na_festa)) return res.status(400).json({ sucesso: false, erro: "Informe se o comprador vai à festa." });
      if (!quantidade || quantidade > 10) return res.status(400).json({ sucesso: false, erro: "Quantidade de cartelas: de 1 a 10." });

      const lote = await buscarLoteAtivo(supabase, "digital");
      if (!lote) return res.status(503).json({ sucesso: false, erro: "Cartelas digitais indisponíveis no momento." });
      const preco = arred(await valorDaCompra(lote, cpf));
      if (!(preco > 0)) return res.status(503).json({ sucesso: false, erro: "Preço da cartela não configurado." });
      const total = arred(preco * quantidade);

      const pg = montarPagamentosCaixa(b, total);
      if (pg.erro) return res.status(400).json({ sucesso: false, erro: pg.erro });
      if (pg.valorPix > 0) return res.status(400).json({ sucesso: false, erro: "Cartela no caixa: só dinheiro ou cartão. Para pagar com Pix, use o site." });

      /* separa as cartelas (com trava no banco, igual ao site) */
      for (let i = 0; i < quantidade; i++) {
        const { data: r, error: e } = await supabase.rpc("reservar_cartela_digital", { p_lote: lote.chave });
        if (e || !r) {
          await devolver();
          if (String(e && e.message || "").includes("NENHUMA_CARTELA_DIGITAL_DISPONIVEL")) {
            return res.status(409).json({ sucesso: false, erro: i ? `Só há ${i} cartela(s) digital(is) disponível(is).` : "Não há cartelas digitais disponíveis." });
          }
          console.error("[CAIXA-CARTELA] reservar:", e);
          return res.status(500).json({ sucesso: false, erro: "Erro ao separar a cartela. Tente de novo." });
        }
        reservadas.push(r.id);
      }

      const agora = new Date().toISOString();
      const criado = await criarPedidoComItens(supabase, {
        nome, sobrenome: "", cpf, telefone,
        produto_tipo: CODIGO_CARTELA,
        quantidade,
        valor_total: total,
        txid: null, pix_copia_cola: null,
        status_pagamento: "pago", status_retirada: "pendente", status: "pago",
        origem: "caixa",
        forma_pagamento: pg.forma,
        valor_recebido: pg.valorRecebido,
        troco: pg.troco,
        vendedor_id: u.id, vendedor_nome: u.nome,
        caixa_sessao_id: sessao.id,
        data_pagamento: agora
      }, [{ produto_id: null, produto_codigo: CODIGO_CARTELA, produto_nome: "Cartela digital", preco_unitario: preco, quantidade, exige_horario: false, horario_retirada: null }],
      "CX", pg.pagamentos, opId);

      if (criado.erro) { await devolver(); return res.status(500).json({ sucesso: false, erro: criado.erro }); }
      let { data: pedido } = await supabase.from("pedidos").select("*").eq("id", criado.id).single();
      if (criado.ja_existia) { await devolver(); return res.json(await respostaVendaCartela(pedido, { repetida: true })); }

      /* cartelas pagas, no nome do comprador */
      const falhas = [];
      for (let i = 0; i < reservadas.length; i++) {
        const txid = prefixoCartelaCaixa(pedido.id) + (i + 1);
        const { data: ok, error: eU } = await supabase.from("cartelas").update({
          nome_comprador: nome, cpf_comprador: cpf, whatsapp_comprador: telefone, vai_na_festa: b.vai_na_festa,
          valor_pago: preco, pix_id: txid, comprovante_id: txid, status: "pago", data_pagamento: agora
        }).eq("id", reservadas[i]).eq("status", "pendente").select("id");
        if (eU || !ok || !ok.length) { falhas.push(reservadas[i]); console.error("[CAIXA-CARTELA] gravar cartela", reservadas[i], eU); }
      }
      reservadas.length = 0;   /* daqui em diante não devolve: a venda existe */

      pedido = await marcarPedidoComoPago(supabase, pedido);
      /* cartela digital não tem retirada: já sai entregue */
      const { data: itensPedido } = await supabase.from("pedido_itens").select("id,quantidade,quantidade_entregue").eq("pedido_id", pedido.id);
      const lista = (itensPedido || []).map(i => ({ item_id: i.id, quantidade: i.quantidade - i.quantidade_entregue })).filter(i => i.quantidade > 0);
      if (lista.length) {
        const r = await registrarEntrega(supabase, pedido, lista, u, "caixa");
        if (r.erro) console.error("[CAIXA-CARTELA] entrega:", r.erro);
      }
      const { data: recarregado } = await supabase.from("pedidos").select("*").eq("id", pedido.id).single();
      if (recarregado) pedido = recarregado;
      console.log(`[CAIXA-CARTELA] pedido=${pedido.codigo_pedido} qtd=${quantidade} total=${total} operador=${u.nome}`);
      return res.json(await respostaVendaCartela(pedido, {
        total, troco: pg.troco, preco,
        aviso: falhas.length ? "Venda registrada, mas " + falhas.length + " cartela(s) não foram gravadas. Chame o administrador." : null
      }));
    } catch (erro) {
      console.error("[CAIXA-CARTELA] ERRO:", erro);
      await devolver().catch(() => {});
      return res.status(500).json({ sucesso: false, erro: "Erro interno ao vender a cartela." });
    }
  });

  /* preço da cartela digital (o mesmo do site) e quantas ainda estão livres */
  app.get("/caixa/cartela-preco", ...acessoCaixa, async (req, res) => {
    try {
      if (!cartelasDeps) return res.status(503).json({ sucesso: false, erro: "Venda de cartela indisponível." });
      const lote = await cartelasDeps.buscarLoteAtivo(supabase, "digital");
      if (!lote) return res.json({ sucesso: true, disponivel: false, erro: "Cartelas digitais indisponíveis no momento." });
      const preco = arred(await cartelasDeps.valorDaCompra(lote, null));
      const { count } = await supabase.from("cartelas").select("id", { count: "exact", head: true })
        .eq("tipo", "digital").eq("status", "disponivel").eq("lote", lote.chave);
      return res.json({ sucesso: true, disponivel: true, preco, livres: typeof count === "number" ? count : null });
    } catch (e) {
      console.error("[CAIXA-CARTELA] preço:", e);
      return res.status(500).json({ sucesso: false, erro: "Erro ao buscar o preço da cartela." });
    }
  });

  /* cartelas de uma venda do caixa (para ver a imagem e mandar no WhatsApp) */
  app.get("/caixa/cartela/:id", ...acessoCaixa, async (req, res) => {
    const pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    return res.json(await respostaVendaCartela(pedido));
  });

  /* Status de uma venda Pix do caixa (consulta o Sicredi) */
  app.get("/caixa/venda/:id/status", ...acessoCaixa, async (req, res) => {
    let pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    const r = await conferirPagamentoPedido(supabase, consultarPix, pedido);
    pedido = r.pedido;
    await anexarItens(supabase, pedido, { comEntregas: true });
    return res.json({ sucesso: true, pago: pedido.status_pagamento === "pago", pedido: limparPedidoCaixa(pedido) });
  });

  /* Entregar itens de uma venda do caixa (depois do Pix, ou pendências) */
  app.post("/caixa/venda/:id/entregar", ...acessoCaixa, async (req, res) => {
    const u = usuarioDaReq(req);
    let pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    if (pedido.status_pagamento !== "pago") {
      const r = await conferirPagamentoPedido(supabase, consultarPix, pedido);
      pedido = r.pedido;
      if (pedido.status_pagamento !== "pago") return res.status(400).json({ sucesso: false, erro: "Pagamento ainda não confirmado." });
    }
    const entrega = await entregarPorCodigo(pedido, mapearEntregaPorCodigo(req.body?.entregar), u);
    if (entrega && entrega.erro) return res.status(400).json({ sucesso: false, erro: entrega.erro });
    const { data: atualizado } = await supabase.from("pedidos").select("*").eq("id", pedido.id).single();
    await anexarItens(supabase, atualizado, { comEntregas: true });
    return res.json({ sucesso: true, entrega, pedido: limparPedidoCaixa(atualizado) });
  });

  /* Cancelar venda Pix que não foi paga */
  app.post("/caixa/venda/:id/cancelar", ...acessoCaixa, async (req, res) => {
    let pedido = await buscarVendaDoCaixa(req, req.params.id);
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Venda não encontrada." });
    /* confere uma última vez: se o cliente pagou, não cancela */
    const r = await conferirPagamentoPedido(supabase, consultarPix, pedido);
    if (r.pedido.status_pagamento === "pago") {
      return res.status(409).json({ sucesso: false, erro: "Este Pix já foi pago — a venda não pode ser cancelada.", pago: true });
    }
    await supabase.from("pedidos")
      .update({ status_pagamento: "cancelado", status: "cancelado" })
      .eq("id", pedido.id).neq("status_pagamento", "pago");
    return res.json({ sucesso: true });
  });

  /* ----------------------- ADMIN: ESTOQUE ------------------------- */
  app.get("/admin/estoque", exigirPagina("produtos_estoque"), async (req, res) => {
    const { data, error } = await supabase
      .from("produtos")
      .select("id,codigo,nome,imagem,preco,ativo,estoque,estoque_fisico,estoque_minimo,exige_horario,ordem")
      .order("ordem", { ascending: true });
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao carregar estoque." });
    return res.json({
      sucesso: true,
      produtos: (data || []).map(p => {
        const disponivel = Number(p.estoque || 0);
        const fisico = Number(p.estoque_fisico ?? p.estoque ?? 0);
        const minimo = Number(p.estoque_minimo ?? 10);
        return {
          ...p,
          disponivel,
          em_estoque: fisico,
          a_entregar: fisico - disponivel,
          alerta: disponivel < 0 ? "negativo" : disponivel === 0 ? "esgotado" : disponivel <= minimo ? "baixo" : null
        };
      })
    });
  });

  app.post("/admin/estoque/movimentar", exigirPagina("produtos_estoque"), async (req, res) => {
    const u = usuarioDaReq(req);
    const tipo = String(req.body?.tipo || "");
    const quantidade = Math.floor(Number(req.body?.quantidade));
    const produtoId = Number(req.body?.produto_id);
    if (!produtoId || !["entrada", "saida", "ajuste"].includes(tipo) || !Number.isFinite(quantidade)) {
      return res.status(400).json({ sucesso: false, erro: "Dados inválidos." });
    }
    const { data, error } = await supabase.rpc("fpss_movimentar_estoque", {
      p_produto_id: produtoId,
      p_tipo: tipo,
      p_quantidade: quantidade,
      p_motivo: sanitizarTexto(req.body?.motivo, 200) || null,
      p_usuario_id: u.id,
      p_usuario_nome: u.nome
    });
    if (error) return res.status(400).json({ sucesso: false, erro: mensagemErroSql(error, "Erro ao movimentar estoque.") });
    return res.json({ sucesso: true, resultado: data });
  });

  app.get("/admin/estoque/historico", exigirPagina("produtos_estoque"), async (req, res) => {
    let consulta = supabase
      .from("estoque_movimentos")
      .select("id,produto_id,tipo,delta_disponivel,delta_fisico,disponivel_apos,fisico_apos,motivo,pedido_id,usuario_nome,created_at")
      .order("id", { ascending: false })
      .limit(Math.min(Number(req.query.limite) || 200, 1000));
    if (req.query.produto_id) consulta = consulta.eq("produto_id", Number(req.query.produto_id));
    const { data, error } = await consulta;
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao carregar histórico." });
    return res.json({ sucesso: true, movimentos: data || [] });
  });

  /* ----------------------- ADMIN: CAIXAS -------------------------- */
  app.get("/admin/caixas", exigirPagina("caixas"), async (req, res) => {
    const { data: sessoes, error } = await supabase
      .from("caixa_sessoes")
      .select("*")
      .order("id", { ascending: false })
      .limit(200);
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao carregar caixas." });

    // sangrias/suprimentos de todos os caixas listados (abertos e fechados)
    const ids = (sessoes || []).map(s => s.id);
    const movPorSessao = {};
    if (ids.length) {
      const { data: movs } = await supabase
        .from("caixa_movimentos")
        .select("sessao_id, tipo, valor")
        .in("sessao_id", ids);
      for (const m of movs || []) {
        const t = movPorSessao[m.sessao_id] || (movPorSessao[m.sessao_id] = { sangrias: 0, suprimentos: 0 });
        if (m.tipo === "sangria") t.sangrias = arred(t.sangrias + Number(m.valor || 0));
        else if (m.tipo === "suprimento") t.suprimentos = arred(t.suprimentos + Number(m.valor || 0));
      }
    }

    const resultado = [];
    for (const s of sessoes || []) {
      const mov = movPorSessao[s.id] || { sangrias: 0, suprimentos: 0 };
      if (s.status === "aberto") {
        const r = await resumoSessaoCaixa(supabase, s);
        resultado.push({ ...s, totais: r.totais });
      } else {
        resultado.push({
          ...s,
          totais: {
            dinheiro: Number(s.total_dinheiro || 0),
            pix: Number(s.total_pix || 0),
            cartao: Number(s.total_cartao || 0),
            geral: arred(Number(s.total_dinheiro || 0) + Number(s.total_pix || 0) + Number(s.total_cartao || 0)),
            dinheiro_esperado: Number(s.dinheiro_esperado || 0),
            sangrias: mov.sangrias,
            suprimentos: mov.suprimentos
          }
        });
      }
    }
    return res.json({ sucesso: true, caixas: resultado });
  });

  app.get("/admin/caixas/:id", exigirPagina("caixas"), async (req, res) => {
    const { data: sessao } = await supabase.from("caixa_sessoes").select("*").eq("id", Number(req.params.id)).maybeSingle();
    if (!sessao) return res.status(404).json({ sucesso: false, erro: "Caixa não encontrado." });
    const resumo = await resumoSessaoCaixa(supabase, sessao, { produtos: true });
    return res.json({ sucesso: true, ...resumo });
  });

  /* ---------- ENTREGA DE FICHAS PELO ADMINISTRADOR ---------- */
  app.get("/admin/caixas/fichas/produtos", exigirPagina("caixas"), async (req, res) => {
    const { data, error } = await supabase.from("produtos").select("codigo,nome").eq("ativo", true).order("ordem", { ascending: true });
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao carregar produtos." });
    return res.json({ sucesso: true, produtos: data || [] });
  });
  /* fichas preparadas e ainda não usadas (caixa não aberto) */
  app.get("/admin/caixas/fichas/preparadas", exigirPagina("caixas"), async (req, res) => {
    const { data, error } = await supabase.from("caixa_fichas_preparadas").select("*").is("usado_sessao_id", null).order("caixa_numero").order("id");
    if (error) return res.json({ sucesso: true, ativa: false, preparadas: [] });
    return res.json({ sucesso: true, ativa: true, preparadas: data || [] });
  });
  app.post("/admin/caixas/fichas/preparar", exigirPagina("caixas_fichas"), async (req, res) => {
    const adm = usuarioDaReq(req);
    const numero = Math.floor(Number(req.body?.numero));
    if (!(numero >= 1 && numero <= 99)) return res.status(400).json({ sucesso: false, erro: "Informe o número do caixa (1 a 99)." });
    const fichas = (await lerFichasInformadas(supabase, req.body?.fichas)).filter(f => f.quantidade > 0);
    if (!fichas.length) return res.status(400).json({ sucesso: false, erro: "Informe a quantidade de pelo menos uma ficha." });
    /* caixa já aberto com esse número: entra direto no turno dele */
    const { data: aberto } = await supabase.from("caixa_sessoes").select("id").eq("status", "aberto").eq("numero", numero).maybeSingle();
    if (aberto) {
      const gf = await gravarFichas(supabase, aberto.id, "recebida", fichas, adm.nome + " (admin)");
      if (!gf.ok) return res.status(500).json({ sucesso: false, erro: gf.aviso });
      return res.json({ sucesso: true, no_turno: true });
    }
    const { error } = await supabase.from("caixa_fichas_preparadas").insert(fichas.map(f => ({
      caixa_numero: numero, produto_codigo: f.codigo, produto_nome: f.nome, quantidade: f.quantidade, preparado_por: adm.nome
    })));
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível gravar (rode o SQL 2026-12-03-caixa-fichas.sql)." });
    return res.json({ sucesso: true });
  });
  app.post("/admin/caixas/fichas/preparadas/:id/excluir", exigirPagina("caixas_fichas"), async (req, res) => {
    const { error } = await supabase.from("caixa_fichas_preparadas").delete().eq("id", Number(req.params.id)).is("usado_sessao_id", null);
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível excluir." });
    return res.json({ sucesso: true });
  });
  /* corrigir: apagar um lançamento de fichas recebidas de um turno */
  app.post("/admin/caixas/:id/fichas/:fichaId/excluir", exigirPagina("caixas_fichas"), async (req, res) => {
    const { error } = await supabase.from("caixa_fichas").delete()
      .eq("id", Number(req.params.fichaId)).eq("sessao_id", Number(req.params.id)).in("tipo", ["recebida", "retirada"]);
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível excluir." });
    return res.json({ sucesso: true });
  });

  /* administrador lança fichas de um caixa (recebidas ou sobra contada), mesmo depois de fechado */
  app.post("/admin/caixas/:id/fichas", exigirPagina("caixas_fichas", "caixas_fechar"), async (req, res) => {
    const adm = usuarioDaReq(req);
    const { data: sessao } = await supabase.from("caixa_sessoes").select("id").eq("id", Number(req.params.id)).maybeSingle();
    if (!sessao) return res.status(404).json({ sucesso: false, erro: "Caixa não encontrado." });
    const tipo = ["sobra", "retirada"].includes(req.body?.tipo) ? req.body.tipo : "recebida";
    const fichas = await lerFichasInformadas(supabase, req.body?.fichas);
    if (!fichas.length) return res.status(400).json({ sucesso: false, erro: "Informe as quantidades." });
    if (tipo === "retirada") {
      /* não deixa retirar mais do que o caixa ainda tem (recebidas − entregues no caixa) */
      const { data: vendas } = await supabase.from("pedidos").select("id,status_pagamento,reembolsado_em").eq("caixa_sessao_id", sessao.id).limit(10000);
      const pagas = (vendas || []).filter(v => v.status_pagamento === "pago" && !v.reembolsado_em);
      const atual = await produtosDaSessao(supabase, sessao, pagas);
      for (const f of fichas.filter(x => x.quantidade > 0)) {
        const p = atual.produtos.find(x => x.codigo === f.codigo);
        const tem = p ? p.recebidas - p.entregues_caixa : 0;
        if (f.quantidade > tem) return res.status(400).json({ sucesso: false, erro: `${f.nome}: o caixa só tem ${Math.max(0, tem)} ficha(s) para retirar.` });
      }
    }
    const gf = await gravarFichas(supabase, sessao.id, tipo, fichas, adm.nome + " (admin)");
    if (!gf.ok) return res.status(500).json({ sucesso: false, erro: tipo === "retirada" ? "Não foi possível retirar. Rode o SQL 2026-12-06-caixa-fichas-retirada.sql no Supabase." : gf.aviso });
    return res.json({ sucesso: true });
  });

  /* EXCLUIR CAIXA DE TESTE (somente administrador; caixa já fechado).
     Apaga o turno com vendas, sangrias, fichas e chamados; guarda cópia em
     caixas_excluidos (SQL 2026-12-04-excluir-caixa.sql). */
  async function excluirCaixa(id, motivo, adm) {
    const { data, error } = await supabase.rpc("fpss_excluir_caixa", { p_sessao_id: id, p_motivo: motivo, p_usuario_nome: adm.nome });
    if (error) {
      const faltaSql = error.code === "PGRST202" || /fpss_excluir_(caixa|pedido)/.test(String(error.message || ""));
      return { erro: faltaSql ? "Falta rodar no Supabase os SQL 2026-12-03-excluir-pedidos.sql e 2026-12-04-excluir-caixa.sql." : (error.message || "Erro ao excluir o caixa.") };
    }
    return { ok: true, ...data };
  }
  app.post("/admin/caixas/:id/excluir", exigirPagina("caixas"), async (req, res) => {
    if (req.papelUsuario !== "admin") return res.status(403).json({ sucesso: false, erro: "Somente o administrador pode excluir caixas." });
    const motivo = sanitizarTexto(req.body?.motivo, 200);
    if (!motivo || motivo.length < 3) return res.status(400).json({ sucesso: false, erro: "Informe o motivo (ex.: teste)." });
    const r = await excluirCaixa(Number(req.params.id), motivo, usuarioDaReq(req));
    if (r.erro) return res.status(400).json({ sucesso: false, erro: r.erro });
    return res.json({ sucesso: true, ...r });
  });
  /* zerar: exclui TODOS os caixas já fechados (para começar a festa sem os testes) */
  app.post("/admin/caixas/excluir-fechados", exigirPagina("caixas"), async (req, res) => {
    if (req.papelUsuario !== "admin") return res.status(403).json({ sucesso: false, erro: "Somente o administrador pode excluir caixas." });
    if (String(req.body?.confirmacao || "").trim().toUpperCase() !== "ZERAR") return res.status(400).json({ sucesso: false, erro: "Digite ZERAR para confirmar." });
    const motivo = sanitizarTexto(req.body?.motivo, 200) || "Limpeza dos testes";
    const { data: fechados, error } = await supabase.from("caixa_sessoes").select("id").neq("status", "aberto").order("id").limit(500);
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao listar os caixas." });
    let caixas = 0, vendas = 0;
    for (const c of fechados || []) {
      const r = await excluirCaixa(c.id, motivo, usuarioDaReq(req));
      if (r.erro) return res.status(400).json({ sucesso: false, erro: r.erro, excluidos_antes_do_erro: caixas });
      caixas++; vendas += Number(r.vendas_excluidas || 0);
    }
    return res.json({ sucesso: true, caixas_excluidos: caixas, vendas_excluidas: vendas });
  });

  /* administrador fecha o caixa de outra pessoa (operador esqueceu aberto, etc.) */
  app.post("/admin/caixas/:id/fechar", exigirPagina("caixas_fechar"), async (req, res) => {
    const adm = usuarioDaReq(req);
    const { data: sessao } = await supabase.from("caixa_sessoes").select("*").eq("id", Number(req.params.id)).maybeSingle();
    if (!sessao) return res.status(404).json({ sucesso: false, erro: "Caixa não encontrado." });
    if (sessao.status !== "aberto") return res.status(400).json({ sucesso: false, erro: "Este caixa já está fechado." });

    const obs = sanitizarTexto(req.body?.observacao, 500);
    if (!obs || obs.length < 3) return res.status(400).json({ sucesso: false, erro: "Informe o motivo do fechamento." });

    const contadoInformado = !(req.body?.dinheiro_contado === undefined || req.body?.dinheiro_contado === null || req.body?.dinheiro_contado === "");
    if (contadoInformado && !(Number(req.body.dinheiro_contado) >= 0)) {
      return res.status(400).json({ sucesso: false, erro: "Valor contado inválido." });
    }

    const resumo = await resumoSessaoCaixa(supabase, sessao);
    if (resumo.totais.pendentes_pix > 0 && req.body?.forcar !== true) {
      return res.status(409).json({
        sucesso: false,
        erro: `Existem ${resumo.totais.pendentes_pix} venda(s) Pix aguardando pagamento neste caixa. Fechar mesmo assim?`,
        pendentes_pix: resumo.totais.pendentes_pix
      });
    }

    const sobraAdm = await lerFichasInformadas(supabase, req.body?.fichas_sobra);
    if (sobraAdm.length) await gravarFichas(supabase, sessao.id, "sobra", sobraAdm, adm.nome);

    const contado = contadoInformado ? arred(req.body.dinheiro_contado) : null;
    const { data, error } = await supabase.from("caixa_sessoes").update({
      status: "fechado",
      fechado_em: new Date().toISOString(),
      dinheiro_contado: contado,
      dinheiro_esperado: resumo.totais.dinheiro_esperado,
      diferenca: contado === null ? null : arred(contado - resumo.totais.dinheiro_esperado),
      total_dinheiro: resumo.totais.dinheiro,
      total_pix: resumo.totais.pix,
      total_cartao: resumo.totais.cartao,
      observacao_fechamento: obs,
      fechado_por_admin_nome: adm.nome,
      fechado_por_admin_email: adm.email
    }).eq("id", sessao.id).eq("status", "aberto").select().maybeSingle();
    if (error) return res.status(500).json({ sucesso: false, erro: "Erro ao fechar o caixa." });
    if (!data) return res.status(409).json({ sucesso: false, erro: "O caixa foi fechado por outra pessoa agora há pouco." });
    return res.json({ sucesso: true, sessao: data, totais: resumo.totais });
  });

  /* ----------------------- ADMIN: PEDIDOS ------------------------- */
  app.post("/admin/pedidos/:id/verificar-pagamento", exigirPagina("pedidos_verificar"), async (req, res) => {
    const { data: pedido } = await supabase.from("pedidos").select("*").eq("id", Number(req.params.id)).maybeSingle();
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Pedido não encontrado." });
    if (!pedido.txid) return res.json({ sucesso: true, pago: pedido.status_pagamento === "pago", mensagem: "Pedido sem Pix." });
    const r = await conferirPagamentoPedido(supabase, consultarPix, pedido);
    if (r.falhou) return res.status(502).json({ sucesso: false, erro: "Não foi possível consultar o Sicredi agora." });
    return res.json({ sucesso: true, pago: r.pedido.status_pagamento === "pago", status_sicredi: r.statusSicredi });
  });

  app.post("/admin/pedidos/:id/reembolsar", exigirPagina("reembolso"), async (req, res) => {
    const u = usuarioDaReq(req);
    const motivo = sanitizarTexto(req.body?.motivo, 300);
    if (!motivo) return res.status(400).json({ sucesso: false, erro: "Informe o motivo do reembolso." });
    // pedido já retirado por completo não pode mais ser reembolsado
    const { data: ped } = await supabase.from("pedidos").select("status_retirada").eq("id", Number(req.params.id)).maybeSingle();
    if (ped && ped.status_retirada === "retirado") {
      return res.status(400).json({ sucesso: false, erro: "Este pedido já foi retirado por completo e não pode mais ser reembolsado." });
    }
    const { data, error } = await supabase.rpc("fpss_reembolsar_pedido", {
      p_pedido_id: Number(req.params.id),
      p_motivo: motivo,
      p_usuario_nome: u.nome
    });
    if (error) return res.status(400).json({ sucesso: false, erro: mensagemErroSql(error, "Erro ao registrar reembolso.") });
    return res.json({ sucesso: true, resultado: data });
  });

  /* excluir pedido: SOMENTE administrador; guarda cópia em pedidos_excluidos */
  app.post("/admin/pedidos/:id/excluir", exigirPagina("pedidos"), async (req, res) => {
    if (req.papelUsuario !== "admin") {
      return res.status(403).json({ sucesso: false, erro: "Somente o administrador pode excluir pedidos." });
    }
    const u = usuarioDaReq(req);
    const motivo = sanitizarTexto(req.body?.motivo, 300);
    if (!motivo) return res.status(400).json({ sucesso: false, erro: "Informe o motivo da exclusão." });
    const { data, error } = await supabase.rpc("fpss_excluir_pedido", {
      p_pedido_id: Number(req.params.id),
      p_motivo: motivo,
      p_usuario_nome: u.nome
    });
    if (error) return res.status(400).json({ sucesso: false, erro: mensagemErroSql(error, "Erro ao excluir pedido.") });
    return res.json({ sucesso: true, resultado: data });
  });

  /* histórico completo de um pedido (itens + entregas) pro admin */
  app.get("/admin/pedidos/:id/detalhe", exigirPagina("pedidos"), async (req, res) => {
    const { data: pedido } = await supabase.from("pedidos").select("*").eq("id", Number(req.params.id)).maybeSingle();
    if (!pedido) return res.status(404).json({ sucesso: false, erro: "Pedido não encontrado." });
    await anexarItens(supabase, pedido, { comEntregas: true });
    return res.json({ sucesso: true, pedido });
  });

  /* ----------------------- MODO OFFLINE (sincronização) -----------------------
     venda_caixa, entrega_retirada e cópias locais (produtos, pedidos_retirada).
     Ver src/sync/sync.js e src/vendas/sync-vendas.js */
  if (deps.criarLimitador) {
    const { criarSync } = require("./sync-vendas");
    const { registrarRotasSync } = require("../sync/sync");
    const s = criarSync({
      supabase, lotesProduto,
      helpers: { arred, intPos, montarItensDoCarrinho, montarPagamentosCaixa, criarPedidoComItens, marcarPedidoComoPago, registrarEntrega, anexarItens, produtoComLotes, sessaoAberta, entregarPorCodigo }
    });
    /* blocos de cartelas (acerto das comunidades sem internet) — src/blocos/sync-blocos.js */
    const { criarSyncBlocos } = require("../blocos/sync-blocos");
    const sb = criarSyncBlocos({ supabase });
    registrarRotasSync(app, {
      supabase, exigirPagina, criarLimitador: deps.criarLimitador,
      paginasSync: ["caixa", "retirada", "leitor", "blocos", "cartelas"],
      handlers: { ...s.handlers, ...sb.handlers },
      provedores: { ...s.provedores, ...sb.provedores }
    });
  }
}

module.exports = {
  vendaSiteLiberada,
  produtosDaSessao,
  lerFichasInformadas,
  TERMO_VERSAO,
  arred,
  montarItensDoCarrinho,
  itemUnico,
  produtoComLotes,
  criarPedidoComItens,
  resumoItensTexto,
  anexarItens,
  marcarPedidoComoPago,
  conferirPagamentoPedido,
  iniciarConferenciaAutomatica,
  registrarEntrega,
  registrarRotasVendas
};
