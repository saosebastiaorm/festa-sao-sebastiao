/* Reordenar produtos (PUT /admin/produtos/ordem). Rode: node tests-offline/test-produtos-ordem.js */
const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const ini = src.indexOf('app.put("/admin/produtos/ordem"'), fim = src.indexOf('app.post("/admin/produtos", exigirPagina');
let rota; const app = { put: (c, m, f) => { rota = f; } };
const banco = [{ id: 1, ordem: 1 }, { id: 2, ordem: 2 }, { id: 3, ordem: 3 }];
const supabase = { from: () => ({ update(d) { return { eq: async (k, v) => { const r = banco.find(x => x.id === v); if (r) Object.assign(r, d); return { error: null }; } }; } }) };
new Function('app', 'supabase', 'exigirPagina', 'console', src.slice(ini, fim))(app, supabase, () => null, { error() {} });
let ok = 0, f = 0; const t = (n, c) => { c ? ok++ : f++; console.log((c ? 'ok   ' : 'FALHA ') + n); };
const chama = body => new Promise(r => { const res = { st: 200, status(s) { this.st = s; return this; }, json(j) { r({ st: this.st, ...j }); } }; rota({ body }, res); });
(async () => {
  let r = await chama({ ids: [3, 1, 2] });
  t('grava 10, 20, 30 na ordem recebida', r.sucesso && banco.find(x => x.id === 3).ordem === 10 && banco.find(x => x.id === 1).ordem === 20 && banco.find(x => x.id === 2).ordem === 30);
  r = await chama({ ids: [] }); t('lista vazia: recusa', r.st === 400);
  r = await chama({ ids: [1, 1] }); t('id repetido: recusa', r.st === 400);
  r = await chama({ ids: ['x'] }); t('id inválido: recusa', r.st === 400);
  console.log(`\n${ok} ok, ${f} falha(s)`); process.exit(f ? 1 : 0);
})();
