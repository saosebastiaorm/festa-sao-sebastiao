/* =====================================================
   ARQUIVO: src/vendas/sync-vendas.js
   Operações do modo offline ligadas ao caixa e à retirada.
   Reutilizam as MESMAS funções da venda/entrega que já existem
   (montarItensDoCarrinho, montarPagamentosCaixa, criarPedidoComItens,
   marcarPedidoComoPago, registrarEntrega). Nada de regra nova de preço.

   Operações:
     venda_caixa      — venda em dinheiro/cartão feita sem internet (entrega tudo na hora)
     entrega_retirada — entrega de itens de um pedido pago, feita sem internet
   Leituras (cópia local no aparelho):
     produtos         — lista de produtos/preços/estoque do caixa
     pedidos_retirada — pedidos pagos com itens a entregar (sem CPF nem telefone)
===================================================== */
const crypto = require("crypto");

function recusar(msg) { return Object.assign(new Error(msg), { recusada: true }); }

function criarSync(ctx) {
  const {
    supabase, lotesProduto, helpers
  } = ctx;
  const {
    arred, intPos, montarItensDoCarrinho, montarPagamentosCaixa, criarPedidoComItens,
    marcarPedidoComoPago, registrarEntrega, anexarItens, produtoComLotes, sessaoAberta, entregarPorCodigo
  } = helpers;

  const usuarioDaReq = req => ({
    id: req.usuarioAdmin?.id || null,
    nome: req.nomeUsuario || req.usuarioAdmin?.email || "Equipe",
    email: req.usuarioAdmin?.email || null
  });

  /* ------------------------ venda_caixa ------------------------ */
  const venda_caixa = {
    permissao: ["caixa"],
    validar(p) {
      if (!Array.isArray(p.itens) || !p.itens.length || p.itens.length > 40) return "Venda sem itens.";
      const forma = p.forma_pagamento;
      if (!["dinheiro", "cartao", "misto"].includes(forma)) return "Offline só aceita dinheiro ou cartão (Pix precisa de internet).";
      if (forma === "misto") {
        if (!Array.isArray(p.pagamentos) || !p.pagamentos.length) return "Pagamentos ausentes.";
        if (p.pagamentos.some(x => x && x.forma === "pix")) return "Pix não pode ser feito offline.";
      }
      return null;
    },
    async aplicar(op, { req }) {
      const u = usuarioDaReq(req);
      const p = op.payload;
      const sessao = await sessaoAberta(u.id);
      if (!sessao) throw recusar("O caixa deste usuário não estava aberto. Registre a venda manualmente.");

      const montagem = await montarItensDoCarrinho(supabase, p.itens, { conferirEstoque: false });
      if (montagem.erro) throw recusar(montagem.erro + " (venda já entregue: registre manualmente)");
      const { itens, total, quantidadeTotal } = montagem;
      if (!(total > 0)) throw recusar("Total inválido.");

      const pg = montarPagamentosCaixa(p, total);
      if (pg.erro) throw recusar(pg.erro);
      if (pg.valorPix > 0) throw recusar("Pix não pode ser feito offline.");

      /* avisos para a equipe conferir (a venda é registrada mesmo assim: o produto já foi entregue) */
      const avisos = [];
      const totalAparelho = arred(p.total_aparelho);
      if (totalAparelho > 0 && Math.abs(totalAparelho - total) > 0.009) {
        avisos.push(`Preço diferente: aparelho R$ ${totalAparelho.toFixed(2)}; servidor R$ ${total.toFixed(2)}.`);
      }
      const { data: prods } = await supabase.from("produtos").select("codigo,nome,estoque").in("codigo", itens.map(i => i.produto_codigo));
      const qtdPorCodigo = new Map();
      for (const i of itens) qtdPorCodigo.set(i.produto_codigo, (qtdPorCodigo.get(i.produto_codigo) || 0) + i.quantidade);
      for (const pr of prods || []) {
        if (Number(pr.estoque || 0) < (qtdPorCodigo.get(pr.codigo) || 0)) avisos.push(`Estoque insuficiente de ${pr.nome} (restavam ${Number(pr.estoque || 0)}).`);
      }

      const dataVenda = op.criado_em || new Date().toISOString();
      const criado = await criarPedidoComItens(supabase, {
        /* identificação opcional (nome, mesa...) digitada no caixa */
        nome: String(op.payload.cliente_nome || "").replace(/[<>]/g, "").trim().slice(0, 100) || "Cliente do caixa",
        sobrenome: "",
        cpf: null,
        telefone: null,
        produto_tipo: itens.length === 1 ? itens[0].produto_codigo : "MIX",
        quantidade: quantidadeTotal,
        valor_total: total,
        txid: null,
        pix_copia_cola: null,
        status_pagamento: "pago",
        status_retirada: "pendente",
        status: "pago",
        origem: "caixa",
        forma_pagamento: pg.forma,
        valor_recebido: pg.valorRecebido,
        troco: pg.troco,
        vendedor_id: u.id,
        vendedor_nome: u.nome,
        caixa_sessao_id: sessao.id,
        data_pagamento: dataVenda
      }, itens, "CX", pg.pagamentos, op.op_id);
      if (criado.erro) throw new Error(criado.erro);   /* erro inesperado: o aparelho tenta de novo */

      let { data: pedido } = await supabase.from("pedidos").select("*").eq("id", criado.id).single();
      pedido = await marcarPedidoComoPago(supabase, pedido);

      /* entrega tudo (só se ainda não entregou nada: reaplicar não entrega em dobro) */
      const { count } = await supabase.from("pedido_entregas").select("id", { count: "exact", head: true }).eq("pedido_id", pedido.id);
      if (!count) {
        const r = await entregarPorCodigo(pedido, null, u);
        if (r && r.erro) avisos.push("Entrega não registrada: " + r.erro);
      }

      return {
        status: avisos.length ? "conflito" : "aplicada",
        aviso: avisos.join(" "),
        resultado: { pedido_id: criado.id, codigo_pedido: criado.codigo_pedido, total, ja_existia: criado.ja_existia === true }
      };
    }
  };

  /* ------------------------ entrega_retirada ------------------------ */
  const entrega_retirada = {
    permissao: ["retirada", "leitor"],
    validar(p) {
      if (!p || typeof p.codigo_pedido !== "string" || !/^[A-Z0-9-]{6,40}$/i.test(p.codigo_pedido)) return "Código do pedido inválido.";
      if (!Array.isArray(p.itens) || !p.itens.length || p.itens.length > 40) return "Itens da entrega ausentes.";
      if (p.itens.some(i => !Number.isInteger(Number(i?.item_id)) || !(Number(i?.quantidade) > 0))) return "Item de entrega inválido.";
      return null;
    },
    async aplicar(op, { req }) {
      const u = usuarioDaReq(req);
      const codigo = String(op.payload.codigo_pedido).trim().toUpperCase();
      const { data: pedido } = await supabase.from("pedidos").select("*").eq("codigo_pedido", codigo).maybeSingle();
      if (!pedido) throw recusar("Pedido não encontrado.");
      if (pedido.reembolsado_em) throw recusar("Pedido reembolsado. Entrega bloqueada.");
      if (pedido.status_pagamento !== "pago") throw recusar("Pagamento ainda não confirmado.");
      if (pedido.status_retirada === "retirado") {
        return { status: "conflito", aviso: "Pedido já estava totalmente retirado (outra entrega chegou antes). Confira se o cliente recebeu em dobro.", resultado: { status_retirada: "retirado" } };
      }
      const r = await registrarEntrega(supabase, pedido, op.payload.itens, { id: u.id, nome: u.nome }, "retirada");
      if (r.erro) {
        if (/maior que o pendente|Nenhuma quantidade/i.test(r.erro)) {
          return { status: "conflito", aviso: "Entrega maior que o pendente: parte já tinha sido entregue por outro aparelho. " + r.erro, resultado: null };
        }
        throw recusar(r.erro);
      }
      return { status: "aplicada", resultado: r.resultado };
    }
  };

  /* ------------------------ leituras (cópia local) ------------------------ */
  const produtos = {
    permissao: ["caixa"],
    async ler() {
      const { data, error } = await supabase.from("produtos")
        .select("id,codigo,nome,preco,imagem,estoque,exige_horario,ordem,categoria").eq("ativo", true).order("ordem", { ascending: true });
      if (error) throw new Error(error.message);
      let lotes = new Map();
      try { lotes = await lotesProduto.carregarLotes(supabase, (data || []).map(p => p.id)); } catch (e) { /* segue sem lotes */ }
      return { dados: (data || []).map(p => produtoComLotes(p, lotes.get(p.id))), cursor: null, modo: "substituir" };
    }
  };

  const hashToken = t => t ? crypto.createHash("sha256").update(String(t)).digest("hex") : null;
  const LIMITE_PEDIDOS = 800;
  const pedidos_retirada = {
    permissao: ["retirada", "leitor", "caixa"],
    async ler(cursor) {
      let q = supabase.from("pedidos")
        .select("id,codigo_pedido,nome,sobrenome,status_retirada,status_pagamento,reembolsado_em,valor_total,token_retirada,updated_at,data_pagamento")
        .eq("status_pagamento", "pago").is("reembolsado_em", null)
        .order("updated_at", { ascending: true }).limit(LIMITE_PEDIDOS);
      if (cursor) q = q.gte("updated_at", cursor);
      else q = q.neq("status_retirada", "retirado");
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      const lista = data || [];
      await anexarItens(supabase, lista, { comEntregas: false });
      const dados = lista.map(p => ({
        id: p.id,
        codigo_pedido: p.codigo_pedido,
        nome: [String(p.nome || "").split(" ")[0], String(p.sobrenome || "").slice(0, 1)].filter(Boolean).join(" "),
        status_retirada: p.status_retirada,
        valor_total: p.valor_total,
        token_hash: hashToken(p.token_retirada),
        itens: (p.itens || []).map(i => ({ id: i.id, produto_nome: i.produto_nome, quantidade: i.quantidade, quantidade_entregue: i.quantidade_entregue }))
      }));
      const ultimo = lista.length ? lista[lista.length - 1].updated_at : (cursor || null);
      return { dados, cursor: ultimo, modo: cursor ? "mesclar" : "substituir", tem_mais: lista.length >= LIMITE_PEDIDOS };
    }
  };

  return { handlers: { venda_caixa, entrega_retirada }, provedores: { produtos, pedidos_retirada } };
}

module.exports = { criarSync };
