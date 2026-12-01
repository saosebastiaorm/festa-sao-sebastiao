/* Testes do modo offline dos BLOCOS (sem internet e sem banco real).
   Rode: node tests-offline/test-blocos-sync.js */
const { criarSyncBlocos } = require('../src/blocos/sync-blocos.js');
let ok = 0, fal = 0;
const t = (n, c) => { if (c) { ok++; console.log('ok  ', n); } else { fal++; console.log('FALHA', n); } };

/* ---------------- banco em memória ---------------- */
const T = {
  blocos: [{ id: 1, sequencial: 1, numero_inicial: 100, numero_final: 104, quantidade: 5 }, { id: 2, sequencial: 2, numero_inicial: 105, numero_final: 109, quantidade: 5 }],
  blocos_responsaveis: [{ id: 10, nome: 'Ana' }, { id: 11, nome: 'Beto' }],
  blocos_entregas: [
    { id: 100, bloco_id: 1, responsavel_id: 10, status: 'ativa', separada: false, atualizado_em: '2026-12-01T10:00:00.000Z' },
    { id: 101, bloco_id: 2, responsavel_id: 10, status: 'cancelada', separada: false, atualizado_em: '2026-12-01T10:00:00.000Z' }
  ],
  blocos_cartelas: [],
  blocos_acertos: [], blocos_acerto_pagamentos: [], blocos_acerto_itens: [], blocos_historico: [{ id: 5 }],
  blocos_resumo_responsavel: [{ id: 10, nome: 'Ana' }, { id: 11, nome: 'Beto' }],
  cartelas: [{ numero_chance1: '00102-11', numero_chance2: '50102-33', tipo: 'fisica', nome_comprador: 'Cliente', data_pagamento: '2026-12-01T12:00:00Z', status: 'pago' }],
  blocos_planos: [{ id: 1, nome: 'Comunidade', exige_cadastro: false }, { id: 2, nome: 'Vendedor', exige_cadastro: true }],
  blocos_recibos: []
};
for (let n = 100; n <= 104; n++) T.blocos_cartelas.push({ numero: n, bloco_id: 1, status: 'com_responsavel', entrega_id: 100, atualizado_em: '2026-12-01T10:00:00.000Z' });
for (let n = 105; n <= 109; n++) T.blocos_cartelas.push({ numero: n, bloco_id: 2, status: 'com_responsavel', entrega_id: 101, atualizado_em: '2026-12-01T10:00:00.000Z' });

let falharRpcUmaVez = null;
function rpcAcertarOp(a) {
  const ja = T.blocos_acertos.find(x => x.sync_op_id === a.p_op_id);
  if (ja) return { data: { acerto_id: ja.id, vendidas: ja.vendidas, devolvidas: ja.devolvidas, valor_devido: ja.valor_devido, valor_pago: ja.valor_pago, ja_existia: true } };
  if (falharRpcUmaVez) { const e = falharRpcUmaVez; falharRpcUmaVez = null; e.antes && e.antes(); return { error: { message: e.msg } }; }
  if (!T.blocos_responsaveis.some(r => r.id === a.p_responsavel_id)) return { error: { message: 'RESPONSAVEL_INVALIDO' } };
  let v = 0, d = 0; const mud = [];
  for (const it of a.p_itens) {
    for (const [n, para] of Object.entries(it.cartelas)) {
      const c = T.blocos_cartelas.find(x => x.numero === Number(n) && x.entrega_id === it.entrega_id && x.status === 'com_responsavel');
      if (!c) return { error: { message: 'CARTELA_JA_ACERTADA:' + n } };
      mud.push([c, para]); if (para === 'vendida') v++; else d++;
    }
  }
  if (!v && !d && !(a.p_valor_pago > 0)) return { error: { message: 'ACERTO_VAZIO' } };
  mud.forEach(([c, para]) => { c.status = para; c.atualizado_em = new Date().toISOString(); });
  const id = T.blocos_acertos.length + 1;
  T.blocos_acertos.push({ id, sync_op_id: a.p_op_id, responsavel_id: a.p_responsavel_id, vendidas: v, devolvidas: d, valor_devido: v * 20, valor_pago: a.p_valor_pago, observacao: a.p_observacao, lancador_nome: a.p_lancador_nome });
  a.p_pagamentos.forEach(p => T.blocos_acerto_pagamentos.push({ acerto_id: id, ...p }));
  T.blocos_historico.push({ id: T.blocos_historico.length + 10 });
  return { data: { acerto_id: id, vendidas: v, devolvidas: d, valor_devido: v * 20, valor_pago: a.p_valor_pago, ja_existia: false } };
}

function rpcEntregarOp(a) {
  const ja = T.blocos_recibos.find(x => x.sync_op_id === a.p_op_id);
  if (ja) return { data: { recibo_id: ja.id, responsavel_id: ja.responsavel_id, ja_existia: true } };
  if (falharRpcUmaVez) { const e = falharRpcUmaVez; falharRpcUmaVez = null; e.antes && e.antes(); return { error: { message: e.msg } }; }
  for (const bl of a.p_blocos) for (const n of bl.cartelas) {
    const c = T.blocos_cartelas.find(x => x.numero === n);
    if (!c || c.bloco_id !== bl.bloco_id || !['estoque', 'devolvida'].includes(c.status)) return { error: { message: 'CARTELA_INDISPONIVEL:' + n } };
  }
  let rid = a.p_responsavel.id;
  if (!rid) { rid = 100 + T.blocos_responsaveis.length; T.blocos_responsaveis.push({ id: rid, nome: a.p_responsavel.nome }); }
  const recibo = { id: T.blocos_recibos.length + 1, responsavel_id: rid, sync_op_id: a.p_op_id, assinatura: a.p_assinatura };
  T.blocos_recibos.push(recibo);
  let tot = 0; const ents = [];
  for (const bl of a.p_blocos) {
    const id = 500 + T.blocos_entregas.length;
    T.blocos_entregas.push({ id, bloco_id: bl.bloco_id, responsavel_id: rid, recibo_id: recibo.id, status: 'ativa', separada: false, quantidade_entregue: bl.cartelas.length, lancador_nome: a.p_lancador_nome, atualizado_em: new Date().toISOString() });
    bl.cartelas.forEach(n => { const c = T.blocos_cartelas.find(x => x.numero === n); c.status = 'com_responsavel'; c.entrega_id = id; });
    tot += bl.cartelas.length; ents.push({ entrega_id: id, quantidade: bl.cartelas.length });
  }
  return { data: { recibo_id: recibo.id, responsavel_id: rid, cartelas: tot, entregas: ents, separada: false, ja_existia: false } };
}

class Q {
  constructor(t) { this.t = t; this.f = []; this.ord = []; this.lim = null; this.rng = null; this.head = false; this.cnt = false; }
  select(c, o) { if (o && o.head) this.head = true; if (o && o.count) this.cnt = true; return this; }
  eq(k, v) { this.f.push(r => r[k] === v); return this; }
  update(o) { this.upd = o; return this; }
  in(k, vs) { this.f.push(r => vs.includes(r[k])); return this; }
  gte(k, v) { this.f.push(r => r[k] >= v); return this; }
  or(expr) {
    const m = /^atualizado_em\.gt\.([^,]+),and\(atualizado_em\.eq\.([^,]+),(\w+)\.gt\.([^)]+)\)$/.exec(expr);
    if (!m) throw new Error('or não suportado: ' + expr);
    this.f.push(r => r.atualizado_em > m[1] || (r.atualizado_em === m[2] && r[m[3]] > Number(m[4])));
    return this;
  }
  order(k, o) { this.ord.push([k, !o || o.ascending !== false]); return this; }
  limit(n) { this.lim = n; return this; }
  range(a, b) { this.rng = [a, b]; return this; }
  maybeSingle() { this.single = true; return this; }
  then(res, rej) { return Promise.resolve(this.run()).then(res, rej); }
  run() {
    let s = (T[this.t] || []).filter(r => this.f.every(fn => fn(r)));
    if (this.upd) { s.forEach(r => Object.assign(r, this.upd)); return { data: null, error: null }; }
    const total = s.length;
    if (this.ord.length) s = [...s].sort((a, b) => { for (const [k, asc] of this.ord) { if (a[k] === b[k]) continue; return (a[k] > b[k] ? 1 : -1) * (asc ? 1 : -1); } return 0; });
    if (this.rng) s = s.slice(this.rng[0], this.rng[1] + 1);
    s = s.slice(0, Math.min(this.lim || 1000, 1000));     /* como o Supabase: no máximo 1000 */
    if (this.head) return { data: null, count: total, error: null };
    if (this.single) return { data: s[0] || null, error: null };
    return { data: s, count: this.cnt ? total : undefined, error: null };
  }
}
const supabase = {
  from: t => new Q(t),
  rpc: (nome, a) => {
    if (nome === 'fpss_blocos_acertar_op') return Promise.resolve(rpcAcertarOp(a));
    if (nome === 'fpss_blocos_entregar_op') return Promise.resolve(rpcEntregarOp(a));
    if (nome === 'fpss_cartelas_pagas_conferencia') return { range: (x, y) => Promise.resolve({ data: T.cartelas.filter(c => c.status === 'pago').slice(x, y + 1) }) };
    if (nome === 'fpss_blocos_pagas_site') return { range: () => Promise.resolve({ data: [{ numero: 102, numero_chance1: '102-11', nome_comprador: 'Cliente', via_pix: true }] }) };
    return Promise.resolve({ error: { message: 'rpc?' } });
  }
};

const { handlers, provedores } = criarSyncBlocos({ supabase });
const H = handlers.blocos_acerto;
const ctx = { usuario: { id: 'u1', nome: 'Maria' } };
const uuid = n => `${String(n).repeat(8).slice(0, 8)}-1111-4111-8111-111111111111`;
const st = n => T.blocos_cartelas.find(c => c.numero === n).status;

(async () => {
  /* validação */
  t('valida: Pix com QR (pix_id) é bloqueado sem internet', /internet/.test(H.validar({ responsavel_id: 10, itens: [], pagamentos: [{ forma: 'pix', valor: 5, pix_id: 3 }] })));
  t('valida: forma de pagamento estranha é bloqueada', H.validar({ responsavel_id: 10, itens: [], pagamentos: [{ forma: 'cheque', valor: 5 }] }) !== null);
  t('valida: responsável inválido', H.validar({ responsavel_id: 'x', itens: [] }) !== null);
  t('valida: acerto normal ok', H.validar({ responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 100: 'vendida' } }], pagamentos: [{ forma: 'dinheiro', valor: 20 }] }) === null);
  t('permissão exigida: blocos_acertar', H.permissao === 'blocos_acertar');

  /* acerto normal */
  const op1 = { op_id: uuid(1), criado_em: '2027-01-24T18:30:00Z', payload: { responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 100: 'vendida', 101: 'vendida', 102: 'devolvida' } }], pagamentos: [{ forma: 'dinheiro', valor: 40 }, { forma: 'pix_site', valor: 0 }], observacao: 'ok' } };
  let r = await H.aplicar(op1, ctx);
  t('acerto aplicado: 2 vendidas, 1 voltou', r.status === 'aplicada' && r.resultado.vendidas === 2 && r.resultado.devolvidas === 1);
  t('cartelas mudaram no banco', st(100) === 'vendida' && st(102) === 'devolvida' && st(103) === 'com_responsavel');
  t('pagamento gravado (só o que tem valor)', T.blocos_acerto_pagamentos.length === 1 && T.blocos_acerto_pagamentos[0].valor === 40);
  t('observação diz que foi sem internet, com a hora', /sem internet às 14:30/.test(T.blocos_acertos[0].observacao));
  t('lançador = quem fez no aparelho', T.blocos_acertos[0].lancador_nome === 'Maria');

  /* reenvio do mesmo código */
  r = await H.aplicar(op1, ctx);
  t('mesmo código de novo: NÃO grava 2º acerto', T.blocos_acertos.length === 1 && r.resultado.ja_existia === true);

  /* outro aparelho lançou as mesmas cartelas (igual) + recebeu dinheiro */
  const op2 = { op_id: uuid(2), payload: { responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 100: 'vendida', 103: 'vendida' } }], pagamentos: [{ forma: 'dinheiro', valor: 40 }] } };
  r = await H.aplicar(op2, ctx);
  t('cartela já acertada igual: pula, grava o resto e marca para revisar', r.status === 'conflito' && /já tinham sido acertadas igual/.test(r.aviso) && st(103) === 'vendida');
  t('o dinheiro recebido não se perde', T.blocos_acertos[1].valor_pago === 40 && r.resultado.vendidas === 1);

  /* divergente: estava "voltou" e o aparelho diz "vendida" */
  const op3 = { op_id: uuid(3), payload: { responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 102: 'vendida' } }], pagamentos: [{ forma: 'dinheiro', valor: 20 }] } };
  r = await H.aplicar(op3, ctx);
  t('acertada diferente: aviso para conferir, dinheiro gravado', r.status === 'conflito' && /DIFERENTE/.test(r.aviso) && T.blocos_acertos.length === 3 && st(102) === 'devolvida');

  /* nada sobrou e não recebeu nada */
  const op4 = { op_id: uuid(4), payload: { responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 100: 'vendida' } }], pagamentos: [] } };
  r = await H.aplicar(op4, ctx);
  t('nada para lançar: não cria acerto vazio, vai para revisar', r.status === 'conflito' && /Nada foi lançado/.test(r.aviso) && T.blocos_acertos.length === 3);

  /* entrega cancelada */
  const op5 = { op_id: uuid(5), payload: { responsavel_id: 10, itens: [{ entrega_id: 101, cartelas: { 105: 'vendida' } }], pagamentos: [{ forma: 'dinheiro', valor: 20 }] } };
  r = await H.aplicar(op5, ctx);
  t('bloco cancelado: pulado com aviso, dinheiro gravado', r.status === 'conflito' && /cancelada/.test(r.aviso) && st(105) === 'com_responsavel' && T.blocos_acertos.length === 4);

  /* corrida: outro lançamento acerta a cartela entre a conferência e a gravação */
  const op6 = { op_id: uuid(6), payload: { responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 104: 'vendida' } }], pagamentos: [{ forma: 'cartao_debito', valor: 20 }] } };
  falharRpcUmaVez = { msg: 'CARTELA_JA_ACERTADA:104', antes: () => { T.blocos_cartelas.find(c => c.numero === 104).status = 'vendida'; } };
  r = await H.aplicar(op6, ctx);
  t('corrida: confere de novo e grava só o dinheiro', r.status === 'conflito' && T.blocos_acertos.length === 5 && T.blocos_acertos[4].vendidas === 0 && T.blocos_acertos[4].valor_pago === 20);

  /* responsável apagado */
  let err = null;
  try { await H.aplicar({ op_id: uuid(7), payload: { responsavel_id: 999, itens: [], pagamentos: [{ forma: 'dinheiro', valor: 5 }] } }, ctx); } catch (e) { err = e; }
  t('responsável inexistente: recusada (vai para revisar)', err && err.recusada);

  /* erro inesperado do banco: não é final (o aparelho tenta de novo) */
  falharRpcUmaVez = { msg: 'connection reset' };
  T.blocos_cartelas.find(c => c.numero === 103).status = 'com_responsavel';
  err = null;
  try { await H.aplicar({ op_id: uuid(8), payload: { responsavel_id: 10, itens: [{ entrega_id: 100, cartelas: { 103: 'vendida' } }], pagamentos: [] } }, ctx); } catch (e) { err = e; }
  t('erro temporário: lança erro comum (tenta de novo depois)', err && !err.recusada);

  /* ---------------- cópias de consulta ---------------- */
  for (let n = 1000; n < 3500; n++) T.blocos_cartelas.push({ numero: n, bloco_id: 3, status: 'estoque', entrega_id: null, atualizado_em: '2026-12-01T09:00:00.000Z' });
  const P = provedores.blocos_cartelas.ler;
  let cur = null, todas = new Map(), voltas = 0, x;
  do { x = await P(cur); x.dados.forEach(d => todas.set(d.id, d)); cur = x.cursor; voltas++; } while (x.tem_mais && voltas < 20);
  t('cartelas: baixa tudo em páginas de 1000 (sem repetir para sempre)', todas.size === T.blocos_cartelas.length && voltas === 3);
  x = await P(cur);
  t('cartelas: depois de em dia, pede só o que mudou recentemente', x.dados.length < 50 && !x.tem_mais);
  T.blocos_cartelas.find(c => c.numero === 2000).status = 'com_responsavel';
  T.blocos_cartelas.find(c => c.numero === 2000).atualizado_em = new Date().toISOString();
  x = await P(x.cursor);
  t('cartelas: mudança nova chega na próxima vez', x.dados.some(d => d.id === 2000 && d.s === 'com_responsavel'));
  t('cartelas: formato curto {id,s,e,b}', Object.keys(x.dados[0]).join() === 'id,s,e,b');

  const R = provedores.blocos_responsaveis.ler;
  let a = await R(null);
  t('responsáveis: primeira vez manda a lista', a.dados.length === 2 && a.modo === 'substituir');
  let b = await R(a.cursor);
  t('responsáveis: sem lançamento novo, não manda nada', b.dados.length === 0 && b.modo === 'mesclar');
  T.blocos_historico.push({ id: 999 });
  b = await R(a.cursor);
  t('responsáveis: lançamento novo, manda de novo', b.dados.length === 2);

  const E = provedores.blocos_entregas.ler;
  a = await E(null);
  t('entregas: inclui canceladas (para o aparelho saber que saiu)', a.dados.some(e => e.id === 101 && e.status === 'cancelada'));

  const S = provedores.blocos_pagas_site.ler;
  a = await S(null);
  t('pagas no site: lista por número do bloco', a.dados[0].id === 102 && a.dados[0].via_pix === true);
  t('pagas no site: só para quem acerta', provedores.blocos_pagas_site.permissao === 'blocos_acertar');

  /* ---------------- ENTREGA sem internet ---------------- */
  const EN = handlers.blocos_entrega;
  const ass = 'data:image/png;base64,' + 'A'.repeat(50000);
  const base = { responsavel: { id: 11 }, plano_id: 1, distribuidor_id: 3, assinatura: ass };
  t('entrega: separar só com internet', /internet/.test(EN.validar({ ...base, separada: true, blocos: [{ bloco_id: 3, cartelas: [1000] }] })));
  t('entrega: sem assinatura é bloqueada', EN.validar({ ...base, assinatura: null, blocos: [{ bloco_id: 3, cartelas: [1000] }] }) !== null);
  t('entrega: assinou no papel é aceito', EN.validar({ ...base, assinatura: null, sem_assinatura: true, blocos: [{ bloco_id: 3, cartelas: [1000] }] }) === null);
  t('entrega: aceita a assinatura em imagem (até 700 mil caracteres)', EN.maxPayload >= 600000 && EN.validar({ ...base, blocos: [{ bloco_id: 3, cartelas: [1000] }] }) === null);
  t('entrega: permissão blocos_entregar', EN.permissao === 'blocos_entregar');

  const e1 = { op_id: uuid(11), criado_em: '2027-01-24T15:10:00.000Z', payload: { ...base, blocos: [{ bloco_id: 3, cartelas: [1000, 1001, 1002] }] } };
  r = await EN.aplicar(e1, ctx);
  t('entrega aplicada: 3 cartelas com Beto', r.status === 'aplicada' && r.resultado.cartelas === 3 && T.blocos_cartelas.find(c => c.numero === 1001).status === 'com_responsavel');
  t('entrega: hora real da entrega (feita sem internet)', T.blocos_entregas.find(e => e.recibo_id === r.resultado.recibo_id).entregue_em === '2027-01-24T15:10:00.000Z');
  t('entrega: assinatura guardada', T.blocos_recibos[0].assinatura === ass);
  r = await EN.aplicar(e1, ctx);
  t('entrega: mesmo código de novo não entrega 2x', T.blocos_recibos.length === 1 && r.resultado.ja_existia === true);

  const e2 = { op_id: uuid(12), payload: { ...base, responsavel: { nome: 'Carla Nova' }, blocos: [{ bloco_id: 3, cartelas: [1002, 1003] }] } };
  r = await EN.aplicar(e2, ctx);
  t('entrega: cartela já com outra pessoa é pulada, o resto entra (revisar)', r.status === 'conflito' && /1002/.test(r.aviso) && r.resultado.cartelas === 1 && T.blocos_cartelas.find(c => c.numero === 1003).status === 'com_responsavel');
  t('entrega: pessoa nova cadastrada sem internet é criada', T.blocos_responsaveis.some(x => x.nome === 'Carla Nova'));

  const e3 = { op_id: uuid(13), payload: { ...base, blocos: [{ bloco_id: 3, cartelas: [1000, 1001] }] } };
  const nRec = T.blocos_recibos.length;
  r = await EN.aplicar(e3, ctx);
  t('entrega: tudo já com outra pessoa: nada é gravado, vai para revisar', r.status === 'conflito' && /Nada foi entregue/.test(r.aviso) && T.blocos_recibos.length === nRec);

  const e4 = { op_id: uuid(14), payload: { ...base, blocos: [{ bloco_id: 3, cartelas: [1004] }] } };
  falharRpcUmaVez = { msg: 'CARTELA_INDISPONIVEL:1004', antes: () => { T.blocos_cartelas.find(c => c.numero === 1004).status = 'com_responsavel'; } };
  r = await EN.aplicar(e4, ctx);
  t('entrega: corrida (outro entregou no meio): confere de novo, nada em dobro', r.status === 'conflito' && T.blocos_recibos.length === nRec);

  err = null;
  try { await EN.aplicar({ op_id: uuid(15), payload: { ...base, plano_id: 2, blocos: [{ bloco_id: 3, cartelas: [1005] }] } }, ctx); } catch (e) { err = e; }
  t('entrega: plano que exige vendedor sem vendedor: recusada', err && err.recusada && /exige cadastro/.test(err.message));

  /* conferência do sorteio */
  const CP = provedores.cartelas_pagas.ler;
  a = await CP(null);
  t('conferência: cartelas pagas com chance 1 e 2', a.dados[0].id === '00102-11' && a.dados[0].c2 === '50102-33' && a.dados[0].nome === 'Cliente');
  t('conferência: sem CPF nem WhatsApp na cópia do aparelho', !('cpf_comprador' in a.dados[0]) && !('whatsapp_comprador' in a.dados[0]));
  b = await CP(a.cursor);
  t('conferência: sem pagamento novo, não manda nada', b.dados.length === 0);
  t('conferência: tela Cartelas também baixa a situação dos blocos', JSON.stringify(provedores.blocos_cartelas.permissao).includes('cartelas'));

  console.log(`\n${ok} ok, ${fal} falhas`);
  process.exit(fal ? 1 : 0);
})();
