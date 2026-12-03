/* =====================================================
   ARQUIVO: src/sync/sync.js
   Sincronização do modo offline (caixa e retirada).

   Regras:
   - O servidor é a única fonte da verdade. O aparelho só manda OPERAÇÕES
     (cada uma com op_id único) e recebe cópias de consulta (pull).
   - Idempotência: o mesmo op_id nunca é aplicado duas vezes.
   - Cada tipo de operação é aplicado por um "handler" que reutiliza a
     lógica que já existe no sistema (venda do caixa, entrega etc.).
   - Nada é apagado: a operação fica em sync_operacoes com o resultado.

   Handler = {
     permissao: "caixa",                      // chave da tela/função exigida
     maxPayload: 20000,                       // opcional: tamanho máximo do JSON da operação
     validar(payload) -> string|null,        // texto do erro ou null
     aplicar(op, ctx) -> { status?, resultado?, aviso? }
        // status: "aplicada" (padrão) ou "conflito"
        // para RECUSAR: throw Object.assign(new Error("motivo"), { recusada: true })
   }
   Provedor de leitura = async (cursorAnterior, ctx) -> { dados, cursor, modo }
        // modo: "substituir" (padrão) | "mesclar" (por chave "id")
===================================================== */
const crypto = require("crypto");
const LIMITE_OFFLINE_PADRAO = 180, LIMITE_OFFLINE_MIN = 30, LIMITE_OFFLINE_MAX = 720;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_OPS_LOTE = 100;
const MAX_PAYLOAD = 20000;      /* caracteres do JSON de cada operação */
const EM_ANDAMENTO_MS = 60 * 1000;

function registrarRotasSync(app, opcoes) {
  const {
    supabase, exigirPagina, criarLimitador,
    handlers = {}, provedores = {},
    paginasSync = ["caixa", "retirada", "leitor"],
    paginaConflitos = "caixas",
    paginaConfig = "usuarios",
    versaoMinimaPadrao = 0
  } = opcoes;

  const acessoSync = exigirPagina(...paginasSync);
  const acessoConflitos = exigirPagina(paginaConflitos);
  const acessoConfig = exigirPagina(paginaConfig);
  const limitePush = criarLimitador({ janelaMs: 60 * 1000, max: 120 });
  const limitePull = criarLimitador({ janelaMs: 60 * 1000, max: 240 });
  const limiteAdmin = criarLimitador({ janelaMs: 60 * 1000, max: 60 });

  const agora = () => new Date().toISOString();
  const texto = (v, n) => String(v ?? "").slice(0, n);

  /* chave pode ser uma tela/função ou uma lista (basta ter uma); admin pode tudo */
  function temPermissao(req, chave) {
    if (req.papelUsuario === "admin") return true;
    const p = req.paginasUsuario;
    const chaves = Array.isArray(chave) ? chave : [chave];
    if (!p || !chaves.filter(Boolean).length) return false;
    const tem = k => Array.isArray(p) ? p.includes(k) : (typeof p.has === "function" ? p.has(k) : false);
    return chaves.some(k => k && tem(k));
  }

  /* ---------- código de prorrogação por aparelho ----------
     Quando o aparelho passa do limite offline, a equipe pode liberar mais 60 min
     digitando um código de 6 números. O código é calculado do código do aparelho
     (não é guardado); o aparelho só recebe a "impressão" dele (PBKDF2). */
  const segredoCodigos = () => String(process.env.SYNC_CODE_SECRET || process.env.SUPABASE_KEY || "fpss-sync");
  function codigoDoAparelho(id) {
    const h = crypto.createHmac("sha256", segredoCodigos()).update("codigo:" + id).digest();
    return String(h.readUInt32BE(0) % 1000000).padStart(6, "0");
  }
  function impressaoDoAparelho(id) {
    const salt = crypto.createHmac("sha256", segredoCodigos()).update("sal:" + id).digest().subarray(0, 16);
    const iter = 100000;
    const hash = crypto.pbkdf2Sync(codigoDoAparelho(id), salt, iter, 32, "sha256");
    return { salt: salt.toString("base64"), iter, hash: hash.toString("base64") };
  }

  /* ---------- configuração (com cache curto) ---------- */
  let cacheConfig = { em: 0, valor: null };
  async function lerConfig(forcar) {
    if (!forcar && cacheConfig.valor && Date.now() - cacheConfig.em < 10000) return cacheConfig.valor;
    const padrao = { modo_offline: false, versao_minima_app: versaoMinimaPadrao, limite_offline_min: LIMITE_OFFLINE_PADRAO, ativa: false };
    try {
      const { data, error } = await supabase.from("sync_config").select("chave, valor");
      if (error || !data) { cacheConfig = { em: Date.now(), valor: padrao }; return padrao; }
      const m = Object.fromEntries(data.map(r => [r.chave, r.valor]));
      const cfg = {
        modo_offline: m.modo_offline === true,
        versao_minima_app: Number(m.versao_minima_app) || 0,
        limite_offline_min: Math.min(LIMITE_OFFLINE_MAX, Math.max(LIMITE_OFFLINE_MIN, Number(m.limite_offline_min) || LIMITE_OFFLINE_PADRAO)),
        ativa: true
      };
      cacheConfig = { em: Date.now(), valor: cfg };
      return cfg;
    } catch (e) { return padrao; }
  }

  /* ---------- PUSH: aparelho → servidor ---------- */
  app.post("/sync/push", limitePush, acessoSync, async (req, res) => {
    const cfg = await lerConfig();
    if (!cfg.modo_offline) return res.status(503).json({ sucesso: false, desligado: true, erro: "O modo offline está desligado no servidor." });

    const body = req.body || {};
    const ap = body.aparelho || {};
    const versao = Number(ap.versao_app) || 0;
    if (versao < cfg.versao_minima_app) {
      return res.status(426).json({ sucesso: false, atualizar: true, versao_minima_app: cfg.versao_minima_app, erro: "Atualize o aplicativo para continuar." });
    }
    const lista = Array.isArray(body.operacoes) ? body.operacoes : null;
    if (!lista) return res.status(400).json({ sucesso: false, erro: "Lote inválido." });
    if (lista.length > MAX_OPS_LOTE) return res.status(400).json({ sucesso: false, erro: `Lote grande demais (máx. ${MAX_OPS_LOTE}).` });

    const usuario = { id: req.usuarioAdmin?.id || null, nome: texto(req.nomeUsuario || req.usuarioAdmin?.email, 80) };
    const aparelhoId = UUID.test(String(ap.id || "")) ? ap.id : null;
    if (aparelhoId) {
      supabase.from("sync_aparelhos").upsert({
        id: aparelhoId, usuario_id: usuario.id, usuario_nome: usuario.nome,
        nome: texto(ap.nome, 60), versao_app: texto(ap.versao_app, 20), ultima_vez: agora()
      }, { onConflict: "id" }).then(() => {}, () => {});
    }

    const resultados = [];
    for (const item of lista) resultados.push(await processar(item, req, usuario, aparelhoId));
    res.json({ sucesso: true, resultados });
  });

  async function processar(item, req, usuario, aparelhoId) {
    const op_id = String(item?.op_id || "");
    if (!UUID.test(op_id)) return { op_id, status: "recusada", erro: "Código da operação inválido." };
    const tipo = String(item.tipo || "");
    const h = handlers[tipo];
    if (!h) return { op_id, status: "recusada", erro: "Tipo de operação desconhecido." };
    const payload = item.payload && typeof item.payload === "object" ? item.payload : null;
    if (!payload) return { op_id, status: "recusada", erro: "Dados da operação inválidos." };
    /* cada tipo pode aceitar mais (ex.: entrega de blocos leva a assinatura em imagem) */
    if (JSON.stringify(payload).length > (h.maxPayload || MAX_PAYLOAD)) return { op_id, status: "recusada", erro: "Operação grande demais." };
    if (!temPermissao(req, h.permissao)) return { op_id, status: "recusada", erro: "Sem permissão para esta operação." };
    /* a operação só vale para quem a criou (aparelho trocado de usuário não pode jogar venda no caixa de outro) */
    if (!item.usuario_id || item.usuario_id !== usuario.id) return { op_id, status: "recusada", erro: "Operação feita por outro usuário. Entre com o usuário que a fez para enviar." };
    const erroVal = h.validar ? h.validar(payload) : null;
    if (erroVal) return { op_id, status: "recusada", erro: String(erroVal) };

    const criado = item.criado_em && !isNaN(Date.parse(item.criado_em)) ? new Date(item.criado_em).toISOString() : null;
    const nova = {
      op_id, aparelho_id: aparelhoId, usuario_id: usuario.id, usuario_nome: usuario.nome, tipo, payload,
      status: "recebida", criado_no_aparelho_em: criado, recebido_em: agora()
    };

    const ins = await supabase.from("sync_operacoes").insert(nova);
    if (ins.error) {
      if (ins.error.code !== "23505") {
        console.error("[SYNC] gravar operação", ins.error.message);
        return { op_id, status: "erro_temporario", erro: "Servidor ocupado. Tente de novo." };
      }
      /* já existe: devolve o resultado anterior (idempotência) */
      const ex = await supabase.from("sync_operacoes").select("*").eq("op_id", op_id).maybeSingle();
      const r = ex.data;
      if (!r) return { op_id, status: "erro_temporario", erro: "Tente de novo." };
      if (r.status !== "recebida") return resposta(r);
      if (Date.now() - new Date(r.recebido_em).getTime() < EM_ANDAMENTO_MS) return { op_id, status: "em_andamento" };
      /* ficou "recebida" há mais de 1 min: o servidor caiu no meio — tenta aplicar de novo (o handler também é idempotente por op_id) */
    }

    try {
      const out = (await h.aplicar({ op_id, tipo, payload, criado_em: criado }, { supabase, usuario, op_id, req })) || {};
      let status = out.status === "conflito" ? "conflito" : "aplicada";
      let aviso = out.aviso ? String(out.aviso) : "";
      if (payload.em_prorrogacao === true) {
        status = "conflito";
        aviso = (aviso ? aviso + " " : "") + "Feita com o limite offline PRORROGADO por código: conferir.";
      }
      const upd = { status, resultado: out.resultado ?? null, aviso: aviso ? texto(aviso, 300) : null, erro: null, aplicado_em: agora() };
      await supabase.from("sync_operacoes").update(upd).eq("op_id", op_id);
      return resposta({ op_id, ...upd });
    } catch (e) {
      if (e && e.recusada) {
        const upd = { status: "recusada", erro: texto(e.message, 300), aplicado_em: agora() };
        await supabase.from("sync_operacoes").update(upd).eq("op_id", op_id);
        return resposta({ op_id, ...upd });
      }
      console.error("[SYNC] aplicar", tipo, e && e.message);
      /* erro inesperado: NÃO marca como final; o aparelho tenta de novo depois */
      return { op_id, status: "erro_temporario", erro: "Não foi possível aplicar agora. Vai tentar de novo." };
    }
  }
  const resposta = r => ({ op_id: r.op_id, status: r.status, resultado: r.resultado ?? null, aviso: r.aviso ?? null, erro: r.erro ?? null });

  /* ---------- PULL: servidor → aparelho (só o que mudou) ---------- */
  app.get("/sync/pull", limitePull, acessoSync, async (req, res) => {
    const cfg = await lerConfig();
    if (!cfg.modo_offline) return res.status(503).json({ sucesso: false, desligado: true });
    const aparelhoPull = UUID.test(String(req.query.aparelho || "")) ? String(req.query.aparelho) : null;
    if (aparelhoPull) {
      supabase.from("sync_aparelhos").upsert({
        id: aparelhoPull, usuario_id: req.usuarioAdmin?.id || null, usuario_nome: texto(req.nomeUsuario || req.usuarioAdmin?.email, 80),
        nome: texto(req.query.nome, 60), versao_app: texto(req.query.versao, 20), ultima_vez: agora()
      }, { onConflict: "id" }).then(() => {}, () => {});
    }
    let cursores = {};
    try { cursores = req.query.cursor ? JSON.parse(String(req.query.cursor).slice(0, 4000)) : {}; } catch (e) { cursores = {}; }
    const out = {};
    for (const [nome, prov] of Object.entries(provedores)) {
      if (prov.permissao && !temPermissao(req, prov.permissao)) continue;
      try {
        const r = await prov.ler(cursores?.[nome] ?? null, { supabase, req });
        out[nome] = { dados: r.dados ?? [], cursor: r.cursor ?? null, modo: r.modo === "mesclar" ? "mesclar" : "substituir", tem_mais: r.tem_mais === true };
      } catch (e) {
        console.error("[SYNC] pull", nome, e && e.message);
        out[nome] = { erro: true };
      }
    }
    res.json({
      sucesso: true, servidor_em: agora(), versao_minima_app: cfg.versao_minima_app,
      limite_offline_min: cfg.limite_offline_min,
      prorrogacao: aparelhoPull ? impressaoDoAparelho(aparelhoPull) : null,
      provedores: out
    });
  });

  /* ---------- Painel da equipe ---------- */
  app.get("/admin/sync/pendencias", limiteAdmin, acessoConflitos, async (req, res) => {
    const { data, error } = await supabase.from("sync_operacoes").select("status, aparelho_id, tipo").limit(5000);
    if (error) return res.json({ sucesso: true, resumo: {}, aviso: "Tabelas de sincronização ainda não criadas (rode o SQL 2026-11-30-sync-offline.sql)." });
    const resumo = {};
    for (const r of data || []) { resumo[r.status] = (resumo[r.status] || 0) + 1; }
    res.json({ sucesso: true, resumo });
  });

  app.get("/admin/sync/conflitos", limiteAdmin, acessoConflitos, async (req, res) => {
    const { data, error } = await supabase.from("sync_operacoes").select("*").in("status", ["conflito", "recusada"]).is("revisado_em", null).order("recebido_em", { ascending: false }).limit(300);
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível listar." });
    res.json({ sucesso: true, conflitos: data || [] });
  });

  app.post("/admin/sync/conflitos/:op_id/resolver", limiteAdmin, acessoConflitos, async (req, res) => {
    const op_id = String(req.params.op_id || "");
    if (!UUID.test(op_id)) return res.status(400).json({ sucesso: false, erro: "Código inválido." });
    const upd = { revisado_por: texto(req.nomeUsuario, 80), revisado_em: agora(), nota_revisao: texto(req.body?.nota, 300) };
    const { error } = await supabase.from("sync_operacoes").update(upd).eq("op_id", op_id);
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível salvar." });
    res.json({ sucesso: true });
  });

  app.get("/admin/sync/aparelhos", limiteAdmin, acessoConfig, async (req, res) => {
    const { data, error } = await supabase.from("sync_aparelhos").select("id, nome, usuario_nome, ultima_vez").order("ultima_vez", { ascending: false }).limit(60);
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível listar." });
    res.json({ sucesso: true, aparelhos: (data || []).map(a => ({ ...a, codigo_prorrogacao: codigoDoAparelho(a.id) })) });
  });

  app.get("/admin/sync/config", limiteAdmin, acessoConfig, async (req, res) => {
    res.json({ sucesso: true, config: await lerConfig(true) });
  });

  app.post("/admin/sync/config", limiteAdmin, acessoConfig, async (req, res) => {
    const linhas = [];
    if (typeof req.body?.modo_offline === "boolean") linhas.push({ chave: "modo_offline", valor: req.body.modo_offline, atualizado_em: agora() });
    if (req.body?.limite_offline_min !== undefined) {
      const n = Math.round(Number(req.body.limite_offline_min));
      if (!Number.isFinite(n) || n < LIMITE_OFFLINE_MIN || n > LIMITE_OFFLINE_MAX) return res.status(400).json({ sucesso: false, erro: `O limite offline deve ficar entre ${LIMITE_OFFLINE_MIN} e ${LIMITE_OFFLINE_MAX} minutos.` });
      linhas.push({ chave: "limite_offline_min", valor: n, atualizado_em: agora() });
    }
    if (req.body?.versao_minima_app !== undefined && Number.isFinite(Number(req.body.versao_minima_app))) linhas.push({ chave: "versao_minima_app", valor: Number(req.body.versao_minima_app), atualizado_em: agora() });
    if (!linhas.length) return res.status(400).json({ sucesso: false, erro: "Nada para alterar." });
    const { error } = await supabase.from("sync_config").upsert(linhas, { onConflict: "chave" });
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível salvar." });
    cacheConfig = { em: 0, valor: null };
    res.json({ sucesso: true, config: await lerConfig(true) });
  });
}

module.exports = { registrarRotasSync };
