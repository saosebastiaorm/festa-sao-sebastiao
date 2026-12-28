const crypto = require("crypto");
/* =====================================================================
   FPSS 2027 — DISTRIBUIÇÃO DE BLOCOS DE CARTELAS FÍSICAS
   ARQUIVO: src/blocos/blocos.js   (2026-10-05)

   Controle dos blocos entregues aos distribuidores (comunidades,
   ambulantes, voluntários, parceiros) e da prestação de contas,
   que pode ser feita em partes até o último minuto da festa.

   Quem pode usar: administradores e usuários com "acesso_blocos"
   (tela Usuários). Cada lançamento grava o LANÇADOR (quem estava
   logado), que é o responsável pela informação.

   As operações que mexem em cartelas (cadastrar faixa, entregar,
   acertar, desfazer, cancelar) rodam em funções do banco
   (database/2026-10-05-distribuicao-blocos.sql) — atômicas, então
   dois lançadores ao mesmo tempo nunca entregam a mesma cartela.
===================================================================== */

const ERROS = {
  FAIXA_INVALIDA: "Faixa inválida. Confira o número inicial, o final e o tamanho do bloco.",
  FAIXA_GRANDE_DEMAIS: "Faixa grande demais de uma vez (máximo 60 mil cartelas).",
  FAIXA_JA_CADASTRADA: "Essa faixa já tem cartela cadastrada (a partir da cartela {x}).",
  BLOCOS_COM_MOVIMENTO: "Não dá para excluir: algum desses blocos está em nome de alguém (separado, entregue ou acertado). Cancele a entrega primeiro e tente de novo.",
  PLANO_INVALIDO: "Escolha o plano.",
  SEM_BLOCOS: "Escolha pelo menos um bloco.",
  RESPONSAVEL_INVALIDO: "Responsável não encontrado.",
  RESPONSAVEL_SEM_NOME: "Informe o nome de quem está recebendo.",
  BLOCO_INVALIDO: "Bloco não encontrado.",
  BLOCO_SEM_CARTELAS: "O bloco {x} ficou sem nenhuma cartela marcada.",
  CARTELA_INDISPONIVEL: "A cartela {x} não está disponível (já está com alguém). Atualize e confira.",
  ENTREGA_INVALIDA: "Entrega não encontrada para esse responsável.",
  ENTREGA_COM_ACERTO: "Essa entrega já teve acerto. Desfaça o acerto antes de cancelar.",
  SITUACAO_INVALIDA: "Situação de cartela inválida.",
  CARTELA_JA_ACERTADA: "A cartela {x} já foi acertada por outro lançamento. Atualize a tela.",
  ACERTO_VAZIO: "Nada para acertar: marque cartelas ou informe um valor pago.",
  VALOR_INVALIDO: "Valor pago inválido.",
  ACERTO_INVALIDO: "Acerto não encontrado ou já desfeito.",
  ACERTO_POSTERIOR: "Esse bloco teve outro acerto depois deste. Desfaça primeiro o mais recente.",
  CARTELA_ALTERADA: "A cartela {x} mudou depois desse acerto; não dá para desfazer automaticamente.",
  COMUNIDADE_INVALIDA: "Comunidade não encontrada na lista.",
  DISTRIBUIDOR_INVALIDO: "Escolha quem da equipe entregou os blocos (distribuidor).",
  SEPARAR_SEM_COMUNIDADE: "Para separar blocos sem o nome de quem vai receber, escolha a comunidade (ou digite o parceiro).",
  ENTREGA_SEPARADA: "Esse bloco ainda está só separado (não foi entregue). Confirme a entrega antes de acertar.",
  ENTREGA_NAO_SEPARADA: "Algum desses blocos não está mais separado. Atualize a tela."
};

function traduzirErro(error) {
  const msg = String(error?.message || error || "");
  const m = msg.match(/([A-Z_]{6,})(?::(\S+))?/);
  if (m && ERROS[m[1]]) return ERROS[m[1]].replace("{x}", m[2] || "");
  return null;
}

const arred = v => Math.round(Number(v || 0) * 100) / 100;
/* data em que a entrega foi feita (YYYY-MM-DD). Hoje ou vazio = usa a hora do lançamento.
   Passada = grava ao meio-dia de Rondônia. Futura ou inválida = erro. */
function lerDataEntrega(v) {
  if (v === undefined || v === null || v === "") return { ok: true, iso: null };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
  if (!m) return { ok: false };
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return { ok: false };
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Porto_Velho" });
  if (String(v) > hoje || m[1] < "2026") return { ok: false };
  return { ok: true, iso: String(v) === hoje ? null : `${v}T12:00:00-04:00` };
}
const texto = (v, max = 200) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);
const soDigitos = v => String(v ?? "").replace(/\D/g, "");
/* telefone para gravar: só dígitos; celular sem o 9 da frente ganha o 9 ((69) 9848-8635 → 69998488635) */
const foneCel = v => {
  let d = soDigitos(v).slice(0, 13);
  if (d.length === 10 && /[6-9]/.test(d[2])) d = d.slice(0, 2) + "9" + d.slice(2);
  else if (d.length === 12 && d.startsWith("55") && /[6-9]/.test(d[4])) d = d.slice(0, 4) + "9" + d.slice(4);
  return d;
};
/* número da cartela como foi digitado → id (sem o dígito verificador):
   "24194-68" → 24194 · "2419468" → 24194 · "6793" → 6793 */
function idCartela(v) {
  const bruto = String(v ?? "").trim().replace(/\s/g, "");
  const m = /^(\d+)-(\d{1,2})$/.exec(bruto);
  if (m) return parseInt(m[1], 10);
  if (/^\d+$/.test(bruto)) return parseInt(bruto.length > 5 ? bruto.slice(0, -2) : bruto, 10);
  return NaN;
}

/* função (cargo) de quem recebeu: só grava se foi informada; não derruba a entrega se a coluna ainda não existe */
async function gravarFuncao(supabase, responsavelId, funcao) {
  const f = texto(funcao, 60);
  if (!responsavelId || !f) return;
  const { error } = await supabase.from("blocos_responsaveis").update({ funcao: f }).eq("id", Number(responsavelId));
  if (error) console.error("[BLOCOS] não gravou a função (rode o SQL 2026-10-31-funcao-responsavel.sql):", error.message);
}

/* observação de quem recebeu (digitada na tela de entrega): só grava se foi informada;
   se a pessoa já tinha observação, acrescenta no fim (não apaga a antiga) */
async function gravarObservacao(supabase, responsavelId, observacao) {
  const o = texto(observacao, 300);
  if (!responsavelId || !o) return;
  const { data: atual } = await supabase.from("blocos_responsaveis").select("observacao").eq("id", Number(responsavelId)).maybeSingle();
  const antes = String(atual?.observacao || "").trim();
  if (antes && antes.toLowerCase().includes(o.toLowerCase())) return;
  const nova = (antes ? antes + " · " + o : o).slice(0, 300);
  const { error } = await supabase.from("blocos_responsaveis").update({ observacao: nova }).eq("id", Number(responsavelId));
  if (error) console.error("[BLOCOS] não gravou a observação:", error.message);
}

const UUID_OP = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/* ---------------------------------------------------------------------
   ENTREGA de blocos — usada pela rota (com internet) e pela fila do modo
   offline (src/blocos/sync-blocos.js), com as MESMAS regras.
   opcoes.opId: código único (não grava 2x)  ·  opcoes.entregueEm: hora real
   da entrega feita sem internet. Devolve { http, json }.
--------------------------------------------------------------------- */
async function executarEntrega(supabase, b, lancador, opcoes = {}) {
  const resp = (http, json) => ({ http, json });
  const opId = UUID_OP.test(String(opcoes.opId || b.op_id || "")) ? String(opcoes.opId || b.op_id) : null;
  if (opId) {
    /* já gravada (a resposta se perdeu): devolve a mesma entrega */
    const { data: rec, error: er } = await supabase.from("blocos_recibos").select("id, responsavel_id").eq("sync_op_id", opId).maybeSingle();
    if (!er && rec) {
      const { data: ents } = await supabase.from("blocos_entregas").select("id, quantidade_entregue, blocos(sequencial, numero_inicial, numero_final)").eq("recibo_id", rec.id).order("id");
      return resp(200, { sucesso: true, ja_existia: true, recibo_id: rec.id, responsavel_id: rec.responsavel_id,
        cartelas: (ents || []).reduce((t, e) => t + Number(e.quantidade_entregue || 0), 0),
        entregas: (ents || []).map(e => ({ entrega_id: e.id, sequencial: e.blocos?.sequencial, numero_inicial: e.blocos?.numero_inicial, numero_final: e.blocos?.numero_final, quantidade: e.quantidade_entregue })) });
    }
  }
  const dEnt = lerDataEntrega(b.data_entrega);
  if (!dEnt.ok) return resp(400, { sucesso: false, erro: "Data da entrega inválida (não pode ser futura)." });
  const r = b.responsavel || {};
  const comunidadeId = Number(r.comunidade_id) || null;
  let responsavel = r.id
    ? { id: Number(r.id), comunidade_id: comunidadeId, comunidade: texto(r.comunidade, 100), telefone: foneCel(r.telefone), endereco: texto(r.endereco, 200) }
    : { nome: texto(r.nome, 100), comunidade_id: comunidadeId, comunidade: texto(r.comunidade, 100), telefone: foneCel(r.telefone), endereco: texto(r.endereco, 200) };

  let assinatura = typeof b.assinatura === "string" ? b.assinatura : null;
  if (assinatura && (!/^data:image\/(png|jpeg);base64,/.test(assinatura) || assinatura.length > 600000)) {
    return resp(400, { sucesso: false, erro: "Assinatura inválida. Limpe e assine de novo." });
  }
  const separada = b.separada === true;
  if (separada) assinatura = null;
  if (!separada && !assinatura && b.sem_assinatura !== true) {
    return resp(400, { sucesso: false, erro: "Peça para a pessoa assinar com o dedo antes de confirmar." });
  }

  const blocos = (Array.isArray(b.blocos) ? b.blocos : []).slice(0, 200).map(x => ({
    bloco_id: Number(x.bloco_id),
    cartelas: (Array.isArray(x.cartelas) ? x.cartelas : []).map(n => parseInt(n, 10)).filter(Number.isFinite).slice(0, 1000)
  }));

  /* plano que exige cadastro: a pessoa precisa estar em "Vendedores de cartela" */
  let vendedorLigar = null;
  {
    const { data: plano } = await supabase.from("blocos_planos").select("*").eq("id", Number(b.plano_id) || 0).maybeSingle();
    if (plano && plano.exige_cadastro) {
      const MSG = `O plano "${plano.nome}" exige cadastro de vendedor. Cadastre a pessoa em Vendedores de cartela e escolha o vendedor aqui.`;
      let vendedorId = Number(b.vendedor_id) || null;
      let jaLigado = false;
      if (responsavel.id) {
        const { data: rr } = await supabase.from("blocos_responsaveis").select("vendedor_id").eq("id", responsavel.id).maybeSingle();
        if (rr && rr.vendedor_id) { vendedorId = rr.vendedor_id; jaLigado = true; }
      }
      if (!vendedorId) return resp(409, { sucesso: false, erro: MSG });
      const { data: vend } = await supabase.from("vendedores_cartela").select("id,nome,ativo").eq("id", vendedorId).maybeSingle();
      if (!vend || !vend.ativo) return resp(409, { sucesso: false, erro: "Esse vendedor não está cadastrado ou está inativo. " + MSG });
      if (responsavel.id && !jaLigado) {
        const { error: eLig } = await supabase.from("blocos_responsaveis").update({ vendedor_id: vendedorId }).eq("id", responsavel.id);
        if (eLig) return resp(409, { sucesso: false, erro: eLig.code === "23505" ? `${vend.nome} já está ligado a outro cadastro de responsável. Busque o cadastro dele pelo nome.` : "Não foi possível ligar o vendedor ao responsável." });
      } else if (!responsavel.id) {
        const { data: existente } = await supabase.from("blocos_responsaveis").select("id").eq("vendedor_id", vendedorId).maybeSingle();
        if (existente) responsavel = { id: existente.id, comunidade_id: comunidadeId, comunidade: responsavel.comunidade, telefone: responsavel.telefone, endereco: responsavel.endereco };
        else vendedorLigar = vendedorId;
      }
    }
  }

  const args = {
    p_responsavel: responsavel,
    p_blocos: blocos,
    p_plano_id: Number(b.plano_id) || null,
    p_assinatura: assinatura,
    p_lancador_id: lancador.id,
    p_lancador_nome: lancador.nome,
    p_distribuidor_id: Number(b.distribuidor_id) || null,
    p_separada: separada
  };
  /* com código único (SQL 2026-12-01); sem o SQL, segue como antes */
  let { data, error } = opId
    ? await supabase.rpc("fpss_blocos_entregar_op", { ...args, p_op_id: opId })
    : { data: null, error: { code: "SEM_OP" } };
  if (!opId || (error && (error.code === "PGRST202" || /fpss_blocos_entregar_op/.test(String(error.message || ""))))) {
    ({ data, error } = await supabase.rpc("fpss_blocos_entregar", args));
  }
  if (error) {
    const traduzido = traduzirErro(error);
    if (!traduzido) console.error("[BLOCOS] Erro ao registrar a entrega.", error);
    return resp(traduzido ? 409 : 500, { sucesso: false, erro: traduzido || "Erro ao registrar a entrega.", codigo: (String(error.message || "").match(/[A-Z_]{6,}/) || [null])[0] });
  }
  if (data && data.ja_existia) return resp(200, { sucesso: true, ...data });
  const entregueEm = !separada ? (opcoes.entregueEm || dEnt.iso) : null;
  if (entregueEm && data && data.recibo_id) {
    const { error: eD } = await supabase.from("blocos_entregas").update({ entregue_em: entregueEm }).eq("recibo_id", data.recibo_id);
    if (eD) console.error("[BLOCOS] não gravou a data da entrega:", eD.message);
  }
  await gravarFuncao(supabase, data && data.responsavel_id, r.funcao);
  await gravarObservacao(supabase, data && data.responsavel_id, r.observacao);
  if (vendedorLigar && data && data.responsavel_id) {
    const { error: eLig } = await supabase.from("blocos_responsaveis").update({ vendedor_id: vendedorLigar }).eq("id", data.responsavel_id);
    if (eLig) console.error("[BLOCOS] não ligou o vendedor ao responsável:", eLig.message);
  }
  return resp(200, { sucesso: true, ...data });
}

function registrarRotasBlocos(app, { supabase, limitadorOperador, paginasDoUsuario, PAPEIS_VALIDOS, criarPix, consultarPix, garantirPapeis }) {

  const papeisValidos = PAPEIS_VALIDOS || ["admin", "padrao", "voluntario"];

  /* ------------------------- AUTENTICAÇÃO -------------------------- */
  async function exigirAcessoBlocos(req, res, next) {
    try {
      if (garantirPapeis) await garantirPapeis();   /* perfis criados na tela Usuários */
      const token = String(req.headers.authorization || "").replace("Bearer ", "").trim();
      if (!token) return res.status(401).json({ sucesso: false, erro: "Sessão não encontrada. Faça login novamente." });
      const { data: u, error: eu } = await supabase.auth.getUser(token);
      if (eu || !u?.user) return res.status(401).json({ sucesso: false, erro: "Sessão inválida ou expirada. Faça login novamente." });
      const { data: perfil } = await supabase
        .from("user_profiles").select("*").eq("id", u.user.id).maybeSingle();
      if (!perfil || !papeisValidos.includes(perfil.role)) {
        return res.status(403).json({ sucesso: false, erro: "Acesso restrito." });
      }
      const admin = perfil.role === "admin";
      let liberadas = [];
      if (!admin) {
        /* Blocos liberado pelo perfil (Usuários → Perfis de acesso) ou
           individualmente (acesso_blocos). A consulta de uma cartela
           também serve à tela Cartelas (Conferência rápida). */
        liberadas = paginasDoUsuario ? await paginasDoUsuario(perfil) : (perfil.acesso_blocos === true ? ["blocos"] : []);
        const consultaCartela = req.method === "GET" && req.path.startsWith("/admin/blocos/cartela/");
        if (!liberadas.includes("blocos") && !(consultaCartela && liberadas.includes("cartelas"))) {
          return res.status(403).json({ sucesso: false, erro: "Seu usuário não tem acesso à Distribuição de Blocos. Peça a um administrador para liberar na tela Usuários." });
        }
      }
      req.lancador = { id: u.user.id, nome: perfil.nome || u.user.email, admin, liberadas };
      next();
    } catch (e) {
      console.error("[BLOCOS] erro ao verificar acesso:", e);
      return res.status(500).json({ sucesso: false, erro: "Erro interno ao verificar permissão." });
    }
  }

  function somenteAdmin(req, res, next) {
    if (!req.lancador?.admin) return res.status(403).json({ sucesso: false, erro: "Só administradores podem fazer isso." });
    next();
  }

  /* Função dentro de Blocos (Usuários → Perfis de acesso). Admin sempre pode;
     os demais precisam de pelo menos uma das chaves informadas. */
  function pode(...chaves) {
    return (req, res, next) => {
      const l = req.lancador;
      if (l?.admin || chaves.some(c => (l?.liberadas || []).includes(c))) return next();
      return res.status(403).json({ sucesso: false, erro: "Seu usuário não tem permissão para esta função. Peça a um administrador para liberar em Usuários → Perfis de acesso." });
    };
  }

  const base = [limitadorOperador, exigirAcessoBlocos].filter(Boolean);

  function falha(res, error, padrao, status = 400) {
    const traduzido = traduzirErro(error);
    if (!traduzido) console.error("[BLOCOS]", padrao, error);
    return res.status(traduzido ? status : 500).json({ sucesso: false, erro: traduzido || padrao });
  }

  async function historico(acao, descricao, dados, lancador) {
    await supabase.from("blocos_historico").insert({
      acao, descricao, dados, lancador_id: lancador.id, lancador_nome: lancador.nome
    });
  }

  /* --------------------------- QUEM SOU ---------------------------- */
  app.get("/admin/blocos/me", ...base, (req, res) => {
    res.json({ sucesso: true, nome: req.lancador.nome, admin: req.lancador.admin, funcoes: req.lancador.liberadas || [] });
  });

  /* ------------------------ CONFIG E PLANOS ------------------------ */
  app.get("/admin/blocos/config", ...base, async (req, res) => {
    const [{ data: config }, { data: planos }] = await Promise.all([
      supabase.from("blocos_config").select("*").eq("id", 1).maybeSingle(),
      supabase.from("blocos_planos").select("*").order("ordem").order("id")
    ]);
    res.json({ sucesso: true, config, planos: planos || [] });
  });

  app.put("/admin/blocos/config", ...base, pode("blocos_config"), async (req, res) => {
    const b = req.body || {};
    const dados = {};
    if (b.preco_cartela !== undefined) {
      const v = arred(String(b.preco_cartela).replace(",", "."));
      if (!(v > 0)) return res.status(400).json({ sucesso: false, erro: "Preço inválido." });
      dados.preco_cartela = v;
    }
    if (b.tamanho_com_bonus !== undefined) {
      const t = parseInt(b.tamanho_com_bonus, 10);
      if (!(t >= 1)) return res.status(400).json({ sucesso: false, erro: "Tamanho inválido." });
      dados.tamanho_com_bonus = t;
    }
    if (b.meta_devolucao !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.meta_devolucao))) return res.status(400).json({ sucesso: false, erro: "Data da meta inválida." });
      dados.meta_devolucao = b.meta_devolucao;
    }
    if (b.digitos !== undefined) {
      const d = parseInt(b.digitos, 10);
      if (!(d >= 1 && d <= 8)) return res.status(400).json({ sucesso: false, erro: "Quantidade de dígitos inválida." });
      dados.digitos = d;
    }
    dados.atualizado_em = new Date().toISOString();
    const { error } = await supabase.from("blocos_config").update(dados).eq("id", 1);
    if (error) return falha(res, error, "Erro ao salvar configuração.");
    await historico("config", "Alterou a configuração dos blocos", dados, req.lancador);
    res.json({ sucesso: true });
  });

  function lerPlano(b) {
    const nome = texto(b.nome, 60);
    const comissao = arred(String(b.comissao_pct ?? 0).replace(",", "."));
    if (!nome) return { erro: "Informe o nome do plano." };
    if (comissao < 0 || comissao > 100) return { erro: "Comissão deve ser de 0 a 100%." };
    const dados = { nome, comissao_pct: comissao, cobra: b.cobra !== false, ativo: b.ativo !== false, descricao: texto(b.descricao, 200) || null };
    // envia as 2 cartas da visita? (coluna criada no SQL 2026-10-09-plano-envia-carta.sql)
    if (b.envia_carta !== undefined) dados.envia_carta = b.envia_carta === true;
    // exige cadastro de vendedor para entregar neste plano (SQL 2026-10-12f-plano-exige-cadastro.sql)
    if (b.exige_cadastro !== undefined) dados.exige_cadastro = b.exige_cadastro === true;
    return { dados };
  }

  app.post("/admin/blocos/planos", ...base, pode("blocos_config"), async (req, res) => {
    const p = lerPlano(req.body || {});
    if (p.erro) return res.status(400).json({ sucesso: false, erro: p.erro });
    const { data: ult } = await supabase.from("blocos_planos").select("ordem").order("ordem", { ascending: false }).limit(1);
    p.dados.ordem = (ult?.[0]?.ordem || 0) + 1;
    const { error } = await supabase.from("blocos_planos").insert(p.dados);
    if (error) return falha(res, error, error.code === "23505" ? "Já existe um plano com esse nome." : "Erro ao criar plano.");
    await historico("plano", `Criou o plano ${p.dados.nome} (${p.dados.comissao_pct}%)`, p.dados, req.lancador);
    res.json({ sucesso: true });
  });

  app.put("/admin/blocos/planos/:id", ...base, pode("blocos_config"), async (req, res) => {
    const p = lerPlano(req.body || {});
    if (p.erro) return res.status(400).json({ sucesso: false, erro: p.erro });
    const { error } = await supabase.from("blocos_planos").update(p.dados).eq("id", Number(req.params.id));
    if (error && /envia_carta/.test(error.message || "")) {
      return res.status(400).json({ sucesso: false, erro: "Falta rodar no Supabase o SQL 2026-10-09-plano-envia-carta.sql (coluna Carta?)." });
    }
    if (error && /exige_cadastro/.test(error.message || "")) {
      return res.status(400).json({ sucesso: false, erro: "Falta rodar no Supabase o SQL 2026-10-12f-plano-exige-cadastro.sql (coluna Cadastro?)." });
    }
    if (error) return falha(res, error, "Erro ao salvar plano.");
    await historico("plano", `Alterou o plano ${p.dados.nome} (${p.dados.comissao_pct}%${p.dados.ativo ? "" : ", desativado"}) — vale para as próximas entregas`, p.dados, req.lancador);
    res.json({ sucesso: true });
  });

  /* ---------------------- CADASTRO DE BLOCOS ----------------------- */
  app.post("/admin/blocos/faixa", ...base, pode("blocos_cadastro"), async (req, res) => {
    const b = req.body || {};
    const { data, error } = await supabase.rpc("fpss_blocos_cadastrar_faixa", {
      p_inicio: idCartela(b.inicio),
      p_fim: idCartela(b.fim),
      p_tamanho: parseInt(b.tamanho, 10),
      p_lancador_id: req.lancador.id,
      p_lancador_nome: req.lancador.nome
    });
    if (error) return falha(res, error, "Erro ao cadastrar blocos.");
    res.json({ sucesso: true, ...data });
  });

  app.post("/admin/blocos/faixa/excluir", ...base, pode("blocos_cadastro"), async (req, res) => {
    const b = req.body || {};
    const { data, error } = await supabase.rpc("fpss_blocos_excluir_faixa", {
      p_seq_inicio: parseInt(b.seq_inicio, 10),
      p_seq_fim: parseInt(b.seq_fim, 10),
      p_lancador_id: req.lancador.id,
      p_lancador_nome: req.lancador.nome
    });
    if (error) return falha(res, error, "Erro ao excluir blocos.");
    res.json({ sucesso: true, ...data });
  });

  // catálogo: blocos por faixa de sequencial (tela Blocos e formulário de visita)
  app.get("/admin/blocos/catalogo", ...base, async (req, res) => {
    const de = Math.max(1, parseInt(req.query.de, 10) || 1);
    const qtd = Math.min(500, Math.max(1, parseInt(req.query.quantidade, 10) || 100));
    // ordenação por coluna (clique no título da coluna) + páginas
    const COLUNAS = ["sequencial", "numero_inicial", "numero_final", "quantidade", "estoque", "com_responsavel", "vendidas", "devolvidas", "responsaveis", "comunidades", "distribuidores", "lancadores", "planos"];
    const ordem = COLUNAS.includes(req.query.ordem) ? req.query.ordem : "sequencial";
    const asc = req.query.dir !== "desc";
    const pagina = Math.max(0, parseInt(req.query.pagina, 10) || 0);
    let q = supabase.from("blocos_resumo_bloco").select("*", { count: "exact" }).gte("sequencial", de)
      .order(ordem, { ascending: asc, nullsFirst: false });
    if (ordem !== "sequencial") q = q.order("sequencial", { ascending: true });
    // livre = nenhuma cartela com distribuidor nem vendida (estoque + devolvidas = todas)
    if (req.query.livres === "1") q = q.eq("com_responsavel", 0).eq("vendidas", 0);
    if (req.query.tamanho) q = q.eq("quantidade", parseInt(req.query.tamanho, 10));
    /* ---- filtros da tela Blocos cadastrados ---- */
    const ate = parseInt(req.query.ate, 10);
    if (Number.isFinite(ate) && ate >= de) q = q.lte("sequencial", ate);
    const cDe = req.query.cartela ? idCartela(req.query.cartela) : NaN;
    const cAte = req.query.cartela_ate ? idCartela(req.query.cartela_ate) : NaN;
    if (Number.isFinite(cDe) && Number.isFinite(cAte)) {
      // faixa: todos os blocos que têm alguma cartela entre a 1ª e a última
      q = q.gte("numero_final", Math.min(cDe, cAte)).lte("numero_inicial", Math.max(cDe, cAte));
    } else if (Number.isFinite(cDe)) {
      q = q.lte("numero_inicial", cDe).gte("numero_final", cDe);
    } else if (Number.isFinite(cAte)) {
      q = q.lte("numero_inicial", cAte);
    }
    const comSem = (campo, v) => { if (v === "com") q = q.gt(campo, 0); else if (v === "sem") q = q.eq(campo, 0); };
    comSem("estoque", req.query.estoque);
    comSem("vendidas", req.query.vendidas);
    comSem("devolvidas", req.query.devolvidas);
    comSem("com_responsavel", req.query.com_responsavel);
    const contem = (campo, v) => {
      const t = texto(v, 60).replace(/[%,()*]/g, "");
      if (t === "-") q = q.is(campo, null);           // "-" = sem ninguém
      else if (t) q = q.ilike(campo, `%${t}%`);
    };
    contem("responsaveis", req.query.responsavel);
    contem("comunidades", req.query.comunidade);
    contem("distribuidores", req.query.distribuidor);
    contem("lancadores", req.query.lancador);
    contem("planos", req.query.plano);
    q = q.range(pagina * qtd, pagina * qtd + qtd - 1);
    const { data, error, count: totalFiltro } = await q;
    if (error) return falha(res, error, "Erro ao carregar blocos.");
    const { count } = await supabase.from("blocos").select("id", { count: "exact", head: true });
    res.json({ sucesso: true, blocos: data || [], total_blocos: count || 0, total_filtro: totalFiltro || 0, pagina, por_pagina: qtd });
  });

  // um bloco com todas as cartelas (pela cartela ou pelo sequencial)
  app.get("/admin/blocos/bloco", ...base, async (req, res) => {
    let bloco = null;
    if (req.query.sequencial) {
      const { data } = await supabase.from("blocos").select("*").eq("sequencial", parseInt(soDigitos(req.query.sequencial), 10)).maybeSingle();
      bloco = data;
    } else if (req.query.cartela) {
      const n = idCartela(req.query.cartela);
      if (Number.isFinite(n)) {
        const { data: c } = await supabase.from("blocos_cartelas").select("bloco_id").eq("numero", n).maybeSingle();
        if (c) {
          const { data } = await supabase.from("blocos").select("*").eq("id", c.bloco_id).maybeSingle();
          bloco = data;
        }
      }
    }
    if (!bloco) return res.status(404).json({ sucesso: false, erro: "Bloco não encontrado. Confira o número (o bloco precisa estar cadastrado em Blocos)." });

    const { data: cartelas } = await supabase.from("blocos_cartelas")
      .select("numero, status, entrega_id").eq("bloco_id", bloco.id).order("numero");
    const entregaIds = [...new Set((cartelas || []).map(c => c.entrega_id).filter(Boolean))];
    let entregas = [];
    if (entregaIds.length) {
      const { data } = await supabase.from("blocos_entregas")
        .select("id, responsavel_id, plano_nome, created_at, lancador_nome, status, blocos_responsaveis(nome, comunidade)")
        .in("id", entregaIds);
      entregas = data || [];
    }
    const porEntrega = Object.fromEntries(entregas.map(e => [e.id, e]));
    res.json({
      sucesso: true,
      bloco,
      cartelas: (cartelas || []).map(c => {
        const e = c.entrega_id ? porEntrega[c.entrega_id] : null;
        return {
          numero: c.numero, status: c.status,
          responsavel: e ? (e.blocos_responsaveis?.nome || "") : null,
          responsavel_id: e ? e.responsavel_id : null
        };
      })
    });
  });

  /* ------------------------- RESPONSÁVEIS -------------------------- */
  /* Blocos SEPARADOS (ainda não entregues), agrupados por quem vai receber.
     Usado pela aba "Separadas" para achar e confirmar a entrega na visita. */
  app.get("/admin/blocos/separadas", ...base, pode("blocos_separadas"), async (req, res) => {
    const busca = texto(req.query.busca, 60).toLowerCase();
    const { data, error } = await supabase
      .from("blocos_entregas")
      .select("id, created_at, lancador_nome, distribuidor_nome, plano_nome, quantidade_entregue, responsavel_id, blocos(sequencial, numero_inicial, numero_final), blocos_responsaveis(id, nome, comunidade, comunidade_id, telefone, provisorio)")
      .eq("separada", true)
      .eq("status", "ativa")
      .order("created_at", { ascending: true })
      .limit(5000);
    if (error) return falha(res, error, "Erro ao carregar os blocos separados.");

    const grupos = new Map();
    (data || []).forEach(e => {
      const r = e.blocos_responsaveis || {};
      const id = e.responsavel_id;
      if (!grupos.has(id)) {
        grupos.set(id, {
          responsavel_id: id,
          nome: r.nome || "",
          comunidade: r.comunidade || "",
          comunidade_id: r.comunidade_id || null,
          telefone: r.telefone || "",
          provisorio: r.provisorio === true,
          blocos: 0, cartelas: 0,
          separado_em: e.created_at, ultimo_em: e.created_at,
          lancadores: new Set(), planos: new Set(),
          faixas: []
        });
      }
      const g = grupos.get(id);
      g.blocos += 1;
      g.cartelas += Number(e.quantidade_entregue || 0);
      if (e.created_at < g.separado_em) g.separado_em = e.created_at;
      if (e.created_at > g.ultimo_em) g.ultimo_em = e.created_at;
      if (e.lancador_nome) g.lancadores.add(e.lancador_nome);
      if (e.plano_nome) g.planos.add(e.plano_nome);
      g.faixas.push({
        entrega_id: e.id,
        sequencial: e.blocos?.sequencial ?? null,
        numero_inicial: e.blocos?.numero_inicial ?? null,
        numero_final: e.blocos?.numero_final ?? null,
        quantidade: e.quantidade_entregue
      });
    });

    let lista = [...grupos.values()].map(g => ({
      ...g,
      lancadores: [...g.lancadores],
      planos: [...g.planos],
      faixas: g.faixas.sort((a, b) => (a.numero_inicial || 0) - (b.numero_inicial || 0))
    }));
    if (busca) {
      const dig = soDigitos(busca);
      const nCartela = /\d/.test(busca) ? idCartela(busca) : NaN;
      lista = lista.filter(g =>
        g.nome.toLowerCase().includes(busca) ||
        g.comunidade.toLowerCase().includes(busca) ||
        (dig && String(g.telefone || "").includes(dig)) ||
        (dig && g.faixas.some(f => String(f.sequencial) === dig ||
          (Number.isFinite(nCartela) && nCartela >= f.numero_inicial && nCartela <= f.numero_final)))
      );
    }
    lista.sort((a, b) => (a.comunidade || a.nome).localeCompare(b.comunidade || b.nome, "pt-BR"));
    res.json({
      sucesso: true,
      grupos: lista,
      totais: {
        grupos: lista.length,
        blocos: lista.reduce((s, g) => s + g.blocos, 0),
        cartelas: lista.reduce((s, g) => s + g.cartelas, 0)
      }
    });
  });

  /* vendedores cadastrados (para planos que exigem cadastro) + quem já está ligado a qual responsável */
  app.get("/admin/blocos/vendedores", ...base, async (req, res) => {
    const { data, error } = await supabase.from("vendedores_cartela")
      .select("id,nome,cpf,telefone,endereco,bairro,cidade,uf,doc_identificacao_path,comprovante_residencia_path").eq("ativo", true).order("nome").limit(1000);
    if (error) return res.json({ sucesso: true, vendedores: [], vinculos: {}, aviso: "Falta rodar o SQL de vendedores." });
    const { data: lig } = await supabase.from("blocos_responsaveis").select("id,vendedor_id").not("vendedor_id", "is", null);
    const vinculos = {};
    (lig || []).forEach(l => { vinculos[l.id] = l.vendedor_id; });
    res.json({ sucesso: true, vinculos, vendedores: (data || []).map(v => ({
      id: v.id, nome: v.nome, cpf_fim: String(v.cpf || "").slice(-3), telefone: v.telefone,
      endereco: [v.endereco, v.bairro, [v.cidade, v.uf].filter(Boolean).join("/")].filter(Boolean).join(", "),
      docs_ok: !!(v.doc_identificacao_path && v.comprovante_residencia_path)
    })) });
  });

  /* parceiros ativos (plano de parceria: escolher o parceiro cadastrado) */
  app.get("/admin/blocos/parceiros", ...base, async (req, res) => {
    const { data, error } = await supabase.from("parceiros").select("id,nome,cota").eq("ativo", true).order("nome").limit(500);
    if (error) return falha(res, error, "Erro ao carregar parceiros.");
    res.json({ sucesso: true, parceiros: data || [] });
  });

  app.get("/admin/blocos/responsaveis", ...base, async (req, res) => {
    const busca = texto(req.query.busca, 60).replace(/[%,()*]/g, "");
    let q = supabase.from("blocos_resumo_responsavel").select("*");
    if (busca) q = q.or(`nome.ilike.%${busca}%,comunidade.ilike.%${busca}%,telefone.ilike.%${soDigitos(busca) || busca}%`);
    if (req.query.pendentes === "1") q = q.or("com_responsavel.gt.0,saldo.gt.0");
    q = q.order("nome").limit(Math.min(300, parseInt(req.query.limite, 10) || 60));
    const { data, error } = await q;
    if (error) return falha(res, error, "Erro ao carregar responsáveis.");
    res.json({ sucesso: true, responsaveis: data || [] });
  });

  app.put("/admin/blocos/responsaveis/:id", ...base, pode("blocos_responsaveis"), async (req, res) => {
    const b = req.body || {};
    const nome = texto(b.nome, 100);
    if (!nome) return res.status(400).json({ sucesso: false, erro: "Informe o nome." });
    let comunidadeTxt = texto(b.comunidade, 100) || null;
    const comunidadeId = Number(b.comunidade_id) || null;
    if (comunidadeId) {
      const { data: com } = await supabase.from("blocos_comunidades").select("nome, local").eq("id", comunidadeId).maybeSingle();
      if (!com) return res.status(400).json({ sucesso: false, erro: "Comunidade não encontrada na lista." });
      comunidadeTxt = com.nome + (com.local ? " - " + com.local : "");
    }
    const dados = {
      nome,
      comunidade_id: comunidadeId,
      comunidade: comunidadeTxt,
      telefone: foneCel(b.telefone) || null,
      endereco: texto(b.endereco, 200) || null,
      observacao: texto(b.observacao, 300) || null
    };
    if (b.funcao !== undefined) dados.funcao = texto(b.funcao, 60) || null;
    const id = Number(req.params.id);
    const { data: antes } = await supabase.from("blocos_responsaveis").select("*").eq("id", id).maybeSingle();
    if (!antes) return res.status(404).json({ sucesso: false, erro: "Responsável não encontrado." });
    const { error } = await supabase.from("blocos_responsaveis").update(dados).eq("id", id);
    if (error) return falha(res, error, "Erro ao salvar.");
    await historico("editar_responsavel", `Editou os dados de ${antes.nome}`, { id, antes, depois: dados }, req.lancador);
    res.json({ sucesso: true });
  });

  // definir/corrigir o distribuidor (quem entregou) das entregas deste responsável
  app.put("/admin/blocos/responsaveis/:id/distribuidor", ...base, pode("blocos_responsaveis"), async (req, res) => {
    const id = Number(req.params.id);
    const todas = req.body?.todas === true;
    const { data: dist } = await supabase.from("blocos_distribuidores").select("id, nome").eq("id", Number(req.body?.distribuidor_id)).maybeSingle();
    if (!dist) return res.status(400).json({ sucesso: false, erro: "Escolha o distribuidor na lista." });
    const { data: resp } = await supabase.from("blocos_responsaveis").select("nome").eq("id", id).maybeSingle();
    if (!resp) return res.status(404).json({ sucesso: false, erro: "Responsável não encontrado." });
    let q = supabase.from("blocos_entregas").update({ distribuidor_id: dist.id, distribuidor_nome: dist.nome })
      .eq("responsavel_id", id).neq("status", "cancelada");
    if (!todas) q = q.is("distribuidor_id", null);
    const { data: alteradas, error } = await q.select("id, recibo_id");
    if (error) return falha(res, error, "Erro ao salvar o distribuidor.");
    const recibos = [...new Set((alteradas || []).map(e => e.recibo_id).filter(Boolean))];
    if (recibos.length) await supabase.from("blocos_recibos").update({ distribuidor_id: dist.id, distribuidor_nome: dist.nome }).in("id", recibos);
    await historico("editar_distribuidor", `Definiu ${dist.nome} como distribuidor de ${(alteradas || []).length} entrega(s) de ${resp.nome}${todas ? " (todas)" : " (as que estavam sem distribuidor)"}`,
      { responsavel_id: id, distribuidor_id: dist.id, todas, entregas: (alteradas || []).map(e => e.id) }, req.lancador);
    res.json({ sucesso: true, alteradas: (alteradas || []).length });
  });

  // ficha completa: entregas, cartelas, acertos
  app.get("/admin/blocos/responsaveis/:id", ...base, async (req, res) => {
    const id = Number(req.params.id);
    const { data: resumo } = await supabase.from("blocos_resumo_responsavel").select("*").eq("id", id).maybeSingle();
    if (!resumo) return res.status(404).json({ sucesso: false, erro: "Responsável não encontrado." });

    const [{ data: dadosResp }, { data: entregas }, { data: acertos }] = await Promise.all([
      supabase.from("blocos_responsaveis").select("observacao, funcao").eq("id", id).maybeSingle()
        .then(async x => x.error ? await supabase.from("blocos_responsaveis").select("observacao").eq("id", id).maybeSingle() : x),
      supabase.from("blocos_entregas")
        .select("*, blocos(sequencial, numero_inicial, numero_final, quantidade)")
        .eq("responsavel_id", id).neq("status", "cancelada").order("id"),
      supabase.from("blocos_acertos").select("*, blocos_acerto_itens(*)")
        .eq("responsavel_id", id).order("created_at", { ascending: false })
    ]);

    /* formas de pagamento de cada acerto (se a tabela ainda não existe, segue sem) */
    const pagamentosPorAcerto = {};
    try {
      const acIds = (acertos || []).map(a => a.id);
      if (acIds.length) {
        const { data: pgs, error: ep } = await supabase.from("blocos_acerto_pagamentos").select("acerto_id, forma, valor, detalhe").in("acerto_id", acIds);
        if (!ep) (pgs || []).forEach(p => { (pagamentosPorAcerto[p.acerto_id] = pagamentosPorAcerto[p.acerto_id] || []).push({ forma: p.forma, valor: Number(p.valor), comprovado: !!(p.detalhe && p.detalhe.pix_txid) }); });
      }
    } catch (e) { /* ignora */ }

    const ids = (entregas || []).map(e => e.id);
    let cartelas = [];
    if (ids.length) {
      const { data } = await supabase.from("blocos_cartelas").select("numero, status, entrega_id").in("entrega_id", ids).order("numero").limit(20000);
      cartelas = data || [];
    }
    const porEntrega = {};
    cartelas.forEach(c => { (porEntrega[c.entrega_id] = porEntrega[c.entrega_id] || []).push({ numero: c.numero, status: c.status }); });

    // valor devido acumulado de cada entrega (soma dos itens de acertos válidos)
    const devidoPorEntrega = {};
    (acertos || []).filter(a => !a.desfeito).forEach(a => (a.blocos_acerto_itens || []).forEach(i => {
      devidoPorEntrega[i.entrega_id] = arred((devidoPorEntrega[i.entrega_id] || 0) + Number(i.valor_devido || 0));
    }));

    /* cartelas bônus (SQL 2026-12-28-cartela-bonus.sql); sem o SQL segue sem */
    let bonus = null;
    try {
      const { data: bl, error: eb } = await supabase.from("cartela_bonus_links")
        .select("*").eq("responsavel_id", id).order("id");
      if (!eb) {
        const cids = (bl || []).map(x => x.cartela_id).filter(Boolean);
        const { data: cs } = cids.length ? await supabase.from("cartelas").select("id, numero_chance1, nome_comprador").in("id", cids) : { data: [] };
        const cPor = new Map((cs || []).map(c => [c.id, c]));
        bonus = (bl || []).map(x => ({ ...x, cartela: x.cartela_id ? cPor.get(x.cartela_id) || null : null }));
      }
    } catch (e) { /* ignora */ }

    res.json({
      sucesso: true,
      bonus,
      responsavel: { ...resumo, observacao: dadosResp?.observacao || null, funcao: dadosResp?.funcao || null },
      entregas: (entregas || []).map(e => ({
        id: e.id, bloco_id: e.bloco_id, recibo_id: e.recibo_id,
        sequencial: e.blocos?.sequencial, numero_inicial: e.blocos?.numero_inicial,
        numero_final: e.blocos?.numero_final, quantidade_bloco: e.blocos?.quantidade,
        plano_nome: e.plano_nome, comissao_pct: Number(e.comissao_pct), cobra: e.cobra, preco: Number(e.preco),
        quantidade_entregue: e.quantidade_entregue, tem_bonus: e.tem_bonus, bonus_usado: e.bonus_usado,
        status: e.status, lancador_nome: e.lancador_nome, distribuidor_nome: e.distribuidor_nome || null, created_at: e.created_at,
        separada: e.separada === true, entregue_em: e.entregue_em || null,
        valor_devido: devidoPorEntrega[e.id] || 0,
        cartelas: porEntrega[e.id] || []
      })),
      acertos: (acertos || []).map(a => ({
        id: a.id, created_at: a.created_at, lancador_nome: a.lancador_nome,
        vendidas: a.vendidas, devolvidas: a.devolvidas,
        valor_bruto: Number(a.valor_bruto), valor_comissao: Number(a.valor_comissao),
        valor_devido: Number(a.valor_devido), valor_pago: Number(a.valor_pago),
        pagamentos: pagamentosPorAcerto[a.id] || [],
        observacao: a.observacao, desfeito: a.desfeito, desfeito_por_nome: a.desfeito_por_nome, desfeito_em: a.desfeito_em,
        itens: (a.blocos_acerto_itens || []).map(i => ({
          entrega_id: i.entrega_id, vendidas: i.vendidas, devolvidas: i.devolvidas,
          valor_devido: Number(i.valor_devido), cartelas: i.cartelas
        }))
      }))
    });
  });

  app.get("/admin/blocos/recibos/:id", ...base, async (req, res) => {
    const { data } = await supabase.from("blocos_recibos")
      .select("*, blocos_responsaveis(nome, comunidade, telefone, endereco)")
      .eq("id", Number(req.params.id)).maybeSingle();
    if (!data) return res.status(404).json({ sucesso: false, erro: "Recibo não encontrado." });
    const { data: entregas } = await supabase.from("blocos_entregas")
      .select("id, plano_nome, quantidade_entregue, status, blocos(sequencial, numero_inicial, numero_final)")
      .eq("recibo_id", data.id).order("id");
    res.json({ sucesso: true, recibo: data, entregas: entregas || [] });
  });


  /* ---------------------------- ENTREGA ---------------------------- */
  app.post("/admin/blocos/entregar", ...base, pode("blocos_entregar"), async (req, res) => {
    const out = await executarEntrega(supabase, req.body || {}, req.lancador);
    res.status(out.http).json(out.json);
  });

  // confirmar a entrega de blocos que estavam só separados (visita feita)
  app.post("/admin/blocos/separacoes/confirmar", ...base, pode("blocos_separadas"), async (req, res) => {
    const b = req.body || {};
    const dEnt = lerDataEntrega(b.data_entrega);
    if (!dEnt.ok) return res.status(400).json({ sucesso: false, erro: "Data da entrega inválida (não pode ser futura)." });
    const r = b.responsavel || {};
    let assinatura = typeof b.assinatura === "string" ? b.assinatura : null;
    if (assinatura && (!/^data:image\/(png|jpeg);base64,/.test(assinatura) || assinatura.length > 600000)) {
      return res.status(400).json({ sucesso: false, erro: "Assinatura inválida. Limpe e assine de novo." });
    }
    if (!assinatura && b.sem_assinatura !== true) {
      return res.status(400).json({ sucesso: false, erro: "Peça para a pessoa assinar com o dedo antes de confirmar." });
    }
    const responsavel = r.id
      ? { id: Number(r.id), telefone: foneCel(r.telefone), endereco: texto(r.endereco, 200) }
      : { nome: texto(r.nome, 100), telefone: foneCel(r.telefone), endereco: texto(r.endereco, 200) };
    const entregas = (Array.isArray(b.entregas) ? b.entregas : []).map(Number).filter(Number.isFinite).slice(0, 300);
    const { data, error } = await supabase.rpc("fpss_blocos_confirmar_separacao", {
      p_entregas: entregas, p_responsavel: responsavel, p_distribuidor_id: Number(b.distribuidor_id) || null,
      p_assinatura: assinatura, p_lancador_id: req.lancador.id, p_lancador_nome: req.lancador.nome
    });
    if (error) return falha(res, error, "Erro ao confirmar a entrega.", 409);
    await gravarFuncao(supabase, data && data.responsavel_id, r.funcao);
    await gravarObservacao(supabase, data && data.responsavel_id, r.observacao);
    if (dEnt.iso && entregas.length) {
      const { error: eD } = await supabase.from("blocos_entregas").update({ entregue_em: dEnt.iso }).in("id", entregas);
      if (eD) console.error("[BLOCOS] não gravou a data da entrega:", eD.message);
    }
    res.json({ sucesso: true, ...data });
  });

  /* corrigir a data em que a entrega foi feita (entregas já lançadas) */
  app.post("/admin/blocos/entregas/:id/data", ...base, pode("blocos_corrigir"), async (req, res) => {
    const d = lerDataEntrega(req.body?.data_entrega);
    if (!d.ok || req.body?.data_entrega === undefined || req.body?.data_entrega === "") {
      return res.status(400).json({ sucesso: false, erro: "Informe uma data de entrega válida (não pode ser futura)." });
    }
    const id = Number(req.params.id);
    const { data: ent, error: e1 } = await supabase.from("blocos_entregas")
      .select("id, recibo_id, separada, status, entregue_em, created_at").eq("id", id).maybeSingle();
    if (e1 || !ent) return res.status(404).json({ sucesso: false, erro: "Entrega não encontrada." });
    if (ent.separada || ent.status === "cancelada") {
      return res.status(409).json({ sucesso: false, erro: "Só dá para corrigir a data de entregas já feitas (não separadas nem canceladas)." });
    }
    const novaData = d.iso || new Date().toISOString();
    let q = supabase.from("blocos_entregas").update({ entregue_em: novaData }).eq("separada", false).neq("status", "cancelada");
    q = (req.body?.todas_do_recibo === true && ent.recibo_id) ? q.eq("recibo_id", ent.recibo_id) : q.eq("id", id);
    const { data: alt, error } = await q.select("id");
    if (error) return falha(res, error, "Erro ao corrigir a data da entrega.", 409);
    await historico("data_entrega", `Data da entrega corrigida para ${String(req.body.data_entrega).split("-").reverse().join("/")} (${(alt || []).length} bloco(s))`,
      { entregas: (alt || []).map(x => x.id), de: ent.entregue_em || ent.created_at, para: novaData }, req.lancador);
    res.json({ sucesso: true, alteradas: (alt || []).length });
  });

  /* trocar o plano de uma entrega já lançada (ex.: lançaram como Pastorais, era Normal).
     Mantém assinatura, data, recibo e cartelas; muda plano, comissão e se cobra.
     Não permite se a entrega já tem acerto lançado (o valor devido mudaria) — desfaça o acerto antes. */
  app.post("/admin/blocos/entregas/:id/plano", ...base, pode("blocos_corrigir"), async (req, res) => {
    const id = Number(req.params.id);
    const { data: plano } = await supabase.from("blocos_planos").select("*").eq("id", Number(req.body?.plano_id)).eq("ativo", true).maybeSingle();
    if (!plano) return res.status(400).json({ sucesso: false, erro: "Escolha um plano válido." });
    const { data: ent, error: e1 } = await supabase.from("blocos_entregas")
      .select("id, recibo_id, status, plano_nome, comissao_pct, cobra, responsavel_id, blocos(sequencial)").eq("id", id).maybeSingle();
    if (e1 || !ent) return res.status(404).json({ sucesso: false, erro: "Entrega não encontrada." });
    let alvos = [ent];
    if (req.body?.todas_do_recibo === true && ent.recibo_id) {
      const { data } = await supabase.from("blocos_entregas")
        .select("id, recibo_id, status, plano_nome, comissao_pct, cobra, responsavel_id, blocos(sequencial)").eq("recibo_id", ent.recibo_id).neq("status", "cancelada");
      alvos = data || [ent];
    }
    alvos = alvos.filter(a => a.status !== "cancelada" && a.plano_nome !== plano.nome);
    if (!alvos.length) return res.status(409).json({ sucesso: false, erro: "Esse bloco já está nesse plano (ou foi cancelado)." });
    const ids = alvos.map(a => a.id);

    const { data: itens } = await supabase.from("blocos_acerto_itens")
      .select("entrega_id, blocos_acertos(desfeito)").in("entrega_id", ids);
    const comAcerto = (itens || []).filter(i => i.blocos_acertos && i.blocos_acertos.desfeito === false).map(i => i.entrega_id);
    if (comAcerto.length) {
      const seqs = alvos.filter(a => comAcerto.includes(a.id)).map(a => a.blocos?.sequencial).filter(Boolean).join(", ");
      return res.status(409).json({ sucesso: false, erro: `O bloco ${seqs} já tem acerto lançado. Desfaça o acerto (na ficha da pessoa) antes de trocar o plano.` });
    }
    if (plano.exige_cadastro) {
      const { data: rr } = await supabase.from("blocos_responsaveis").select("vendedor_id").eq("id", alvos[0].responsavel_id).maybeSingle();
      if (!rr || !rr.vendedor_id) return res.status(409).json({ sucesso: false, erro: `O plano "${plano.nome}" exige cadastro de vendedor. Cadastre a pessoa em Vendedores de cartela e ligue ao responsável antes.` });
    }
    const { error } = await supabase.from("blocos_entregas")
      .update({ plano_id: plano.id, plano_nome: plano.nome, comissao_pct: plano.comissao_pct, cobra: plano.cobra }).in("id", ids);
    if (error) return falha(res, error, "Erro ao trocar o plano.", 409);
    await historico("trocar_plano",
      `Trocou o plano de ${alvos.length} bloco(s) (${alvos.map(a => a.blocos?.sequencial).filter(Boolean).join(", ")}): de ${[...new Set(alvos.map(a => a.plano_nome))].join(" / ")} para ${plano.nome}`,
      { entregas: ids, entrega_id: ids[0], de: alvos.map(a => ({ id: a.id, plano: a.plano_nome, comissao_pct: a.comissao_pct, cobra: a.cobra })), para: { id: plano.id, plano: plano.nome, comissao_pct: plano.comissao_pct, cobra: plano.cobra } },
      req.lancador);
    res.json({ sucesso: true, alteradas: ids.length });
  });

  app.post("/admin/blocos/entregas/:id/cancelar", ...base, pode("blocos_corrigir"), async (req, res) => {
    const { data, error } = await supabase.rpc("fpss_blocos_cancelar_entrega", {
      p_entrega_id: Number(req.params.id), p_lancador_id: req.lancador.id, p_lancador_nome: req.lancador.nome
    });
    if (error) return falha(res, error, "Erro ao cancelar a entrega.", 409);
    res.json({ sucesso: true, ...data });
  });

  /* ------------------- PIX COM QR CODE NO ACERTO -------------------- */
  /* SQL: database/2026-11-10-acerto-pix.sql */
  async function liberarPixAcerto(lista) {
    for (const x of lista || []) {
      await supabase.from("blocos_acerto_pix").update({ usado_em: null }).eq("id", x.id);
    }
  }

  /* consulta o Sicredi e, se CONCLUIDA, grava como pago. Devolve a linha atualizada. */
  async function conferirPixAcerto(linha) {
    if (linha.status === "pago") return linha;
    try {
      const pg = await consultarPix(linha.txid);
      if (pg && pg.status === "CONCLUIDA") {
        const pix0 = Array.isArray(pg.pix) && pg.pix[0] ? pg.pix[0] : {};
        const valorPago = arred(pix0.valor ?? pg.valor?.original ?? linha.valor);
        const upd = { status: "pago", pago_em: pix0.horario || new Date().toISOString(), e2e_id: pix0.endToEndId || null, valor_pago: valorPago };
        const { data } = await supabase.from("blocos_acerto_pix").update(upd).eq("id", linha.id).select("*").maybeSingle();
        return data || { ...linha, ...upd };
      }
    } catch (e) {
      console.error("[BLOCOS] consultar Pix do acerto:", linha.txid, e.message);
    }
    return linha;
  }

  function pixAcertoPublico(l) {
    const expirado = l.status !== "pago" && Date.now() - new Date(l.created_at).getTime() > 31 * 60 * 1000;
    return {
      id: l.id, valor: Number(l.valor), status: expirado ? "expirado" : l.status, pago: l.status === "pago",
      pago_em: l.pago_em, valor_pago: l.valor_pago != null ? Number(l.valor_pago) : null,
      e2e_id: l.e2e_id, usado: !!l.usado_em, origem: l.origem || null, selecao: Array.isArray(l.selecao) ? l.selecao : null, pix_copia_cola: l.status === "pago" ? null : l.pix_copia_cola
    };
  }

  app.post("/admin/blocos/acerto-pix", ...base, pode("blocos_acertar"), async (req, res) => {
    try {
      if (!criarPix || !consultarPix) return res.status(503).json({ sucesso: false, erro: "Pix indisponível neste servidor." });
      const responsavelId = Number(req.body?.responsavel_id);
      const valor = arred(String(req.body?.valor ?? 0).replace(",", "."));
      if (!Number.isInteger(responsavelId)) return res.status(400).json({ sucesso: false, erro: "Escolha a pessoa do acerto." });
      if (!(valor >= 1 && valor <= 50000)) return res.status(400).json({ sucesso: false, erro: "Informe um valor de Pix entre R$ 1,00 e R$ 50.000,00." });
      const { data: resp } = await supabase.from("blocos_responsaveis").select("id,nome").eq("id", responsavelId).maybeSingle();
      if (!resp) return res.status(404).json({ sucesso: false, erro: "Pessoa não encontrada." });
      const cobranca = await criarPix(valor, null, null, { expiracao: 1800, descricao: "FPSS 2027 - Acerto de blocos" });
      if (!cobranca || !cobranca.txid || !cobranca.pixCopiaECola) {
        return res.status(502).json({ sucesso: false, erro: "Não foi possível gerar o Pix agora. Tente de novo." });
      }
      /* blocos/cartelas marcados na tela quando o QR foi gerado: voltam sozinhos ao reabrir o acerto */
      const selecao = (Array.isArray(req.body?.selecao) ? req.body.selecao : []).slice(0, 200).map(i => {
        const cartelas = {};
        Object.entries(i?.cartelas || {}).slice(0, 1000).forEach(([n, st]) => {
          const num = parseInt(n, 10);
          if (Number.isFinite(num) && ["vendida", "devolvida", "com_responsavel"].includes(st)) cartelas[num] = st;
        });
        const item = { entrega_id: Number(i?.entrega_id), cartelas };
        if (typeof i?.bonus_usado === "boolean") item.bonus_usado = i.bonus_usado;
        return item;
      }).filter(i => Number.isFinite(i.entrega_id) && Object.keys(i.cartelas).length);
      const registro = {
        responsavel_id: responsavelId, valor, txid: cobranca.txid, pix_copia_cola: cobranca.pixCopiaECola,
        criado_por_id: req.lancador.id, criado_por_nome: req.lancador.nome
      };
      let { data: linha, error } = await supabase.from("blocos_acerto_pix").insert({ ...registro, selecao: selecao.length ? selecao : null }).select("*").single();
      if (error && /selecao/i.test(error.message || "")) {
        /* coluna nova ainda não criada (SQL 2026-11-10): grava sem a seleção */
        ({ data: linha, error } = await supabase.from("blocos_acerto_pix").insert(registro).select("*").single());
      }
      if (error) {
        console.error("[BLOCOS] gravar Pix do acerto:", error.message);
        return res.status(500).json({ sucesso: false, erro: "Pix gerado, mas não foi possível registrar (rode o SQL 2026-11-10-acerto-pix)." });
      }
      res.json({ sucesso: true, pix: { ...pixAcertoPublico(linha), pix_copia_cola: linha.pix_copia_cola } });
    } catch (e) {
      console.error("[BLOCOS] criar Pix do acerto:", e);
      res.status(500).json({ sucesso: false, erro: "Erro ao gerar o Pix." });
    }
  });

  app.get("/admin/blocos/acerto-pix", ...base, pode("blocos_acertar"), async (req, res) => {
    const responsavelId = Number(req.query?.responsavel_id);
    if (!Number.isInteger(responsavelId)) return res.json({ sucesso: true, pix: [] });
    /* Pix desta pessoa ainda não lançados em acerto (últimas 24h): confere cada um no Sicredi,
       porque o cliente pode ter pagado depois que a tela foi fechada. */
    const desde = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    let { data, error } = await supabase.from("blocos_acerto_pix").select("*")
      .eq("responsavel_id", responsavelId).is("usado_em", null).or(`created_at.gte.${desde},origem.eq.paroquia`).order("id", { ascending: true });
    if (error) {
      /* coluna "origem" ainda não existe (SQL 2026-11-22): segue só com as últimas 24h */
      ({ data, error } = await supabase.from("blocos_acerto_pix").select("*")
        .eq("responsavel_id", responsavelId).is("usado_em", null).gte("created_at", desde).order("id", { ascending: true }));
    }
    if (error) return res.json({ sucesso: true, pix: [] });
    const lista = [];
    for (const l of data || []) {
      const atual = await conferirPixAcerto(l);
      const pub = pixAcertoPublico(atual);
      if (pub.pago || pub.status === "pendente") lista.push(pub);
    }
    res.json({ sucesso: true, pix: lista });
  });

  app.get("/admin/blocos/acerto-pix/:id", ...base, pode("blocos_acertar"), async (req, res) => {
    try {
      const { data: linha } = await supabase.from("blocos_acerto_pix").select("*").eq("id", Number(req.params.id)).maybeSingle();
      if (!linha) return res.status(404).json({ sucesso: false, erro: "Pix não encontrado." });
      const atual = await conferirPixAcerto(linha);
      res.json({ sucesso: true, pix: pixAcertoPublico(atual) });
    } catch (e) {
      console.error("[BLOCOS] status Pix do acerto:", e);
      res.status(500).json({ sucesso: false, erro: "Erro ao conferir o Pix." });
    }
  });

  /* o que a PARÓQUIA já recebeu desta pessoa e a equipe ainda não acertou
     (botão "📥 Usar o que a paróquia lançou" no Acertar). Só leitura. */
  /* ---------- CARTELA BÔNUS DO VENDEDOR (link grátis, uma vez só) ---------- */
  const LETRAS_BONUS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   /* sem 0/O, 1/I */
  const codigoBonus = () => Array.from(crypto.randomBytes(8)).map(b => LETRAS_BONUS[b % LETRAS_BONUS.length]).join("");
  app.post("/admin/blocos/responsaveis/:id/bonus", ...base, pode("blocos_acertar"), async (req, res) => {
    const id = Number(req.params.id);
    const { data: resp } = await supabase.from("blocos_responsaveis").select("id, nome").eq("id", id).maybeSingle();
    if (!resp) return res.status(404).json({ sucesso: false, erro: "Responsável não encontrado." });
    const observacao = String(req.body?.observacao || "").trim().slice(0, 200) || null;
    /* física: a cartela (canhoto) que ficou com o vendedor; tem de estar num bloco desta pessoa e ainda livre no site */
    const extra = {};
    if (req.body?.tipo === "fisica" && !/\d/.test(String(req.body?.numero || ""))) extra.tipo = "fisica";   /* o vendedor digita o número no link */
    else if (req.body?.tipo === "fisica") {
      const n = parseInt(String(req.body?.numero || "").split("-")[0].replace(/\D/g, ""), 10);
      if (!Number.isInteger(n) || n <= 0) return res.status(400).json({ sucesso: false, erro: "Digite o número da cartela física (ex.: 24194-68)." });
      const { data: bc } = await supabase.from("blocos_cartelas").select("numero, entrega_id").eq("numero", n).maybeSingle();
      const { data: ent } = bc && bc.entrega_id ? await supabase.from("blocos_entregas").select("responsavel_id").eq("id", bc.entrega_id).maybeSingle() : { data: null };
      if (!ent || Number(ent.responsavel_id) !== id) return res.status(400).json({ sucesso: false, erro: `A cartela ${n} não está em nenhum bloco entregue para ${resp.nome}. Confira o número.` });
      const { data: cs } = await supabase.from("cartelas").select("id, numero_chance1, status, lote").eq("tipo", "fisica").like("numero_chance1", String(n).padStart(5, "0") + "-%").limit(5);
      const c = (cs || []).find(x => x.status === "disponivel") || (cs || [])[0];
      if (!c) return res.status(404).json({ sucesso: false, erro: `A cartela ${n} não foi encontrada no site.` });
      if (c.status !== "disponivel") return res.status(409).json({ sucesso: false, erro: `A cartela ${c.numero_chance1} já foi paga ou está reservada no site.` });
      const { data: ja } = await supabase.from("cartela_bonus_links").select("id").eq("cartela_numero", c.numero_chance1).eq("cancelado", false).limit(1);
      if (ja && ja.length) return res.status(409).json({ sucesso: false, erro: `Já existe um link de bônus para a cartela ${c.numero_chance1}.` });
      extra.tipo = "fisica"; extra.cartela_numero = c.numero_chance1;
    }
    for (let t = 0; t < 5; t++) {
      const codigo = codigoBonus();
      const { data, error } = await supabase.from("cartela_bonus_links").insert([{ codigo, responsavel_id: id, responsavel_nome: resp.nome,
        observacao, criado_por: req.lancador?.nome || null, ...extra }]).select("id, codigo").single();
      if (!error) {
        try { await historico("bonus_gerar", `Link de cartela bônus${extra.tipo ? " física " + (extra.cartela_numero || "(o vendedor digita)") : " digital"} para ${resp.nome}`, { link_id: data.id, ...extra }, req.lancador); } catch (e) { /* ignora */ }
        return res.json({ sucesso: true, id: data.id, codigo: data.codigo, caminho: "/bonus?c=" + data.codigo });
      }
      if (error.code !== "23505") return res.status(500).json({ sucesso: false, erro: extra.tipo ? "Não foi possível gerar (rode o SQL 2026-12-28b-cartela-bonus-fisica.sql)." : "Não foi possível gerar (rode o SQL 2026-12-28-cartela-bonus.sql)." });
    }
    return res.status(500).json({ sucesso: false, erro: "Tente de novo." });
  });
  /* 🎁 CORTESIA: cartela de presente para qualquer pessoa (sem vendedor). Digital = cartela nova; física = número escolhido aqui. */
  app.get("/admin/blocos/bonus/cortesias", ...base, pode("blocos_acertar"), async (req, res) => {
    const { data, error } = await supabase.from("cartela_bonus_links").select("*").is("responsavel_id", null).order("id", { ascending: false }).limit(300);
    if (error) return res.json({ sucesso: true, cortesias: null });
    const cids = (data || []).map(x => x.cartela_id).filter(Boolean);
    const { data: cs } = cids.length ? await supabase.from("cartelas").select("id, numero_chance1, nome_comprador").in("id", cids) : { data: [] };
    const cPor = new Map((cs || []).map(c => [c.id, c]));
    return res.json({ sucesso: true, cortesias: (data || []).map(x => ({ ...x, cartela: cPor.get(x.cartela_id) || null })) });
  });
  app.post("/admin/blocos/bonus/cortesia", ...base, pode("blocos_acertar"), async (req, res) => {
    const para = String(req.body?.para || "").trim().slice(0, 120);
    if (para.length < 2) return res.status(400).json({ sucesso: false, erro: "Escreva para quem é a cartela (nome)." });
    const observacao = String(req.body?.observacao || "").trim().slice(0, 200) || null;
    const extra = {}; let aviso = null;
    if (req.body?.tipo === "fisica") {
      const n = parseInt(String(req.body?.numero || "").split("-")[0].replace(/\D/g, ""), 10);
      if (!Number.isInteger(n) || n <= 0) return res.status(400).json({ sucesso: false, erro: "Digite o número da cartela física que vai dar (ex.: 24194-68)." });
      const { data: cs } = await supabase.from("cartelas").select("id, numero_chance1, status").eq("tipo", "fisica").like("numero_chance1", String(n).padStart(5, "0") + "-%").limit(5);
      const c = (cs || []).find(x => x.status === "disponivel") || (cs || [])[0];
      if (!c) return res.status(404).json({ sucesso: false, erro: `A cartela ${n} não foi encontrada no site.` });
      if (c.status !== "disponivel") return res.status(409).json({ sucesso: false, erro: `A cartela ${c.numero_chance1} já foi paga ou está reservada no site.` });
      const { data: ja } = await supabase.from("cartela_bonus_links").select("id").eq("cartela_numero", c.numero_chance1).eq("cancelado", false).limit(1);
      if (ja && ja.length) return res.status(409).json({ sucesso: false, erro: `Já existe um link de bônus para a cartela ${c.numero_chance1}.` });
      /* se a cartela está no bloco de alguém, avisa: no acerto dessa pessoa ela deve ser marcada como "voltou" */
      const { data: bc } = await supabase.from("blocos_cartelas").select("status, entrega_id").eq("numero", n).maybeSingle();
      if (bc && bc.entrega_id && bc.status === "com_responsavel") {
        const { data: ent } = await supabase.from("blocos_entregas").select("responsavel_id, blocos_responsaveis(nome)").eq("id", bc.entrega_id).maybeSingle();
        aviso = `A cartela ${c.numero_chance1} está no bloco de ${ent?.blocos_responsaveis?.nome || "outra pessoa"}: no acerto dela, marque essa cartela como "voltou" (não cobra).`;
      }
      extra.tipo = "fisica"; extra.cartela_numero = c.numero_chance1;
    }
    for (let t = 0; t < 5; t++) {
      const codigo = codigoBonus();
      const { data, error } = await supabase.from("cartela_bonus_links").insert([{ codigo, responsavel_id: null, responsavel_nome: para,
        observacao: ["🎁 Cortesia", observacao].filter(Boolean).join(" · "), criado_por: req.lancador?.nome || null, ...extra }]).select("id, codigo").single();
      if (!error) {
        try { await historico("bonus_cortesia", `Cartela cortesia${extra.tipo ? " física " + extra.cartela_numero : " digital"} para ${para}`, { link_id: data.id, ...extra }, req.lancador); } catch (e) { /* ignora */ }
        return res.json({ sucesso: true, id: data.id, codigo: data.codigo, caminho: "/bonus?c=" + data.codigo, aviso });
      }
      if (error.code !== "23505") return res.status(500).json({ sucesso: false, erro: "Não foi possível gerar (confira se os SQL da cartela bônus foram rodados)." });
    }
    return res.status(500).json({ sucesso: false, erro: "Tente de novo." });
  });
  app.post("/admin/blocos/bonus/:id/cancelar", ...base, pode("blocos_acertar"), async (req, res) => {
    const id = Number(req.params.id);
    const { data, error } = await supabase.from("cartela_bonus_links")
      .update({ cancelado: true, cancelado_por: req.lancador?.nome || null, cancelado_em: new Date().toISOString() })
      .eq("id", id).is("usado_em", null).eq("cancelado", false).select("id");
    if (error) return res.status(500).json({ sucesso: false, erro: "Não foi possível cancelar." });
    if (!data || !data.length) return res.status(409).json({ sucesso: false, erro: "Este link já foi usado ou já estava cancelado." });
    return res.json({ sucesso: true });
  });

  app.get("/admin/blocos/responsaveis/:id/paroquia", ...base, pode("blocos_acertar"), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ sucesso: false, erro: "Pessoa inválida." });
    const { data: recs, error } = await supabase.from("paroquia_recebimentos")
      .select("id, created_at, lancador_nome, dinheiro, pix, cartao, a_receber, repasse_id, observacao, paroquia_recebimento_blocos(entrega_id, numero_inicial, numero_final, quantidade, vendidas, devolvidas, pagas_site, bonus_usado, ativo)")
      .eq("responsavel_id", id).eq("cancelado", false).order("id", { ascending: true }).limit(50);
    if (error) return res.json({ sucesso: true, recebimentos: [] });   /* tabelas da paróquia ainda não criadas */
    const ids = [...new Set((recs || []).flatMap(r => (r.paroquia_recebimento_blocos || []).filter(b => b.ativo).map(b => b.entrega_id)))];
    const pend = new Set();
    if (ids.length) {
      const { data: cs } = await supabase.from("blocos_cartelas").select("entrega_id").in("entrega_id", ids).eq("status", "com_responsavel").limit(20000);
      (cs || []).forEach(c => pend.add(c.entrega_id));
    }
    const lista = (recs || []).map(r => {
      const todos = (r.paroquia_recebimento_blocos || []).filter(b => b.ativo);
      const blocos = todos.filter(b => pend.has(b.entrega_id));
      return { id: r.id, em: r.created_at, por: r.lancador_nome, dinheiro: Number(r.dinheiro || 0), cartao: Number(r.cartao || 0), pix: Number(r.pix || 0),
        repassado: !!r.repasse_id, observacao: r.observacao || null, todos_pendentes: blocos.length === todos.length,
        blocos: blocos.map(b => ({ entrega_id: b.entrega_id, numero_inicial: b.numero_inicial, numero_final: b.numero_final, quantidade: b.quantidade,
          vendidas: b.vendidas, devolvidas: b.devolvidas, pagas_site: b.pagas_site, bonus_usado: b.bonus_usado })) };
    }).filter(r => r.blocos.length);
    res.json({ sucesso: true, recebimentos: lista });
  });

  /* ----------------------------- ACERTO ---------------------------- */
  app.post("/admin/blocos/acertar", ...base, pode("blocos_acertar"), async (req, res) => {
    const b = req.body || {};
    /* código único do acerto (modo offline): se a resposta se perdeu e o aparelho
       mandar de novo, devolve o acerto já gravado em vez de gravar outro */
    const opId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(b.op_id || "")) ? String(b.op_id) : null;
    if (opId) {
      const { data: ja, error: ej } = await supabase.from("blocos_acertos")
        .select("id, vendidas, devolvidas, valor_bruto, valor_comissao, valor_devido, valor_pago").eq("sync_op_id", opId).maybeSingle();
      if (!ej && ja) {
        return res.json({ sucesso: true, acerto_id: ja.id, vendidas: ja.vendidas, devolvidas: ja.devolvidas,
          valor_bruto: Number(ja.valor_bruto), valor_comissao: Number(ja.valor_comissao), valor_devido: Number(ja.valor_devido),
          valor_pago: Number(ja.valor_pago), ja_existia: true, aviso: null });
      }
    }
    const itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 200).map(i => {
      const cartelas = {};
      Object.entries(i.cartelas || {}).slice(0, 1000).forEach(([n, s]) => {
        const num = parseInt(n, 10);
        if (Number.isFinite(num) && ["vendida", "devolvida", "com_responsavel"].includes(s)) cartelas[num] = s;
      });
      const item = { entrega_id: Number(i.entrega_id), cartelas };
      if (typeof i.bonus_usado === "boolean") item.bonus_usado = i.bonus_usado;
      return item;
    });
    /* pagamentos do acerto: [{forma, valor, detalhe?}] — o valor pago é a soma */
    const formasPag = ["dinheiro", "pix", "cartao_debito", "cartao_credito", "pix_site"];
    let pagamentos = null;
    if (Array.isArray(b.pagamentos)) {
      pagamentos = [];
      for (const p of b.pagamentos.slice(0, 10)) {
        const valor = arred(String(p?.valor ?? 0).replace(",", "."));
        if (!(valor > 0)) continue;
        if (!formasPag.includes(p?.forma)) return res.status(400).json({ sucesso: false, erro: "Forma de pagamento inválida." });
        const det = Array.isArray(p?.detalhe) ? p.detalhe.slice(0, 500).map(n => Number(n)).filter(Number.isFinite) : null;
        const pixId = p?.forma === "pix" && p?.pix_id ? Number(p.pix_id) : null;
        if (p?.pix_id && !Number.isInteger(pixId)) return res.status(400).json({ sucesso: false, erro: "Pix comprovado inválido." });
        pagamentos.push({ forma: p.forma, valor, detalhe: det && det.length ? { cartelas: det } : null, pix_id: pixId });
      }
    }
    /* Pix gerado pelo QR Code do acerto: só vale se o Sicredi confirmou, é desta pessoa e ainda não foi usado.
       O valor que conta é o da cobrança paga (nunca o que veio do navegador). */
    const pixUsados = [];
    if (pagamentos) {
      for (const p of pagamentos.filter(x => x.pix_id)) {
        if (pixUsados.some(u => u.id === p.pix_id)) { await liberarPixAcerto(pixUsados); return res.status(400).json({ sucesso: false, erro: "O mesmo Pix foi informado duas vezes." }); }
        const { data: linha } = await supabase.from("blocos_acerto_pix").select("*").eq("id", p.pix_id).maybeSingle();
        if (!linha || Number(linha.responsavel_id) !== Number(b.responsavel_id)) { await liberarPixAcerto(pixUsados); return res.status(400).json({ sucesso: false, erro: "Pix do acerto não encontrado para esta pessoa." }); }
        const conf = await conferirPixAcerto(linha);
        if (conf.status !== "pago") { await liberarPixAcerto(pixUsados); return res.status(400).json({ sucesso: false, erro: `O Pix de ${arred(linha.valor).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} ainda não foi confirmado pelo banco.` }); }
        const { data: reservado } = await supabase.from("blocos_acerto_pix")
          .update({ usado_em: new Date().toISOString() }).eq("id", linha.id).is("usado_em", null).select("id").maybeSingle();
        if (!reservado) { await liberarPixAcerto(pixUsados); return res.status(409).json({ sucesso: false, erro: "Este Pix já foi usado em outro acerto." }); }
        pixUsados.push(conf);
        p.valor = arred(conf.valor_pago ?? conf.valor);
        p.detalhe = { pix_txid: conf.txid, pix_e2e: conf.e2e_id || null, pix_pago_em: conf.pago_em || null, pix_id: conf.id };
      }
    }
    const valorPago = pagamentos
      ? arred(pagamentos.reduce((s, p) => s + p.valor, 0))
      : arred(String(b.valor_pago ?? 0).replace(",", "."));
    const argsAcerto = {
      p_responsavel_id: Number(b.responsavel_id),
      p_itens: itens,
      p_valor_pago: valorPago,
      p_observacao: texto(b.observacao, 300),
      p_lancador_id: req.lancador.id,
      p_lancador_nome: req.lancador.nome
    };
    /* com código único: acerto + formas de pagamento juntos (SQL 2026-12-01). Sem o SQL, segue como antes. */
    let comOp = false;
    let { data, error } = opId
      ? await supabase.rpc("fpss_blocos_acertar_op", { ...argsAcerto, p_op_id: opId, p_pagamentos: pagamentos || [] })
      : { data: null, error: { code: "SEM_OP" } };
    if (opId && !error) comOp = true;
    else if (!opId || error.code === "PGRST202" || /fpss_blocos_acertar_op/.test(String(error.message || ""))) {
      ({ data, error } = await supabase.rpc("fpss_blocos_acertar", argsAcerto));
    }
    if (error) { await liberarPixAcerto(pixUsados); return falha(res, error, "Erro ao registrar o acerto.", 409); }
    if (comOp && data.ja_existia) { await liberarPixAcerto(pixUsados); return res.json({ sucesso: true, ...data, aviso: null }); }
    if (pixUsados.length) {
      await supabase.from("blocos_acerto_pix").update({ acerto_id: data.acerto_id }).in("id", pixUsados.map(x => x.id));
    }
    let aviso = null;
    if (pagamentos && pagamentos.length && !comOp) {
      const { error: ep } = await supabase.from("blocos_acerto_pagamentos")
        .insert(pagamentos.map(p => ({ acerto_id: data.acerto_id, forma: p.forma, valor: p.valor, detalhe: p.detalhe })));
      if (ep) {
        console.error("[BLOCOS] pagamentos do acerto:", ep.message);
        aviso = "Acerto registrado, mas não foi possível gravar as formas de pagamento (rode o SQL 2026-10-11c).";
      }
    }
    res.json({ sucesso: true, ...data, aviso });
  });

  /* cartelas dos blocos que já constam PAGAS no site (cruzamento com o Pix) */
  app.post("/admin/blocos/cartelas-pagas", ...base, pode("blocos_acertar"), async (req, res) => {
    const numeros = [...new Set((Array.isArray(req.body?.numeros) ? req.body.numeros : [])
      .slice(0, 3000).map(n => parseInt(n, 10)).filter(Number.isFinite))];
    if (!numeros.length) return res.json({ sucesso: true, pagas: [] });
    const { data, error } = await supabase.rpc("fpss_blocos_cartelas_pagas", { p_numeros: numeros });
    if (error) {
      console.error("[BLOCOS] cartelas pagas:", error.message);
      return res.json({ sucesso: true, pagas: [], aviso: "Cruzamento indisponível (rode o SQL 2026-10-11c)." });
    }
    res.json({ sucesso: true, pagas: data || [] });
  });

  app.post("/admin/blocos/acertos/:id/desfazer", ...base, pode("blocos_corrigir"), async (req, res) => {
    const { data, error } = await supabase.rpc("fpss_blocos_desfazer_acerto", {
      p_acerto_id: Number(req.params.id), p_lancador_id: req.lancador.id, p_lancador_nome: req.lancador.nome
    });
    if (error) return falha(res, error, "Erro ao desfazer o acerto.", 409);
    res.json({ sucesso: true, ...data });
  });

  /* ----------------- DISTRIBUIDORES (equipe que entrega) ----------------- */
  app.get("/admin/blocos/distribuidores", ...base, async (req, res) => {
    let q = supabase.from("blocos_distribuidores").select("*").order("nome");
    if (req.query.ativos === "1") q = q.eq("ativo", true);
    const { data, error } = await q;
    if (error) return falha(res, error, "Erro ao carregar distribuidores.");
    res.json({ sucesso: true, distribuidores: data || [] });
  });

  function lerDistribuidor(b) {
    const nome = texto(b.nome, 80).replace(/\s+/g, " ");
    if (!nome) return { erro: "Informe o nome do distribuidor." };
    return { dados: { nome, telefone: foneCel(b.telefone) || null, ativo: b.ativo !== false } };
  }

  app.post("/admin/blocos/distribuidores", ...base, pode("blocos_cadastro"), async (req, res) => {
    const l = lerDistribuidor(req.body || {});
    if (l.erro) return res.status(400).json({ sucesso: false, erro: l.erro });
    const { error } = await supabase.from("blocos_distribuidores").insert(l.dados);
    if (error) return falha(res, error, error.code === "23505" ? "Já existe um distribuidor com esse nome." : "Erro ao cadastrar o distribuidor.");
    await historico("distribuidor", `Cadastrou o distribuidor ${l.dados.nome}`, l.dados, req.lancador);
    res.json({ sucesso: true });
  });

  app.put("/admin/blocos/distribuidores/:id", ...base, pode("blocos_cadastro"), async (req, res) => {
    const l = lerDistribuidor(req.body || {});
    if (l.erro) return res.status(400).json({ sucesso: false, erro: l.erro });
    const { error } = await supabase.from("blocos_distribuidores").update(l.dados).eq("id", Number(req.params.id));
    if (error) return falha(res, error, error.code === "23505" ? "Já existe um distribuidor com esse nome." : "Erro ao salvar o distribuidor.");
    await historico("distribuidor", `Alterou o distribuidor ${l.dados.nome}${l.dados.ativo ? "" : " (inativo)"}`, l.dados, req.lancador);
    res.json({ sucesso: true });
  });

  /* -------------------------- COMUNIDADES -------------------------- */
  app.get("/admin/blocos/comunidades", ...base, async (req, res) => {
    let q = supabase.from("blocos_resumo_comunidade").select("*").order("ordem");
    const busca = texto(req.query.busca, 60).replace(/[%,()*]/g, "");
    if (busca) q = q.or(`nome.ilike.%${busca}%,local.ilike.%${busca}%,nomes_responsaveis.ilike.%${busca}%`);
    if (["visita", "caixa", "fechada"].includes(req.query.forma)) q = q.eq("forma", req.query.forma);
    if (req.query.ativas === "1") q = q.eq("ativa", true);
    const { data, error } = await q.limit(500);
    if (error) return falha(res, error, "Erro ao carregar comunidades.");
    res.json({ sucesso: true, comunidades: data || [] });
  });

  app.get("/admin/blocos/comunidades/:id", ...base, pode("blocos_comunidades"), async (req, res) => {
    const id = Number(req.params.id);
    const [{ data: c }, { data: resp }] = await Promise.all([
      supabase.from("blocos_resumo_comunidade").select("*").eq("id", id).maybeSingle(),
      supabase.from("blocos_resumo_responsavel").select("*").eq("comunidade_id", id).order("nome")
    ]);
    if (!c) return res.status(404).json({ sucesso: false, erro: "Comunidade não encontrada." });
    res.json({ sucesso: true, comunidade: c, responsaveis: resp || [] });
  });

  function lerComunidade(b) {
    const num1 = v => Math.max(0, Math.round(Number(String(v ?? 0).replace(",", ".")) * 10) / 10 || 0);
    const dados = {
      nome: texto(b.nome, 100),
      local: texto(b.local, 100) || null,
      tipo: texto(b.tipo, 30).toLowerCase() || null,
      forma: ["visita", "caixa", "fechada"].includes(b.forma) ? b.forma : "visita",
      ativa: b.ativa !== false,
      planejado: num1(b.planejado),
      observacao: texto(b.observacao, 300) || null
    };
    if (!dados.nome) return { erro: "Informe o nome da comunidade." };
    return { dados };
  }

  app.put("/admin/blocos/comunidades/:id", ...base, pode("blocos_cadastro"), async (req, res) => {
    const l = lerComunidade(req.body || {});
    if (l.erro) return res.status(400).json({ sucesso: false, erro: l.erro });
    const id = Number(req.params.id);
    const { data: antes } = await supabase.from("blocos_comunidades").select("*").eq("id", id).maybeSingle();
    if (!antes) return res.status(404).json({ sucesso: false, erro: "Comunidade não encontrada." });
    const { error } = await supabase.from("blocos_comunidades").update(l.dados).eq("id", id);
    if (error) return falha(res, error, "Erro ao salvar a comunidade.");
    await historico("editar_comunidade", `Editou a comunidade ${antes.nome}${antes.local ? " - " + antes.local : ""} (planejado ${String(l.dados.planejado).replace(".", ",")} blocos, ${l.dados.forma}${l.dados.ativa ? "" : ", inativa"})`,
      { id, antes, depois: l.dados }, req.lancador);
    res.json({ sucesso: true });
  });

  app.post("/admin/blocos/comunidades", ...base, pode("blocos_cadastro"), async (req, res) => {
    const l = lerComunidade(req.body || {});
    if (l.erro) return res.status(400).json({ sucesso: false, erro: l.erro });
    const { data: ult } = await supabase.from("blocos_comunidades").select("ordem").order("ordem", { ascending: false }).limit(1);
    l.dados.ordem = (ult?.[0]?.ordem || 0) + 1;
    const { error } = await supabase.from("blocos_comunidades").insert(l.dados);
    if (error) return falha(res, error, "Erro ao cadastrar a comunidade.");
    await historico("nova_comunidade", `Cadastrou a comunidade ${l.dados.nome}${l.dados.local ? " - " + l.dados.local : ""}`, l.dados, req.lancador);
    res.json({ sucesso: true });
  });

  /* ----------------------------- PAINEL ---------------------------- */
  app.get("/admin/blocos/painel", ...base, pode("blocos_painel"), async (req, res) => {
    const { data, error } = await supabase.rpc("fpss_blocos_painel");
    if (error) return falha(res, error, "Erro ao carregar o painel.");
    res.json({ sucesso: true, ...data });
  });

  /* ---------------- LOCALIZAR BLOCO (investigação) ----------------
     Pelo número de qualquer cartela do bloco (ex.: 24194-68) ou pelo sequencial do bloco:
     devolve o bloco, TODAS as entregas já lançadas nele (inclusive canceladas), quem lançou,
     quando, quem entregou, quem recebeu (nome, telefone, endereço, comunidade), assinatura,
     acertos e o histórico (cancelamentos etc.). */
  app.get("/admin/blocos/localizar", ...base, pode("blocos_localizar"), async (req, res) => {
    const termo = texto(req.query.q, 40).replace(/bloco/i, "").trim();
    if (!termo) return res.status(400).json({ sucesso: false, erro: "Digite o número da cartela (ex.: 24194-68) ou o sequencial do bloco." });
    let bloco = null, cartelaBuscada = null;
    const bruto = termo.replace(/\s/g, "");
    const pareceCartela = /^\d{1,5}-\d{1,2}$/.test(bruto) || /^\d{6,7}$/.test(bruto);
    if (pareceCartela) {
      const n = idCartela(bruto);
      if (Number.isFinite(n)) {
        const { data: c } = await supabase.from("blocos_cartelas").select("numero, status, entrega_id, atualizado_em, bloco_id").eq("numero", n).maybeSingle();
        if (c) {
          cartelaBuscada = c;
          const { data } = await supabase.from("blocos").select("*").eq("id", c.bloco_id).maybeSingle();
          bloco = data;
        }
      }
    } else if (/^\d+$/.test(bruto)) {
      /* número curto: pode ser o sequencial do bloco ou o início do número da cartela */
      const { data } = await supabase.from("blocos").select("*").eq("sequencial", parseInt(bruto, 10)).maybeSingle();
      bloco = data;
      if (!bloco) {
        const { data: c } = await supabase.from("blocos_cartelas").select("numero, status, entrega_id, atualizado_em, bloco_id").eq("numero", parseInt(bruto, 10)).maybeSingle();
        if (c) { cartelaBuscada = c; const { data: b } = await supabase.from("blocos").select("*").eq("id", c.bloco_id).maybeSingle(); bloco = b; }
      }
    }
    if (!bloco) return res.status(404).json({ sucesso: false, erro: "Bloco não encontrado. Confira o número da cartela (ex.: 24194-68) ou o sequencial do bloco." });

    const [{ data: cartelas }, { data: entregas }] = await Promise.all([
      supabase.from("blocos_cartelas").select("numero, status, entrega_id").eq("bloco_id", bloco.id).order("numero"),
      supabase.from("blocos_entregas")
        .select("id, status, separada, plano_nome, quantidade_entregue, tem_bonus, preco, comissao_pct, created_at, entregue_em, lancador_nome, distribuidor_nome, recibo_id, responsavel_id, blocos_responsaveis(id, nome, comunidade, telefone, endereco, provisorio, created_at, criado_por_nome)")
        .eq("bloco_id", bloco.id).order("id")
    ]);
    const ents = entregas || [];
    const entIds = ents.map(e => e.id);
    const reciboIds = [...new Set(ents.map(e => e.recibo_id).filter(Boolean))];

    let recibos = [], itens = [], hist = [];
    if (reciboIds.length) {
      const { data } = await supabase.from("blocos_recibos").select("id, created_at, lancador_nome, distribuidor_nome, assinatura").in("id", reciboIds);
      recibos = data || [];
    }
    if (entIds.length) {
      const { data } = await supabase.from("blocos_acerto_itens")
        .select("entrega_id, vendidas, devolvidas, blocos_acertos(id, created_at, lancador_nome, valor_pago, valor_devido, desfeito, desfeito_por_nome)")
        .in("entrega_id", entIds);
      itens = data || [];
      const [h1, h2] = await Promise.all([
        supabase.from("blocos_historico").select("id, acao, descricao, lancador_nome, created_at").in("dados->>entrega_id", entIds.map(String)).order("created_at"),
        reciboIds.length ? supabase.from("blocos_historico").select("id, acao, descricao, lancador_nome, created_at").in("dados->>recibo_id", reciboIds.map(String)).order("created_at") : Promise.resolve({ data: [] })
      ]);
      const vistos = new Set();
      hist = [...(h1.data || []), ...(h2.data || [])].filter(x => !vistos.has(x.id) && vistos.add(x.id)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    }
    const reciboPor = Object.fromEntries(recibos.map(r => [r.id, r]));
    const cont = {};
    (cartelas || []).forEach(c => { cont[c.status] = (cont[c.status] || 0) + 1; });
    const entregaAtual = cartelaBuscada && cartelaBuscada.entrega_id ? cartelaBuscada.entrega_id : null;

    res.json({
      sucesso: true,
      bloco,
      cartela_buscada: cartelaBuscada ? { numero: cartelaBuscada.numero, status: cartelaBuscada.status, entrega_id: entregaAtual, atualizado_em: cartelaBuscada.atualizado_em } : null,
      contagem: cont,
      entregas: ents.map(e => {
        const r = reciboPor[e.recibo_id] || null;
        return {
          id: e.id, status: e.status, separada: e.separada === true, atual: e.id === entregaAtual,
          plano_nome: e.plano_nome, quantidade: e.quantidade_entregue, preco: e.preco, comissao_pct: e.comissao_pct,
          lancado_em: e.created_at, entregue_em: e.entregue_em, lancador_nome: e.lancador_nome, distribuidor_nome: e.distribuidor_nome,
          responsavel: e.blocos_responsaveis || null,
          recibo: r ? { id: r.id, em: r.created_at, lancador_nome: r.lancador_nome, distribuidor_nome: r.distribuidor_nome, assinatura: r.assinatura || null } : null,
          acertos: itens.filter(i => i.entrega_id === e.id && i.blocos_acertos).map(i => ({ ...i.blocos_acertos, vendidas: i.vendidas, devolvidas: i.devolvidas }))
        };
      }),
      historico: hist
    });
  });

  app.get("/admin/blocos/historico", ...base, pode("blocos_catalogo"), async (req, res) => {
    const limite = Math.min(500, parseInt(req.query.limite, 10) || 100);
    let q = supabase.from("blocos_historico").select("id, acao, descricao, lancador_nome, created_at")
      .order("created_at", { ascending: false }).limit(limite);
    if (req.query.lancador) q = q.eq("lancador_nome", texto(req.query.lancador, 100));
    const { data, error } = await q;
    if (error) return falha(res, error, "Erro ao carregar o histórico.");
    res.json({ sucesso: true, historico: data || [] });
  });

  /* ------------- CONFERÊNCIA (dia do sorteio): situação ------------- */
  app.get("/admin/blocos/cartela/:numero", ...base, async (req, res) => {
    const n = idCartela(req.params.numero);
    if (!Number.isFinite(n)) return res.status(400).json({ sucesso: false, erro: "Número inválido." });
    const { data: c } = await supabase.from("blocos_cartelas")
      .select("numero, status, entrega_id, atualizado_em, blocos(sequencial, numero_inicial, numero_final)")
      .eq("numero", n).maybeSingle();
    if (!c) return res.json({ sucesso: true, encontrada: false });
    let entrega = null;
    if (c.entrega_id) {
      const { data } = await supabase.from("blocos_entregas")
        .select("plano_nome, created_at, entregue_em, lancador_nome, distribuidor_nome, separada, blocos_responsaveis(id, nome, comunidade, telefone)")
        .eq("id", c.entrega_id).maybeSingle();
      entrega = data;
    }
    res.json({
      sucesso: true, encontrada: true,
      numero: c.numero, status: c.status, atualizado_em: c.atualizado_em,
      bloco: c.blocos,
      responsavel: entrega?.blocos_responsaveis || null,
      plano: entrega?.plano_nome || null,
      entregue_em: entrega?.entregue_em || entrega?.created_at || null,
      lancador: entrega?.lancador_nome || null,
      distribuidor: entrega?.distribuidor_nome || null,
      separada: entrega?.separada === true
    });
  });
}

module.exports = { registrarRotasBlocos, executarEntrega, traduzirErro };
