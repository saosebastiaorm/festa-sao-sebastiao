/* Fichas do caixa: recebidas − entregues no caixa = sobra. Rode: node tests-offline/test-caixa-fichas.js */
const { produtosDaSessao, lerFichasInformadas } = require('../src/vendas/vendas.js');
let ok = 0, fal = 0;
const t = (n, c) => { if (c) { ok++; console.log('ok  ', n); } else { fal++; console.log('FALHA', n); } };
const T = {
  pedido_itens: [
    { id: 1, pedido_id: 10, produto_codigo: 'ESP', produto_nome: 'Espeto', preco_unitario: 15, quantidade: 3, quantidade_entregue: 3 },
    { id: 2, pedido_id: 10, produto_codigo: 'REF', produto_nome: 'Refri', preco_unitario: 6, quantidade: 2, quantidade_entregue: 1 },
    { id: 3, pedido_id: 11, produto_codigo: 'ESP', produto_nome: 'Espeto', preco_unitario: 15, quantidade: 2, quantidade_entregue: 2 }
  ],
  pedido_entregas: [
    { pedido_id: 10, pedido_item_id: 1, quantidade: 3, origem: 'caixa' },
    { pedido_id: 10, pedido_item_id: 2, quantidade: 1, origem: 'caixa' },
    { pedido_id: 11, pedido_item_id: 3, quantidade: 1, origem: 'caixa' },
    { pedido_id: 11, pedido_item_id: 3, quantidade: 1, origem: 'retirada' }
  ],
  caixa_fichas: [
    { sessao_id: 5, tipo: 'recebida', produto_codigo: 'ESP', produto_nome: 'Espeto', quantidade: 50 },
    { sessao_id: 5, tipo: 'recebida', produto_codigo: 'ESP', produto_nome: 'Espeto', quantidade: 10 },
    { sessao_id: 5, tipo: 'recebida', produto_codigo: 'AGUA', produto_nome: 'Água', quantidade: 20 }
  ],
  produtos: [{ codigo: 'ESP', nome: 'Espeto' }, { codigo: 'REF', nome: 'Refri' }]
};
let semTabela = false;
const sb = { from: tb => { const f = []; const q = {
  select() { return q; }, in(k, v) { f.push(r => v.includes(r[k])); return q; }, eq(k, v) { f.push(r => r[k] === v); return q; },
  order() { return q; }, limit() { return q; },
  then(res) { if (tb === 'caixa_fichas' && semTabela) return res({ data: null, error: { message: 'relation does not exist' } }); return res({ data: (T[tb] || []).filter(r => f.every(x => x(r))), error: null }); } }; return q; } };
(async () => {
  let r = await produtosDaSessao(sb, { id: 5 }, [{ id: 10 }, { id: 11 }]);
  const esp = r.produtos.find(p => p.codigo === 'ESP'), ref = r.produtos.find(p => p.codigo === 'REF'), ag = r.produtos.find(p => p.codigo === 'AGUA');
  t('vendidas por produto', esp.vendidas === 5 && ref.vendidas === 2);
  t('valor por produto', esp.valor === 75 && ref.valor === 12);
  t('entregues no caixa (não conta o que saiu na Retirada)', esp.entregues_caixa === 4 && ref.entregues_caixa === 1);
  t('pendentes', ref.pendentes === 1 && esp.pendentes === 0);
  t('recebidas somam abertura + reforço', esp.recebidas === 60);
  t('sobra esperada = recebidas − entregues no caixa', esp.sobra_esperada === 56 && ag.sobra_esperada === 20);
  t('produto só recebido (sem venda) aparece', ag && ag.vendidas === 0);
  t('sem contagem: diferença vazia', esp.diferenca === null && r.fichas.sobra_contada === false && r.fichas.recebidas_informadas === true);
  T.caixa_fichas.push({ sessao_id: 5, tipo: 'sobra', produto_codigo: 'ESP', quantidade: 55 }, { sessao_id: 5, tipo: 'sobra', produto_codigo: 'AGUA', quantidade: 20 });
  r = await produtosDaSessao(sb, { id: 5 }, [{ id: 10 }, { id: 11 }]);
  t('contou: falta 1 espeto', r.produtos.find(p => p.codigo === 'ESP').diferenca === -1);
  t('contou: água bateu', r.produtos.find(p => p.codigo === 'AGUA').diferenca === 0);
  t('refri sem ficha recebida nem contada: fora da conferência', r.produtos.find(p => p.codigo === 'REF').diferenca === null && r.produtos.find(p => p.codigo === 'REF').controlado === false);
  T.caixa_sem_ficha = [{ sessao_id: 5, produto_codigo: 'REF', produto_nome: 'Refri', quantidade: 1 }];
  r = await produtosDaSessao(sb, { id: 5 }, [{ id: 10 }, { id: 11 }]);
  t('vendas sem ficha aparecem no relatório', r.produtos.find(p => p.codigo === 'REF').sem_ficha === 1 && r.produtos.find(p => p.codigo === 'ESP').sem_ficha === 0);
  t('saldo de fichas = recebidas − entregues (nunca negativo)', r.produtos.find(p => p.codigo === 'ESP').saldo === 56 && r.produtos.find(p => p.codigo === 'REF').saldo === 0);
  semTabela = true;
  r = await produtosDaSessao(sb, { id: 5 }, [{ id: 10 }]);
  t('sem o SQL: continua funcionando, avisa', r.fichas.ativas === false && r.produtos.length === 2);
  const f = await lerFichasInformadas(sb, [{ codigo: 'ESP', quantidade: '12' }, { codigo: 'XXX', quantidade: 3 }, { codigo: 'REF', quantidade: -1 }]);
  t('lê só produtos que existem e quantidades válidas', f.length === 1 && f[0].quantidade === 12 && f[0].nome === 'Espeto');
  console.log(`\n${ok} ok, ${fal} falhas`); process.exit(fal ? 1 : 0);
})();
