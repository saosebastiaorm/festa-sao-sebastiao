/* Impressão da ficha do caixa: 1ª via, 2ª via com PIN, troca de ficha, admin.
   Rode: node tests-offline/test-caixa-impressao.js  (sem internet e sem banco real) */
const { registrarRotasVendas } = require('../src/vendas/vendas.js');
let ok = 0, fal = 0;
const t = (n, c) => { if (c) { ok++; console.log('ok  ', n); } else { fal++; console.log('FALHA', n); } };

/* mini banco em memória */
const T = {
  pedidos: [{ id: 10, origem: 'caixa', vendedor_id: 'u1', status_pagamento: 'pago', codigo_pedido: 'FPSS-2027-C-000127', caixa_sessao_id: 5 },
            { id: 11, origem: 'caixa', vendedor_id: 'u1', status_pagamento: 'pendente', codigo_pedido: 'FPSS-2027-C-000128', caixa_sessao_id: 5 }],
  pedido_itens: [
    { pedido_id: 10, produto_codigo: 'ESP', produto_nome: 'Espetinho', quantidade: 2, quantidade_entregue: 2 },
    { pedido_id: 10, produto_codigo: 'ESP', produto_nome: 'Espetinho', quantidade: 1, quantidade_entregue: 1 },
    { pedido_id: 10, produto_codigo: 'REF', produto_nome: 'Refrigerante', quantidade: 3, quantidade_entregue: 2 }   /* 1 pendente na Retirada */
  ],
  pedido_impressoes: [], caixa_config: [], caixa_impressao_config: [], caixa_sessoes: [{ id: 5, imprime: true }]
};
let semSQL = false, seq = 1;
const SEM = { message: 'relation does not exist', code: '42P01' };
const novas = ['pedido_impressoes', 'caixa_config', 'caixa_impressao_config'];
const sb = { from: tb => {
  const f = []; let op = 'select', obj = null, ord = null, single = false, conflito = null;
  const q = {
    select() { return q; }, is(k, v) { f.push(r => (r[k] ?? null) === v); return q; }, eq(k, v) { f.push(r => r[k] === v); return q; }, in(k, v) { f.push(r => v.includes(r[k])); return q; },
    order(k, o = {}) { ord = [k, o.ascending !== false]; return q; }, limit() { return q; }, maybeSingle() { single = true; return q; },
    insert(o) { op = 'insert'; obj = Array.isArray(o) ? o : [o]; return q; }, update(o) { op = 'update'; obj = o; return q; },
    upsert(o, opc = {}) { op = 'upsert'; obj = Array.isArray(o) ? o : [o]; conflito = opc.onConflict; return q; },
    then(res) {
      if (semSQL && novas.includes(tb)) return res({ data: null, error: SEM });
      const rows = T[tb] || (T[tb] = []);
      if (op === 'insert') {
        for (const o of obj) {
          if (tb === 'pedido_impressoes' && rows.some(r => !r.anulada && r.pedido_id === o.pedido_id && r.parte === o.parte && r.via === o.via)) return res({ error: { code: '23505', message: 'dup' } });
        }
        obj.forEach(o => rows.push({ id: seq++, anulada: false, ...o })); return res({ error: null });
      }
      if (op === 'upsert') { obj.forEach(o => { const i = rows.findIndex(r => r[conflito] === o[conflito]); if (i >= 0) rows[i] = { ...rows[i], ...o }; else rows.push({ ...o }); }); return res({ error: null }); }
      let sel = rows.filter(r => f.every(x => x(r)));
      if (op === 'update') { sel.forEach(r => Object.assign(r, obj)); return res({ error: null }); }
      if (ord) { const [k, a] = ord; sel = [...sel].sort((x, y) => (x[k] > y[k] ? 1 : -1) * (a ? 1 : -1)); }
      return res(single ? { data: sel[0] || null, error: null } : { data: sel, error: null });
    } };
  return q; } };

/* app falso: guarda os handlers */
const rotas = {};
const app = { get: (p, ...h) => { rotas['GET ' + p] = h; }, post: (p, ...h) => { rotas['POST ' + p] = h; } };
const passa = (req, res, next) => next();
registrarRotasVendas(app, { supabase: sb, criarPix: null, consultarPix: async () => ({}), verificarAdminBackend: passa,
  exigirPagina: () => passa, verificarAcessoRetirada: passa, limitadorOperador: passa, sanitizarTexto: s => s, codigoPedidoValido: () => true });

async function chamar(rota, { params = {}, body = {}, query = {}, usuario = 'u1', papel = 'padrao' } = {}) {
  const h = rotas[rota]; if (!h) throw new Error('rota não existe: ' + rota);
  const req = { params, body, query, usuarioAdmin: { id: usuario, email: 'x@x' }, nomeUsuario: 'Ana', papelUsuario: papel };
  let saida = null, status = 200;
  const res = { status(c) { status = c; return res; }, json(o) { saida = o; return res; } };
  let i = 0; const next = async () => { const fn = h[i++]; if (fn) await fn(req, res, next); };
  await next();
  return { status, ...saida };
}

(async () => {
  /* admin */
  let r = await chamar('POST /admin/caixas/impressao', { body: { numero: 3, imprime: true } });
  t('admin liga impressão do caixa 3', r.sucesso && T.caixa_impressao_config.find(c => c.caixa_numero === 3).imprime === true);
  r = await chamar('POST /admin/caixas/impressao', { body: { numero: 0, imprime: true } });
  t('número de caixa inválido é recusado', r.status === 400);
  r = await chamar('POST /admin/caixas/impressao/pin', { body: { pin: '12a' } });
  t('PIN inválido é recusado', r.status === 400);
  r = await chamar('POST /admin/caixas/impressao/pin', { body: { pin: '4321' } });
  t('PIN salvo como hash (não em texto)', r.sucesso && !T.caixa_config[0].valor.includes('4321'));
  r = await chamar('GET /admin/caixas/impressao');
  t('admin vê a lista e que o PIN existe', r.ativa && r.pin_definido && r.caixas.length === 1);
  r = await chamar('GET /caixa/fichas-preparadas', { query: { numero: '3' } });
  t('caixa que imprime não pede fichas de papel', r.imprime === true && r.ativa === false);

  /* 1ª via */
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '11' } });
  t('venda não paga não imprime', r.status === 400);
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' } });
  const esp = (r.itens || []).find(i => i.codigo === 'ESP'), ref = (r.itens || []).find(i => i.codigo === 'REF');
  t('1ª via sai e soma as linhas do mesmo produto', r.sucesso && r.via === 1 && esp.quantidade === 3);
  t('ficha vale só o que saiu no caixa (pendente fica na Retirada)', ref.quantidade === 2);
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' } });
  t('imprimir de novo sem autorização: recusado', r.status === 409 && r.ja_impressa);
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' }, usuario: 'outro' });
  t('outro operador não mexe na venda', r.status === 404);

  /* 2ª via */
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' }, body: { reimpressao: true, pin: '0000' } });
  t('2ª via com PIN errado: recusada', r.status === 403);
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' }, body: { reimpressao: true, pin: '4321', motivo: 'rasgou' } });
  t('2ª via com PIN certo: sai como 2ª via e registra', r.sucesso && r.via === 2 && T.pedido_impressoes.find(x => x.via === 2).autorizado_por);
  for (let k = 0; k < 5; k++) await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' }, body: { reimpressao: true, pin: '9999' }, usuario: 'u1' });
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' }, body: { reimpressao: true, pin: '4321' } });
  t('5 erros de PIN: bloqueia por um tempo', r.status === 429);

  /* troca de ficha */
  r = await chamar('POST /caixa/venda/:id/dividir', { params: { id: '10' }, body: { partes: [[{ codigo: 'ESP', quantidade: 3 }], [{ codigo: 'REF', quantidade: 2 }]] } });
  t('troca sem recolher a ficha antiga: recusada', r.status === 400);
  r = await chamar('POST /caixa/venda/:id/dividir', { params: { id: '10' }, body: { recebi_fichas: true, partes: [[{ codigo: 'ESP', quantidade: 2 }], [{ codigo: 'REF', quantidade: 2 }]] } });
  t('troca com soma diferente: recusada', r.status === 400 && /Espetinho/.test(r.erro));
  r = await chamar('POST /caixa/venda/:id/dividir', { params: { id: '10' }, body: { recebi_fichas: true, partes: [[{ codigo: 'ESP', quantidade: 2 }], [{ codigo: 'ESP', quantidade: 1 }, { codigo: 'REF', quantidade: 2 }]] } });
  t('troca certa: 2 fichas novas A e B', r.sucesso && r.total_partes === 2 && r.fichas[0].parte === 'A' && r.fichas[1].parte === 'B');
  t('fichas antigas ficam anuladas', T.pedido_impressoes.filter(x => x.parte === '').every(x => x.anulada));
  r = await chamar('GET /caixa/venda/:id/fichas', { params: { id: '10' } });
  t('em uso: só A e B', r.fichas.map(x => x.parte).join() === 'A,B');
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' }, body: { reimpressao: true, parte: 'B', pin: '4321' } });
  t('2ª via da ficha B (bloqueio ainda vale)', r.status === 429);
  r = await chamar('POST /caixa/venda/:id/dividir', { params: { id: '10' }, body: { recebi_fichas: true, partes: [[{ codigo: 'ESP', quantidade: 3 }, { codigo: 'REF', quantidade: 2 }]] } });
  t('nova troca usa letras novas (C), nunca repete A/B', r.sucesso && r.fichas[0].parte === 'C');
  r = await chamar('POST /caixa/venda/:id/dividir', { params: { id: '10' }, body: { recebi_fichas: true, partes: [[{ codigo: 'XXX', quantidade: 1 }]] } });
  t('produto de fora da venda: recusado', r.status === 400);

  /* venda no caixa que imprime não conta "sem ficha" */
  r = await chamar('GET /admin/caixas/:id/impressoes', { params: { id: '5' } });
  t('admin vê o histórico de impressões do turno', r.impressoes.length >= 5);

  /* sem o SQL */
  semSQL = true;
  r = await chamar('POST /caixa/venda/:id/impressao', { params: { id: '10' } });
  t('sem o SQL: 1ª via sai sem registro (não trava a venda)', r.sucesso && r.sem_registro);
  r = await chamar('POST /caixa/venda/:id/dividir', { params: { id: '10' }, body: { recebi_fichas: true, partes: [[{ codigo: 'ESP', quantidade: 3 }]] } });
  t('sem o SQL: troca avisa que falta o SQL', r.status === 503);
  r = await chamar('GET /caixa/fichas-preparadas', { query: { numero: '3' } });
  t('sem o SQL: abertura volta a ser como antes', r.imprime === false);
  r = await chamar('GET /admin/caixas/impressao');
  t('sem o SQL: admin vê aviso', r.ativa === false);

  console.log(`\n${ok} ok, ${fal} falhas`); process.exit(fal ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
