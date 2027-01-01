/* Cartela bônus do vendedor (link grátis). Rode: node tests-offline/test-cartela-bonus.js */
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const ini = src.indexOf('const codigoBonusValido'), fim = src.indexOf('app.get("/cartelas/verificar-pagamento/:txid", limitadorPolling');
const bloco = src.slice(ini, fim);
let ok = 0, fal = 0; const t = (n, c) => { c ? ok++ : fal++; console.log((c ? 'ok   ' : 'FALHA ') + n); };
const T = { cartela_bonus_links: [{ id: 1, codigo: 'K7P2QXAB', responsavel_nome: 'Maria Madalena', usado_em: null, cartela_id: null, cancelado: false },
                                   { id: 2, codigo: 'CANCELAD', responsavel_nome: 'Zé', usado_em: null, cancelado: false },
                                   { id: 3, codigo: 'FISICA01', responsavel_nome: 'João Paulo', usado_em: null, cancelado: false, tipo: 'fisica', cartela_numero: '24194-68' },
                                   { id: 4, codigo: 'FISICA02', responsavel_nome: 'Ana', usado_em: null, cancelado: false, tipo: 'fisica', cartela_numero: '24195-11' },
                                   { id: 6, codigo: 'CORTES01', responsavel_id: null, responsavel_nome: 'Dona Lurdes', usado_em: null, cancelado: false, tipo: 'fisica', cartela_numero: null },
                                   { id: 5, codigo: 'FISICA03', responsavel_id: 7, responsavel_nome: 'Rui', usado_em: null, cancelado: false, tipo: 'fisica', cartela_numero: null }],
  blocos_cartelas: [{ numero: 24300, entrega_id: 70 }, { numero: 24400, entrega_id: 80 }],
  blocos_entregas: [{ id: 70, responsavel_id: 7 }, { id: 80, responsavel_id: 99 }],
  cartelas: [{ id: 50, tipo: 'digital', status: 'disponivel', numero_chance1: '99001-1', numero_chance2: '98001-1' }, { id: 51, tipo: 'digital', status: 'disponivel', numero_chance1: '99002-2' },
    { id: 60, tipo: 'fisica', status: 'disponivel', numero_chance1: '24194-68', numero_chance2: '95194-1' }, { id: 61, tipo: 'fisica', status: 'pago', numero_chance1: '24195-11' },
    { id: 62, tipo: 'fisica', status: 'disponivel', numero_chance1: '24300-05' }, { id: 63, tipo: 'fisica', status: 'disponivel', numero_chance1: '24400-09' }] };
let falhaGravar = false;
const sb = { from: tb => { const f = []; let op = 'select', obj; let single = false;
  const q = { select() { return q; }, eq(k, v) { f.push(r => r[k] === v); return q; }, is(k, v) { f.push(r => (r[k] ?? null) === v); return q; }, in(k, v) { f.push(r => v.includes(r[k])); return q; }, like(k, v) { const pre = v.replace('%', ''); f.push(r => String(r[k] || '').startsWith(pre)); return q; }, limit() { return q; },
    maybeSingle() { single = true; return q; }, single() { single = true; return q; }, update(o) { op = 'update'; obj = o; return q; },
    then(res) { const rows = T[tb].filter(r => f.every(x => x(r)));
      if (op === 'update') { if (tb === 'cartelas' && falhaGravar && obj.bonus) return res({ data: null, error: { message: 'x' } }); rows.forEach(r => Object.assign(r, obj)); return res({ data: single ? rows[0] : rows, error: null }); }
      return res({ data: single ? rows[0] || null : rows, error: null }); } }; return q; },
  rpc: async (n) => { const c = T.cartelas.find(x => x.status === 'disponivel'); if (!c) return { error: { message: 'NENHUMA_CARTELA_DIGITAL_DISPONIVEL' } }; c.status = 'pendente'; c.reservado_em = 'x'; return { data: { ...c } }; } };
const rotas = {}; const app = { get: (p, l, h) => rotas['GET ' + p] = h, post: (p, l, h) => rotas['POST ' + p] = h };
const geradas = [];
const helpTel = src.slice(src.indexOf('const DDDS_BR'), src.indexOf('const ERRO_TELEFONE')) + src.slice(src.indexOf('const ERRO_TELEFONE'), src.indexOf('\n', src.indexOf('const ERRO_TELEFONE')) + 1);
const fn = new Function('app', 'supabase', 'limitadorPolling', 'limitadorPix', 'sanitizarTexto', 'limparCPF', 'limparTelefone', 'validarCPF', 'buscarLoteAtivo', 'cartelasDigitaisEmGeracao', 'gerarEGuardarCartelaDigital', 'console', helpTel.replace('function telefoneComDDD', 'var limparTelefone = t => String(t || "").replace(/\\D/g, "");\nfunction telefoneComDDD') + bloco);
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
  r = await chama('GET /cartelas/bonus/:codigo', { codigo: 'FISICA01' });
  t('física: link mostra o número da cartela', r.situacao === 'livre' && r.tipo === 'fisica' && r.numero === '24194-68');
  const antes = T.cartelas.filter(x => x.tipo === 'digital' && x.status === 'disponivel').length; geradas.length = 0;
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'FISICA01' }, dados);
  const f = T.cartelas.find(x => x.id === 60);
  t('física: a cartela escolhida fica paga, R$ 0, bônus, com os dados', r.sucesso && f.status === 'pago' && f.valor_pago === 0 && f.bonus === true && f.pix_id === 'BONUS-FISICA01' && f.nome_comprador === 'Maria' && r.cartela.tipo === 'fisica');
  t('física: não gasta cartela digital nem gera imagem', T.cartelas.filter(x => x.tipo === 'digital' && x.status === 'disponivel').length === antes && geradas.length === 0);
  t('física: link usado e ligado à cartela', T.cartela_bonus_links[2].usado_em && T.cartela_bonus_links[2].cartela_id === 60);
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'FISICA02' }, dados);
  t('física: cartela já paga → recusa e devolve o link', r.st === 409 && T.cartela_bonus_links[3].usado_em === null && T.cartelas.find(x => x.id === 61).nome_comprador === undefined);
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'FISICA03' }, { ...dados, numero_cartela: '24400-09' });
  t('física digitada: cartela de outro vendedor → recusa e devolve o link', r.st === 400 && T.cartela_bonus_links.find(x => x.id === 5).usado_em === null && T.cartelas.find(x => x.id === 63).status === 'disponivel');
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'FISICA03' }, { ...dados, numero_cartela: '' });
  t('física digitada: sem número → pede o número', r.st === 400 && T.cartela_bonus_links.find(x => x.id === 5).usado_em === null);
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'FISICA03' }, { ...dados, numero_cartela: '24300-05' });
  const g = T.cartelas.find(x => x.id === 62);
  t('física digitada: cartela do bloco dele fica paga como bônus', r.sucesso && g.status === 'pago' && g.bonus === true && g.valor_pago === 0 && T.cartela_bonus_links.find(x => x.id === 5).cartela_numero === '24300-05');
  r = await chama('GET /cartelas/bonus/:codigo', { codigo: 'CORTES01' });
  t('cortesia: link avisa que é presente', r.situacao === 'livre' && r.cortesia === true);
  r = await chama('POST /cartelas/bonus/:codigo/resgatar', { codigo: 'CORTES01' }, { ...dados, numero_cartela: '24300-05' });
  t('cortesia física sem número escolhido pela equipe: recusa (não deixa escolher qualquer cartela)', r.st === 400 && T.cartela_bonus_links.find(x => x.id === 6).usado_em === null);
  console.log(`\n${ok} ok, ${fal} falhas`); process.exit(fal ? 1 : 0);
})();
