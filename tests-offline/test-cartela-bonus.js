/* Cartela bônus do vendedor (link grátis). Rode: node tests-offline/test-cartela-bonus.js */
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const ini = src.indexOf('const codigoBonusValido'), fim = src.indexOf('app.get("/cartelas/verificar-pagamento/:txid", limitadorPolling');
const bloco = src.slice(ini, fim);
let ok = 0, fal = 0; const t = (n, c) => { c ? ok++ : fal++; console.log((c ? 'ok   ' : 'FALHA ') + n); };
const T = { cartela_bonus_links: [{ id: 1, codigo: 'K7P2QXAB', responsavel_nome: 'Maria Madalena', usado_em: null, cartela_id: null, cancelado: false },
                                   { id: 2, codigo: 'CANCELAD', responsavel_nome: 'Zé', usado_em: null, cancelado: false }],
  cartelas: [{ id: 50, tipo: 'digital', status: 'disponivel', numero_chance1: '99001-1', numero_chance2: '98001-1' }, { id: 51, tipo: 'digital', status: 'disponivel', numero_chance1: '99002-2' }] };
let falhaGravar = false;
const sb = { from: tb => { const f = []; let op = 'select', obj; let single = false;
  const q = { select() { return q; }, eq(k, v) { f.push(r => r[k] === v); return q; }, is(k, v) { f.push(r => (r[k] ?? null) === v); return q; }, in(k, v) { f.push(r => v.includes(r[k])); return q; },
    maybeSingle() { single = true; return q; }, single() { single = true; return q; }, update(o) { op = 'update'; obj = o; return q; },
    then(res) { const rows = T[tb].filter(r => f.every(x => x(r)));
      if (op === 'update') { if (tb === 'cartelas' && falhaGravar && obj.bonus) return res({ data: null, error: { message: 'x' } }); rows.forEach(r => Object.assign(r, obj)); return res({ data: single ? rows[0] : rows, error: null }); }
      return res({ data: single ? rows[0] || null : rows, error: null }); } }; return q; },
  rpc: async (n) => { const c = T.cartelas.find(x => x.status === 'disponivel'); if (!c) return { error: { message: 'NENHUMA_CARTELA_DIGITAL_DISPONIVEL' } }; c.status = 'pendente'; c.reservado_em = 'x'; return { data: { ...c } }; } };
const rotas = {}; const app = { get: (p, l, h) => rotas['GET ' + p] = h, post: (p, l, h) => rotas['POST ' + p] = h };
const geradas = [];
const fn = new Function('app', 'supabase', 'limitadorPolling', 'limitadorPix', 'sanitizarTexto', 'limparCPF', 'limparTelefone', 'validarCPF', 'buscarLoteAtivo', 'cartelasDigitaisEmGeracao', 'gerarEGuardarCartelaDigital', 'console', bloco);
fn(app, sb, null, null, (s, n) => String(s || '').trim().slice(0, n), c => String(c || '').replace(/\D/g, ''), c => String(c || '').replace(/\D/g, ''), c => c.length === 11 && c !== '00000000000',
  async () => ({ chave: 'oficial_2027' }), new Set(), async (c, tx) => { geradas.push(tx); }, { log() {}, error() {} });
async function chama(r, params, body) { let st = 200, out; const res = { status(c) { st = c; return res; }, json(o) { out = o; return res; } }; await rotas[r]({ params, body }, res); return { st, ...out }; }
const dados = { nome: 'Maria', cpf: '529.982.247-25', telefone: '(69) 99999-0000', vai_na_festa: 'sim', cidade: 'Rolim' };
(async () => {
  let r = await chama('GET /cartelas/bonus/:codigo', { codigo: 'k7p2qxab' });
  t('link livre mostra o primeiro nome do vendedor', r.situacao === 'livre' && r.vendedor === 'Maria');
  r = await chama('GET /cartelas/bonus/:codigo', { codigo: 'ZZZZZZZZ' });
  t('link inexistente: não encontrado', r.st === 404);
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'K7P2QXAB' }, { ...dados, cpf: '123' });
  t('CPF inválido: recusa e não gasta o link', r.st === 400 && T.cartela_bonus_links[0].usado_em === null);
  falhaGravar = true;
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'K7P2QXAB' }, dados);
  t('erro ao gravar: devolve o link e a cartela', r.st === 500 && T.cartela_bonus_links[0].usado_em === null && T.cartelas[0].status === 'disponivel');
  falhaGravar = false;
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'K7P2QXAB' }, dados);
  const c = T.cartelas[0];
  t('resgate: cartela digital paga com R$ 0 e marcada bônus', r.sucesso && c.status === 'pago' && c.valor_pago === 0 && c.bonus === true && c.pix_id === 'BONUS-K7P2QXAB');
  t('link fica usado e ligado à cartela', T.cartela_bonus_links[0].usado_em && T.cartela_bonus_links[0].cartela_id === 50);
  t('manda gerar a imagem da cartela', geradas.includes('BONUS-K7P2QXAB'));
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'K7P2QXAB' }, dados);
  t('usar o mesmo link de novo: recusado', r.st === 409 && T.cartelas[1].status === 'disponivel');
  r = await chama('GET /cartelas/bonus/:codigo', { codigo: 'K7P2QXAB' });
  t('link usado mostra a cartela', r.situacao === 'usado' && r.cartela.numero_cartela === '99001-1');
  T.cartela_bonus_links[1].cancelado = true;
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'CANCELAD' }, dados);
  t('link cancelado: recusado', r.st === 409 && /cancelado/.test(r.erro));
  console.log(`\n${ok} ok, ${fal} falhas`); process.exit(fal ? 1 : 0);
})();
