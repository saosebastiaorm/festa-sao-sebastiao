/* =====================================================
   ARQUIVO: src/blocos/sync-blocos.js
   Modo offline dos BLOCOS DE CARTELAS (acerto das comunidades no dia da festa).

   - Operação "blocos_acerto": o acerto feito no aparelho sem internet.
     O servidor confere de novo a situação de cada cartela na hora em que a
     operação chega. O que já tinha sido acertado por outro aparelho é pulado
     (vira aviso para revisar), mas o DINHEIRO recebido nunca se perde: o
     acerto é gravado com o valor pago e o aviso explica o que foi pulado.
   - Mesmo código (op_id) nunca grava duas vezes (blocos_acertos.sync_op_id).
   - Pix com QR Code só funciona com internet (não entra aqui).
   - Cópias de consulta (pull): responsáveis, entregas, cartelas, catálogo de
     blocos e cartelas já pagas no site — só o que mudou, quando possível.

   Precisa do SQL database/2026-12-01-sync-blocos.sql.
===================================================== */

const { executarEntrega } = require("./blocos");

const FORMAS = ["dinheiro", "pix", "cartao_debito", "cartao_credito", "pix_site"];
const PAGINA = 1000;              /* o Supabase devolve no máximo 1000 linhas por consulta */
const FOLGA_MS = 2 * 60 * 1000;   /* reenvia o que mudou nos últimos 2 min (transações que terminaram depois) */

const arred = v => Math.round(Number(v || 0) * 100) / 100;
const texto = (v, max = 200) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);

const ERROS = {
  RESPONSAVEL_INVALIDO: "Responsável não encontrado.",
  VALOR_INVALIDO: "Valor pago inválido.",
  SITUACAO_INVALIDA: "Situação de cartela inválida.",
  ENTREGA_INVALIDA: "Entrega não encontrada para esse responsável.",
  ENTREGA_SEPARADA: "Um dos blocos ainda estava só separado (não entregue)."
};
function codigoErro(error) {
  const m = String(error?.message || error || "").match(/([A-Z_]{6,})(?::(\S+))?/);
  return m ? { codigo: m[1], valor: m[2] || null } : { codigo: null, valor: null };
}
const recusar = msg => Object.assign(new Error(msg), { recusada: true });

function criarSyncBlocos({ supabase }) {

  /* ------------------------- OPERAÇÃO: ACERTO ------------------------- */
  function validarAcerto(p) {
    if (!Number.isInteger(Number(p.responsavel_id)) || Number(p.responsavel_id) <= 0) return "Responsável inválido.";
    if (!Array.isArray(p.itens) || p.itens.length > 200) return "Lista de blocos inválida.";
    for (const i of p.itens) {
      if (!i || !Number.isInteger(Number(i.entrega_id))) return "Bloco inválido.";
      if (i.cartelas && typeof i.cartelas !== "object") return "Cartelas inválidas.";
      if (Object.keys(i.cartelas || {}).length > 1000) return "Cartelas demais num bloco.";
    }
    if (p.pagamentos !== undefined && !Array.isArray(p.pagamentos)) return "Pagamentos inválidos.";
    for (const pg of (p.pagamentos || []).slice(0, 10)) {
      if (!FORMAS.includes(pg?.forma)) return "Forma de pagamento inválida.";
      if (pg.pix_id) return "Pix com QR Code só pode ser lançado com internet.";
      if (!(Number(pg.valor) >= 0)) return "Valor inválido.";
    }
    return null;
  }

  /* monta o acerto só com o que AINDA está com o responsável agora */
  async function filtrarItens(p) {
    const respId = Number(p.responsavel_id);
    const itens = (p.itens || []).slice(0, 200);
    const ids = [...new Set(itens.map(i => Number(i.entrega_id)))];
    const avisos = [];
    if (!ids.length) return { itens: [], avisos };

    const { data: ents, error: ee } = await supabase.from("blocos_entregas")
      .select("id, responsavel_id, status, separada, bloco_id").in("id", ids);
    if (ee) throw new Error("ler entregas: " + ee.message);
    const cts = await lerTudo(() => supabase.from("blocos_cartelas")
      .select("numero, status, entrega_id").in("entrega_id", ids).order("numero"), 30);
    const entPor = new Map((ents || []).map(e => [e.id, e]));
    const ctPor = new Map((cts || []).map(c => [c.numero, c]));

    const out = [];
    let puladas = 0, divergentes = [];
    for (const i of itens) {
      const e = entPor.get(Number(i.entrega_id));
      if (!e || Number(e.responsavel_id) !== respId || e.status === "cancelada") {
        avisos.push(`Um bloco (entrega ${i.entrega_id}) não está mais com esta pessoa (entrega cancelada ou trocada); foi pulado.`);
        continue;
      }
      if (e.separada) { avisos.push(`Um bloco (entrega ${e.id}) ainda constava só como separado; foi pulado.`); continue; }
      const cartelas = {};
      for (const [n, para] of Object.entries(i.cartelas || {})) {
        if (!["vendida", "devolvida", "com_responsavel"].includes(para)) continue;
        const num = parseInt(n, 10);
        if (!Number.isFinite(num) || para === "com_responsavel") continue;
        const atual = ctPor.get(num);
        if (!atual || Number(atual.entrega_id) !== e.id) { divergentes.push(num); continue; }
        if (atual.status === "com_responsavel") { cartelas[num] = para; continue; }
        if (atual.status === para) puladas++;            /* outro aparelho já lançou igual */
        else divergentes.push(num);                      /* outro aparelho lançou diferente */
      }
      const item = { entrega_id: e.id, cartelas };
      if (typeof i.bonus_usado === "boolean") item.bonus_usado = i.bonus_usado;
      out.push(item);
    }
    if (puladas) avisos.push(`${puladas} cartela(s) já tinham sido acertadas igual por outro lançamento; não foram contadas de novo.`);
    if (divergentes.length) avisos.push(`Cartela(s) ${divergentes.slice(0, 15).join(", ")}${divergentes.length > 15 ? "…" : ""} já estavam acertadas DIFERENTE (vendida × voltou) por outro lançamento. Confira com a pessoa.`);
    return { itens: out, avisos };
  }

  function lerPagamentos(p) {
    return (p.pagamentos || []).slice(0, 10)
      .map(pg => {
        const valor = arred(String(pg?.valor ?? 0).replace(",", "."));
        const det = Array.isArray(pg?.detalhe) ? pg.detalhe.slice(0, 500).map(Number).filter(Number.isFinite) : null;
        return { forma: pg.forma, valor, detalhe: det && det.length ? { cartelas: det } : null };
      })
      .filter(pg => pg.valor > 0 && FORMAS.includes(pg.forma));
  }

  async function aplicarAcerto(op, ctx) {
    const p = op.payload;
    /* já gravado antes (a resposta se perdeu): devolve o mesmo resultado */
    const { data: ja } = await supabase.from("blocos_acertos").select("id, vendidas, devolvidas, valor_devido, valor_pago").eq("sync_op_id", op.op_id).maybeSingle();
    if (ja) return { status: "aplicada", resultado: { acerto_id: ja.id, vendidas: ja.vendidas, devolvidas: ja.devolvidas, valor_devido: Number(ja.valor_devido), valor_pago: Number(ja.valor_pago), ja_existia: true } };

    const pagamentos = lerPagamentos(p);
    const valorPago = arred(pagamentos.reduce((s, x) => s + x.valor, 0));
    const hora = op.criado_em ? new Date(op.criado_em).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Porto_Velho" }) : "";
    const obs = texto([texto(p.observacao, 240), `(lançado sem internet${hora ? " às " + hora : ""})`].filter(Boolean).join(" "), 300);

    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const { itens, avisos } = await filtrarItens(p);
      const mexe = itens.some(i => Object.keys(i.cartelas).length || typeof i.bonus_usado === "boolean");
      if (!itens.some(i => Object.keys(i.cartelas).length) && valorPago <= 0) {
        return { status: "conflito", aviso: "Nada foi lançado: " + (avisos.join(" ") || "não havia cartelas nem valor recebido."), resultado: null };
      }
      const { data, error } = await supabase.rpc("fpss_blocos_acertar_op", {
        p_op_id: op.op_id,
        p_responsavel_id: Number(p.responsavel_id),
        p_itens: mexe ? itens : [],
        p_valor_pago: valorPago,
        p_observacao: obs,
        p_lancador_id: ctx.usuario.id,
        p_lancador_nome: ctx.usuario.nome,
        p_pagamentos: pagamentos
      });
      if (!error) {
        return {
          status: avisos.length ? "conflito" : "aplicada",
          aviso: avisos.length ? avisos.join(" ") : null,
          resultado: { acerto_id: data.acerto_id, vendidas: data.vendidas, devolvidas: data.devolvidas, valor_devido: Number(data.valor_devido), valor_pago: Number(data.valor_pago), ja_existia: data.ja_existia === true }
        };
      }
      const { codigo } = codigoErro(error);
      /* outro aparelho acertou no meio do caminho: confere de novo e tenta outra vez */
      if (codigo === "CARTELA_JA_ACERTADA" || codigo === "ENTREGA_INVALIDA" || codigo === "ENTREGA_SEPARADA") continue;
      if (codigo === "ACERTO_VAZIO") return { status: "conflito", aviso: "Nada foi lançado: " + (avisos.join(" ") || "não havia o que acertar."), resultado: null };
      if (ERROS[codigo]) throw recusar(ERROS[codigo]);
      throw new Error("acertar: " + (error.message || codigo));     /* erro temporário: o aparelho tenta de novo */
    }
    throw new Error("acertar: muitas mudanças ao mesmo tempo");
  }

  /* ------------------------- OPERAÇÃO: ENTREGA ------------------------- */
  function validarEntrega(p) {
    const r = p.responsavel || {};
    if (!(Number(r.id) > 0) && !String(r.nome || "").trim()) return "Informe quem recebeu.";
    if (p.separada === true) return "Separar blocos só com internet.";
    if (!Array.isArray(p.blocos) || !p.blocos.length || p.blocos.length > 200) return "Lista de blocos inválida.";
    for (const x of p.blocos) {
      if (!Number.isInteger(Number(x?.bloco_id)) || !Array.isArray(x.cartelas) || !x.cartelas.length || x.cartelas.length > 1000) return "Bloco inválido.";
    }
    if (!(Number(p.plano_id) > 0)) return "Escolha o plano.";
    if (!(Number(p.distribuidor_id) > 0)) return "Escolha o distribuidor.";
    if (p.assinatura != null && (typeof p.assinatura !== "string" || !/^data:image\/(png|jpeg);base64,/.test(p.assinatura) || p.assinatura.length > 600000)) return "Assinatura inválida.";
    if (!p.assinatura && p.sem_assinatura !== true) return "Falta a assinatura.";
    return null;
  }

  /* tira as cartelas que já não estão livres (outro aparelho entregou antes) */
  async function filtrarBlocos(p) {
    const nums = [...new Set(p.blocos.flatMap(x => x.cartelas.map(n => parseInt(n, 10)).filter(Number.isFinite)))];
    const cts = [];
    for (let i = 0; i < nums.length; i += 500) {
      const { data, error } = await supabase.from("blocos_cartelas").select("numero, bloco_id, status, entrega_id").in("numero", nums.slice(i, i + 500)).limit(1000);
      if (error) throw new Error("ler cartelas: " + error.message);
      cts.push(...(data || []));
    }
    const por = new Map(cts.map(c => [c.numero, c]));
    const ocupadas = [], blocos = [];
    for (const x of p.blocos) {
      const livres = [];
      for (const n of x.cartelas.map(v => parseInt(v, 10)).filter(Number.isFinite)) {
        const c = por.get(n);
        if (c && Number(c.bloco_id) === Number(x.bloco_id) && (c.status === "estoque" || c.status === "devolvida")) livres.push(n);
        else ocupadas.push(n);
      }
      if (livres.length) blocos.push({ bloco_id: Number(x.bloco_id), cartelas: livres });
    }
    return { blocos, ocupadas };
  }

  async function aplicarEntrega(op, ctx) {
    const p = op.payload;
    const lancador = { id: ctx.usuario.id, nome: ctx.usuario.nome };
    /* reenvio de uma entrega que já entrou (a resposta se perdeu): devolve a mesma, sem conferir de novo */
    const { data: ja } = await supabase.from("blocos_recibos").select("id, responsavel_id").eq("sync_op_id", op.op_id).maybeSingle();
    if (ja) return { status: "aplicada", resultado: { recibo_id: ja.id, responsavel_id: ja.responsavel_id, ja_existia: true } };
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const { blocos, ocupadas } = await filtrarBlocos(p);
      const aviso = ocupadas.length
        ? `Cartela(s) ${ocupadas.slice(0, 15).join(", ")}${ocupadas.length > 15 ? "…" : ""} já estavam com outra pessoa (entregues por outro lançamento) e NÃO foram entregues de novo. Confira quem está com elas.`
        : null;
      if (!blocos.length) {
        return { status: "conflito", aviso: "Nada foi entregue: " + (aviso || "nenhuma cartela livre."), resultado: null };
      }
      const out = await executarEntrega(supabase, { ...p, blocos, separada: false, data_entrega: undefined }, lancador,
        { opId: op.op_id, entregueEm: op.criado_em || null });
      if (out.http === 200) {
        const j = out.json;
        return { status: aviso && !j.ja_existia ? "conflito" : "aplicada", aviso: j.ja_existia ? null : aviso,
          resultado: { recibo_id: j.recibo_id, responsavel_id: j.responsavel_id, cartelas: j.cartelas, ja_existia: j.ja_existia === true } };
      }
      if (out.json && out.json.codigo === "CARTELA_INDISPONIVEL") continue;   /* corrida: confere de novo */
      if (out.http === 400 || out.http === 409) throw recusar(out.json.erro || "Entrega recusada.");
      throw new Error("entregar: " + (out.json && out.json.erro));          /* temporário: tenta de novo depois */
    }
    throw new Error("entregar: muitas mudanças ao mesmo tempo");
  }

  /* ------------------------- CÓPIAS DE CONSULTA ------------------------- */
  async function lerTudo(montar, max = 20) {
    const out = [];
    for (let i = 0; i < max; i++) {
      const { data, error } = await montar().range(i * PAGINA, i * PAGINA + PAGINA - 1);
      if (error) throw new Error(error.message);
      out.push(...(data || []));
      if (!data || data.length < PAGINA) break;
    }
    return out;
  }

  /* "versão" geral dos blocos: muda a cada lançamento (todo lançamento grava no histórico) */
  async function versaoBlocos() {
    const [{ data: h }, { count: nr }, { count: nb }] = await Promise.all([
      supabase.from("blocos_historico").select("id").order("id", { ascending: false }).limit(1),
      supabase.from("blocos_responsaveis").select("id", { count: "exact", head: true }),
      supabase.from("blocos").select("id", { count: "exact", head: true })
    ]);
    return `${(h && h[0] && h[0].id) || 0}:${nr || 0}:${nb || 0}`;
  }
  const semMudanca = cursor => ({ dados: [], cursor, modo: "mesclar" });

  /* lista de responsáveis com o resumo (com ele, vendidas, saldo...) */
  async function lerResponsaveis(cursor) {
    const v = await versaoBlocos();
    if (cursor === v) return semMudanca(v);
    const dados = await lerTudo(() => supabase.from("blocos_resumo_responsavel")
      .select("id, nome, comunidade, telefone, endereco, com_responsavel, vendidas, devolvidas, entregues, blocos, ultima_entrega, valor_devido, valor_pago, saldo, ultimo_acerto, comunidade_id, provisorio, blocos_separados")
      .order("id"));
    return { dados, cursor: v, modo: "substituir" };
  }

  /* catálogo de blocos (sequencial e faixa) */
  async function lerCatalogo(cursor) {
    const v = await versaoBlocos();
    const chave = v.split(":")[2];
    if (cursor === chave) return semMudanca(chave);
    const dados = await lerTudo(() => supabase.from("blocos").select("id, sequencial, numero_inicial, numero_final, quantidade, created_at, criado_por_nome").order("id"), 40);
    return { dados, cursor: chave, modo: "substituir" };
  }

  /* leitura incremental por (atualizado_em, chave): só o que mudou desde o último cursor */
  function incremental(tabela, colunas, chave, mapear) {
    return async (cursor) => {
      const c = cursor && typeof cursor === "object" ? cursor : null;
      let q = supabase.from(tabela).select(colunas);
      if (c && c.ts) {
        q = c.k != null
          ? q.or(`atualizado_em.gt.${c.ts},and(atualizado_em.eq.${c.ts},${chave}.gt.${c.k})`)
          : q.gte("atualizado_em", c.ts);
      }
      const { data, error } = await q.order("atualizado_em", { ascending: true }).order(chave, { ascending: true }).limit(PAGINA);
      if (error) throw new Error(error.message);
      const linhas = data || [];
      const dados = await mapear(linhas);
      if (linhas.length === PAGINA) {
        const u = linhas[linhas.length - 1];
        return { dados, cursor: { ts: new Date(u.atualizado_em).toISOString(), k: u[chave] }, modo: "mesclar", tem_mais: true };
      }
      /* em dia: na próxima vez pede de novo os últimos 2 min (sem perder nada que terminou atrasado) */
      const ultimo = linhas.length ? Date.parse(linhas[linhas.length - 1].atualizado_em) : (c && c.ts ? Date.parse(c.ts) : 0);
      const marca = Math.max(0, Math.min(ultimo || 0, Date.now() - FOLGA_MS));
      return { dados, cursor: { ts: new Date(marca).toISOString(), k: null }, modo: "mesclar" };
    };
  }

  const lerCartelas = incremental("blocos_cartelas", "numero, status, entrega_id, bloco_id, atualizado_em", "numero",
    async linhas => linhas.map(c => ({ id: c.numero, s: c.status, e: c.entrega_id, b: c.bloco_id })));

  const lerEntregas = incremental("blocos_entregas",
    "id, bloco_id, responsavel_id, recibo_id, plano_nome, comissao_pct, cobra, preco, quantidade_entregue, tem_bonus, bonus_usado, status, separada, entregue_em, created_at, lancador_nome, distribuidor_nome, atualizado_em",
    "id",
    async linhas => {
      if (!linhas.length) return [];
      /* valor devido acumulado de cada entrega (acertos que não foram desfeitos) */
      const itens = await lerTudo(() => supabase.from("blocos_acerto_itens")
        .select("id, entrega_id, valor_devido, blocos_acertos(desfeito)").in("entrega_id", linhas.map(e => e.id)).order("id"), 10);
      const devido = {};
      (itens || []).filter(i => !(i.blocos_acertos && i.blocos_acertos.desfeito)).forEach(i => { devido[i.entrega_id] = arred((devido[i.entrega_id] || 0) + Number(i.valor_devido || 0)); });
      return linhas.map(e => ({
        id: e.id, bloco_id: e.bloco_id, responsavel_id: e.responsavel_id, recibo_id: e.recibo_id,
        plano_nome: e.plano_nome, comissao_pct: Number(e.comissao_pct), cobra: e.cobra, preco: Number(e.preco),
        quantidade_entregue: e.quantidade_entregue, tem_bonus: e.tem_bonus, bonus_usado: e.bonus_usado,
        status: e.status, separada: e.separada === true, entregue_em: e.entregue_em || null, created_at: e.created_at,
        lancador_nome: e.lancador_nome, distribuidor_nome: e.distribuidor_nome || null, valor_devido: devido[e.id] || 0
      }));
    });

  /* cartelas de bloco já pagas no site (para abater o "Pix no site" sem internet) */
  async function lerPagasSite(cursor) {
    const { data: ult, count } = await supabase.from("cartelas").select("data_pagamento", { count: "exact" })
      .eq("status", "pago").order("data_pagamento", { ascending: false, nullsFirst: false }).limit(1);
    const v = `${count || 0}:${(ult && ult[0] && ult[0].data_pagamento) || ""}`;
    if (cursor === v) return semMudanca(v);
    const { data, error } = await supabase.rpc("fpss_blocos_pagas_site").range(0, 49999);
    if (error) throw new Error(error.message);
    return { dados: (data || []).map(x => ({ id: x.numero, numero_chance1: x.numero_chance1, nome_comprador: x.nome_comprador, via_pix: x.via_pix === true })), cursor: v, modo: "substituir" };
  }

  /* cartelas PAGAS do site para a conferência do sorteio (tela Cartelas) */
  async function lerCartelasPagas(cursor) {
    const { data: ult, count } = await supabase.from("cartelas").select("data_pagamento", { count: "exact" })
      .eq("status", "pago").order("data_pagamento", { ascending: false, nullsFirst: false }).limit(1);
    const v = `${count || 0}:${(ult && ult[0] && ult[0].data_pagamento) || ""}`;
    if (cursor === v) return semMudanca(v);
    const dados = [];
    for (let i = 0; i < 60; i++) {
      const { data, error } = await supabase.rpc("fpss_cartelas_pagas_conferencia").range(i * PAGINA, i * PAGINA + PAGINA - 1);
      if (error) throw new Error(error.message);
      dados.push(...(data || []).map(x => ({ id: x.numero_chance1, c2: x.numero_chance2, tipo: x.tipo, nome: x.nome_comprador, pago_em: x.data_pagamento })));
      if (!data || data.length < PAGINA) break;
    }
    return { dados, cursor: v, modo: "substituir" };
  }

  return {
    handlers: {
      blocos_acerto:  { permissao: "blocos_acertar", validar: validarAcerto, aplicar: aplicarAcerto },
      blocos_entrega: { permissao: "blocos_entregar", maxPayload: 700000, validar: validarEntrega, aplicar: aplicarEntrega }
    },
    provedores: {
      /* a tela Cartelas (conferência do sorteio) também consulta a situação da cartela física */
      blocos_responsaveis: { permissao: ["blocos", "cartelas"], ler: lerResponsaveis },
      blocos_catalogo:     { permissao: ["blocos", "cartelas"], ler: lerCatalogo },
      blocos_entregas:     { permissao: ["blocos", "cartelas"], ler: lerEntregas },
      blocos_cartelas:     { permissao: ["blocos", "cartelas"], ler: lerCartelas },
      blocos_pagas_site:   { permissao: "blocos_acertar", ler: lerPagasSite },
      cartelas_pagas:      { permissao: "cartelas", ler: lerCartelasPagas }
    }
  };
}

module.exports = { criarSyncBlocos };
