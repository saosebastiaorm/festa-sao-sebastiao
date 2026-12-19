/* =====================================================
   ARQUIVO: src/contatos/contatos.js
   Tela do admin "Contatos (WhatsApp)": junta, sem repetir, os
   telefones de quem compra cartela, recebe blocos, vende cartela,
   faz pedidos (churrasco etc.), entrou no Grupo VIP ou respondeu a
   enquete. Só LEITURA. Protegida por exigirPagina("contatos").
===================================================== */
function registrarRotasContatos(app, { supabase, exigirPagina, criarLimitador }) {
  const acesso = exigirPagina("contatos");
  const limite = criarLimitador({ janelaMs: 60 * 1000, max: 30 });
  const limiteEnvio = criarLimitador({ janelaMs: 60 * 1000, max: 150 });

  /* telefone brasileiro → só dígitos com 55; null se não der para usar */
  function normalizar(v) {
    let d = String(v ?? "").replace(/\D/g, "");
    if (d.startsWith("0")) d = d.replace(/^0+/, "");
    if (d.length > 11 && d.startsWith("55")) d = d.slice(2);
    if (d.length !== 10 && d.length !== 11) return null;
    if (d.length === 11 && d[2] !== "9") return null;      /* 11 dígitos precisam ser celular (9...) */
    if (d.length === 10 && /[2-5]/.test(d[2])) return null;  /* telefone fixo (começa com 2 a 5) não tem WhatsApp */
    /* celular salvo no formato antigo, sem o 9 da frente: (69) 9848-8635 → (69) 99848-8635 */
    if (d.length === 10) d = d.slice(0, 2) + "9" + d.slice(2);
    return "55" + d;
  }

  async function lerTudo(tabela, colunas, filtro) {
    const POR = 1000, MAX = 30000;
    let tudo = [];
    for (let de = 0; de < MAX; de += POR) {
      let q = supabase.from(tabela).select(colunas).range(de, de + POR - 1);
      if (filtro) q = filtro(q);
      const { data, error } = await q;
      if (error) return { erro: error.message, linhas: [] };
      tudo = tudo.concat(data || []);
      if (!data || data.length < POR) break;
    }
    return { linhas: tudo };
  }

  app.get("/admin/contatos", limite, acesso, async (req, res) => {
    const avisos = [];
    const fontes = await Promise.all([
      lerTudo("cartelas", "nome_comprador, whatsapp_comprador, criado_em, data_pagamento", q => q.eq("status", "pago")),
      lerTudo("blocos_responsaveis", "id, nome, telefone, comunidade, provisorio, created_at"),
      lerTudo("vendedores_cartela", "nome, telefone, ativo, created_at"),
      lerTudo("pedidos", "nome, sobrenome, telefone, produto_tipo, status_pagamento, reembolsado_em, created_at", q => q.eq("status_pagamento", "pago").is("reembolsado_em", null)),
      lerTudo("vip", "nome, whatsapp, created_at"),
      lerTudo("enquetes", "nome, whatsapp, created_at"),
      lerTudo("blocos_entregas", "responsavel_id, plano_nome, status")
    ]);
    const [cart, resp, vend, ped, vip, enq, entr] = fontes;
    ["cartelas", "blocos_responsaveis", "vendedores_cartela", "pedidos", "vip", "enquetes", "blocos_entregas"].forEach((n, i) => {
      if (fontes[i].erro) { console.error("[CONTATOS]", n, fontes[i].erro); avisos.push(`Não foi possível ler "${n}".`); }
    });

    const mapa = new Map();
    let semTelefoneValido = 0;
    function add(classe, nome, tel, detalhe, quando) {
      const t = normalizar(tel);
      if (!t) { if (String(tel ?? "").replace(/\D/g, "").length) semTelefoneValido++; return; }
      let c = mapa.get(t);
      if (!c) { c = { telefone: t, nome: "", classes: new Set(), detalhes: new Set(), planos: new Set(), comunidades: new Set(), primeiro: null, ultimo: null }; mapa.set(t, c); }
      const ms = quando ? new Date(quando).getTime() : NaN;
      if (Number.isFinite(ms)) { if (c.primeiro === null || ms < c.primeiro) c.primeiro = ms; if (c.ultimo === null || ms > c.ultimo) c.ultimo = ms; }
      const n = String(nome ?? "").replace(/\s+/g, " ").trim();
      if (n && n.length > c.nome.length) c.nome = n;
      c.classes.add(classe);
      if (detalhe) c.detalhes.add(String(detalhe).trim());
      return c;
    }
    cart.linhas.forEach(r => add("compradores_cartela", r.nome_comprador, r.whatsapp_comprador, null, r.data_pagamento || r.criado_em));
    /* parceiros = quem recebeu blocos no plano "Parceria" (revendem e ficam com o dinheiro; pagamento diferente) */
    const parceirosIds = new Set(entr.linhas.filter(e => /parceria/i.test(e.plano_nome || "") && e.status !== "cancelada").map(e => e.responsavel_id));
    /* plano de venda de cada responsável (Comunidade, Pastoral, Ambulante, Voluntário...): a tela filtra por ele */
    const planosDe = new Map();
    entr.linhas.filter(e => e.status !== "cancelada" && e.plano_nome).forEach(e => {
      if (!planosDe.has(e.responsavel_id)) planosDe.set(e.responsavel_id, new Set());
      planosDe.get(e.responsavel_id).add(String(e.plano_nome).trim());
    });
    resp.linhas.filter(r => !r.provisorio).forEach(r => {
      const c = add("responsaveis_blocos", r.nome, r.telefone, r.comunidade, r.created_at);
      if (c) (planosDe.get(r.id) || new Set(["Sem bloco no momento"])).forEach(p => c.planos.add(p));
      /* nome da comunidade para a mensagem ({comunidade}); parceiro guarda o nome da empresa nesse campo, então fica de fora */
      if (c && r.comunidade && !parceirosIds.has(r.id)) c.comunidades.add(String(r.comunidade).replace(/\s+/g, " ").trim());
      if (parceirosIds.has(r.id)) add("parceiros", r.nome, r.telefone, null, r.created_at);
    });
    vend.linhas.filter(r => r.ativo !== false).forEach(r => add("vendedores", r.nome, r.telefone, null, r.created_at));
    ped.linhas.forEach(r => add("pedidos", [r.nome, r.sobrenome].filter(Boolean).join(" "), r.telefone, r.produto_tipo, r.created_at));
    vip.linhas.forEach(r => add("vip", r.nome, r.whatsapp, null, r.created_at));
    enq.linhas.forEach(r => add("enquete", r.nome, r.whatsapp, null, r.created_at));

    const contatos = [...mapa.values()]
      .map(c => ({ nome: c.nome, telefone: c.telefone, classes: [...c.classes], detalhes: [...c.detalhes].join(" · "), planos: [...c.planos], comunidades: [...c.comunidades],
        primeiro_registro: c.primeiro ? new Date(c.primeiro).toISOString() : null, ultimo_registro: c.ultimo ? new Date(c.ultimo).toISOString() : null }))
      .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
    res.json({ sucesso: true, total: contatos.length, sem_telefone_valido: semTelefoneValido, avisos, contatos });
  });

  /* ---- Conferência: cada comunidade da paróquia x responsável, plano dos blocos e telefone (só leitura) ---- */
  app.get("/admin/contatos/conferir-comunidades", limite, acesso, async (req, res) => {
    const [com, resp, entr] = await Promise.all([
      lerTudo("blocos_comunidades", "id, ordem, nome, ativa"),
      lerTudo("blocos_responsaveis", "id, nome, telefone, comunidade, comunidade_id"),
      lerTudo("blocos_entregas", "responsavel_id, plano_nome, status")
    ]);
    const erro = com.erro || resp.erro || entr.erro;
    if (erro) { console.error("[CONTATOS] conferir", erro); return res.status(500).json({ sucesso: false, erro: "Não foi possível ler os dados dos blocos." }); }
    const chave = v => String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
    const planos = new Map();
    entr.linhas.filter(e => e.status !== "cancelada" && e.plano_nome).forEach(e => {
      if (!planos.has(e.responsavel_id)) planos.set(e.responsavel_id, new Set());
      planos.get(e.responsavel_id).add(String(e.plano_nome).trim());
    });
    const porFone = new Map();
    resp.linhas.forEach(r => { const t = normalizar(r.telefone); if (t) porFone.set(t, (porFone.get(t) || 0) + 1); });
    const ehComunidade = p => /comunidade da par/i.test(p);
    const linhas = [];
    const ligados = new Set();
    com.linhas.filter(c => c.ativa !== false).sort((a, b) => (a.ordem || 0) - (b.ordem || 0)).forEach(c => {
      const rs = resp.linhas.filter(r => r.comunidade_id === c.id || (!r.comunidade_id && chave(r.comunidade) && chave(r.comunidade) === chave(c.nome)));
      if (!rs.length) { linhas.push({ comunidade: c.nome, responsavel: "", telefone: "", planos: "", situacao: "sem_responsavel" }); return; }
      rs.forEach(r => {
        ligados.add(r.id);
        const ps = [...(planos.get(r.id) || [])];
        const t = normalizar(r.telefone);
        let situacao = "ok";
        if (!ps.length) situacao = "sem_bloco";
        else if (!ps.some(ehComunidade)) situacao = "outro_plano";
        else if (!t) situacao = "sem_telefone";
        else if (porFone.get(t) > 1) situacao = "fone_repetido";
        linhas.push({ comunidade: c.nome, responsavel: r.nome, telefone: r.telefone || "", planos: ps.join(", "), situacao });
      });
    });
    /* quem recebeu no plano "Comunidade da paróquia" mas não está ligado a nenhuma comunidade da lista */
    resp.linhas.filter(r => !ligados.has(r.id) && [...(planos.get(r.id) || [])].some(ehComunidade)).forEach(r => {
      linhas.push({ comunidade: r.comunidade || "", responsavel: r.nome, telefone: r.telefone || "", planos: [...planos.get(r.id)].join(", "), situacao: "fora_da_lista" });
    });
    res.json({ sucesso: true, total_comunidades: com.linhas.filter(c => c.ativa !== false).length, linhas });
  });

  /* ---- Envio de aviso um a um: marca quem já recebeu cada aviso (campanha) ---- */
  const limparCampanha = v => String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

  app.get("/admin/contatos/envios", limiteEnvio, exigirPagina("contatos_envio"), async (req, res) => {
    const campanha = limparCampanha(req.query.campanha);
    if (!campanha) return res.status(400).json({ sucesso: false, erro: "Informe o nome do aviso." });
    const r = await lerTudo("contatos_envios", "telefone, enviado_em, enviado_por", q => q.eq("campanha", campanha));
    if (r.erro) {
      console.error("[CONTATOS] envios", r.erro);
      return res.json({ sucesso: true, envios: [], aviso: "Controle de envios ainda não está ativo no servidor (rode o SQL 2026-11-02-contatos-envios.sql). Por enquanto a marcação fica só neste aparelho." });
    }
    res.json({ sucesso: true, envios: r.linhas });
  });

  app.post("/admin/contatos/envios", limiteEnvio, exigirPagina("contatos_envio"), async (req, res) => {
    const campanha = limparCampanha(req.body?.campanha);
    const telefone = normalizar(req.body?.telefone);
    if (!campanha || !telefone) return res.status(400).json({ sucesso: false, erro: "Aviso ou telefone inválido." });
    if (req.body?.enviado === false) {
      const { error } = await supabase.from("contatos_envios").delete().eq("campanha", campanha).eq("telefone", telefone);
      if (error) { console.error("[CONTATOS] envios", error.message); return res.status(500).json({ sucesso: false, erro: "Não foi possível desmarcar." }); }
      return res.json({ sucesso: true });
    }
    const quem = String(req.nomeUsuario || req.usuarioAdmin?.email || "").slice(0, 100) || null;
    const { error } = await supabase.from("contatos_envios").upsert({ campanha, telefone, enviado_em: new Date().toISOString(), enviado_por: quem }, { onConflict: "campanha,telefone" });
    if (error) { console.error("[CONTATOS] envios", error.message); return res.status(500).json({ sucesso: false, erro: "Não foi possível marcar como enviado." }); }
    res.json({ sucesso: true });
  });
}

module.exports = { registrarRotasContatos };
