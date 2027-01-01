/* Produto "só na festa": o item sai marcado (o /criar-pix do site recusa; o caixa vende). Rode: node tests-offline/test-produtos-categoria.js */
const { montarItensDoCarrinho } = require('../src/vendas/vendas.js');
let ok = 0, fal = 0;
const t = (n, c) => { if (c) { ok++; console.log('ok  ', n); } else { fal++; console.log('FALHA', n); } };
const T = { produtos: [
  { id: 1, codigo: 'CHU', nome: 'Churrasco', preco: 80, ativo: true, estoque: 10, so_na_festa: false },
  { id: 2, codigo: 'SKO', nome: 'Cerveja', preco: 7, ativo: true, estoque: 0, so_na_festa: true } ], produto_lotes: [] };
const sb = { from: tb => { const f = []; const q = { select() { return q; }, in(k, v) { f.push(r => v.includes(r[k])); return q; }, eq(k, v) { f.push(r => r[k] === v); return q; }, order() { return q; }, limit() { return q; },
  then(res) { return res({ data: (T[tb] || []).filter(r => f.every(x => x(r))), error: null }); } }; return q; } };
(async () => {
  let r = await montarItensDoCarrinho(sb, [{ codigo: 'CHU', quantidade: 1 }]);
  t('produto normal: não é só na festa', !r.erro && r.itens[0].so_na_festa === false);
  r = await montarItensDoCarrinho(sb, [{ codigo: 'SKO', quantidade: 2 }], { conferirEstoque: false });
  t('produto só na festa sai marcado', !r.erro && r.itens[0].so_na_festa === true && r.total === 14);
  console.log(`\n${ok} ok, ${fal} falhas`); process.exit(fal ? 1 : 0);
})();
