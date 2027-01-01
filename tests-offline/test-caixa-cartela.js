/* Cartela digital vendida no caixa (garçom): dinheiro/cartão, nunca 2x, devolve a cartela se der erro.
   Rode: node tests-offline/test-caixa-cartela.js  (sem internet e sem banco real) */
const { registrarRotasVendas } = require('../src/vendas/vendas.js');
let ok = 0, fal = 0;
const t = (n, c) => { if (c) { ok++; console.log('ok  ', n); } else { fal++; console.log('FALHA', n); } };

const T = {
  caixa_sessoes: [{ id: 5, usuario_id: 'u1', status: 'aberto' }],
  pedidos: [], pedido_itens: [], pedido_pagamentos: [], pedido_entregas: [],
  cartelas: Array.from({ length: 4 }, (_, i) => ({ id: 100 + i, tipo: 'digital', status: 'disponivel', numero_chance1: '9900' + i + '-11', numero_chance2: '9800' + i + '-22', pix_id: null }))
};
let seq = 1, falharPedido = false, semLote = false;
const rpcs = {
  reservar_cartela_digital() {
    const c = T.cartelas.find(x => x.status === 'disponivel');
    if (!c) return { data: null, error: { message: 'NENHUMA_CARTELA_DIGITAL_DISPONIVEL' } };
    c.status = 'pendente'; c.reservado_em = new Date().toISOString(); return { data: { ...c }, error: null };
  },
  fpss_criar_pedido_sync(a) {
    if (falharPedido) return { data: null, error: { message: 'x' } };
    const ja = T.pedidos.find(p => p.sync_op_id === a.p_op_id);
    if (ja) return { data: { id: ja.id, codigo_pedido: ja.codigo_pedido, ja_existia: true }, error: null };
    const id = seq++;
    T.pedidos.push({ id, codigo_pedido: 'FPSS-2027-CX-' + id, sync_op_id: a.p_op_id, estoque_baixado: false, ...a.p_pedido });
    a.p_itens.forEach(i => T.pedido_itens.push({ id: seq++, pedido_id: id, quantidade_entregue: 0, ...i }));
    a.p_pagamentos.forEach(p => T.pedido_pagamentos.push({ id: seq++, pedido_id: id, ...p }));
    return { data: { id, codigo_pedido: 'FPSS-2027-CX-' + id, ja_existia: false }, error: null };
  },
  fpss_baixar_estoque_pedido() { return { data: null, error: null }; },
  fpss_registrar_entrega(a) {
    a.p_itens.forEach(x => { const i = T.pedido_itens.find(y => y.id === x.item_id); i.quantidade_entregue += x.quantidade; T.pedido_entregas.push({ id: seq++, pedido_id: a.p_pedido_id, pedido_item_id: x.item_id, quantidade: x.quantidade, origem: a.p_origem }); });
    return { data: { status_retirada: 'entregue' }, error: null };
  }
};
const sb = {
  rpc: async (nome, a) => rpcs[nome](a),
  from: tb => {
    const f = []; let op = 'select', obj = null, single = false, sel = false;
    const q = {
      select() { sel = true; return q; }, eq(k, v) { f.push(r => r[k] === v); return q; }, in(k, v) { f.push(r => v.includes(r[k])); return q; },
      like(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); f.push(r => re.test(String(r[k] ?? ''))); return q; },
      is(k, v) { f.push(r => (r[k] ?? null) === v); return q; },
      order() { return q; }, limit() { return q; }, maybeSingle() { single = true; return q; }, single() { single = true; return q; },
      update(o) { op = 'update'; obj = o; return q; },
      then(res) {
        const rows = T[tb] || (T[tb] = []);
        let s = rows.filter(r => f.every(x => x(r)));
        if (op === 'update') { s.forEach(r => Object.assign(r, obj)); return res({ data: sel ? s.map(r => ({ ...r })) : null, error: null }); }
        return res(single ? { data: s[0] ? { ...s[0] } : null, error: null } : { data: s.map(r => ({ ...r })), error: null });
      } };
    return q;
  }
};
const geradas = [];
const rotas = {};
const app = { get: (p, ...h) => { rotas['GET ' + p] = h; }, post: (p, ...h) => { rotas['POST ' + p] = h; } };
const passa = (req, res, next) => next();
const cpfOk = '52998224725';
registrarRotasVendas(app, { supabase: sb, criarPix: null, consultarPix: async () => ({}), verificarAdminBackend: passa,
  exigirPagina: () => passa, verificarAcessoRetirada: passa, limitadorOperador: passa, sanitizarTexto: s => s ? String(s).trim() : s, codigoPedidoValido: () => true,
  cartelas: {
    buscarLoteAtivo: async () => semLote ? null : { chave: 'oficial' }, valorDaCompra: async () => 20,
    telefoneComDDD: v => { const d = String(v || '').replace(/\D/g, ''); return d.length === 11 ? d : null; },
    limparCPF: v => String(v || '').replace(/\D/g, ''), validarCPF: v => v === cpfOk, ERRO_TELEFONE: 'Informe o WhatsApp com DDD.',
    gerarImagem: c => geradas.push(c.pix_id)
  } });

async function chamar(rota, { params = {}, body = {}, usuario = 'u1', papel = 'padrao' } = {}) {
  const h = rotas[rota]; if (!h) throw new Error('rota não existe: ' + rota);
  const req = { params, body, usuarioAdmin: { id: usuario, email: 'x@x' }, nomeUsuario: 'Garçom Zé', papelUsuario: papel };
  let saida = null, status = 200;
  const res = { status(c) { status = c; return res; }, json(o) { saida = o; return res; } };
  let i = 0; const next = async () => { const fn = h[i++]; if (fn) await fn(req, res, next); };
  await next();
  return { status, ...saida };
}
const uuid = n => '1111111' + n + '-2222-4333-8444-555555555555';
const base = (extra = {}) => ({ op_id: uuid(1), nome: 'Maria Souza', cpf: '529.982.247-25', telefone: '(69) 99999-1234', vai_na_festa: 'sim', quantidade: 2, forma_pagamento: 'dinheiro', valor_recebido: 50, ...extra });

(async () => {
  let r = await chamar('POST /caixa/cartela', { body: base({ cpf: '111' }) });
  t('CPF inválido recusado', r.status === 400 && /CPF/.test(r.erro));
  r = await chamar('POST /caixa/cartela', { body: base({ telefone: '9999-1234' }) });
  t('telefone sem DDD recusado', r.status === 400 && /DDD/.test(r.erro));
  r = await chamar('POST /caixa/cartela', { body: base({ forma_pagamento: 'pix' }) });
  t('Pix recusado (cartela com Pix é no site)', r.status === 400 && /Pix/.test(r.erro) && T.cartelas.every(c => c.status === 'disponivel'));
  r = await chamar('POST /caixa/cartela', { body: base({ valor_recebido: 30 }) });
  t('dinheiro recebido menor que o total recusado', r.status === 400 && T.cartelas.every(c => c.status === 'disponivel'));
  r = await chamar('POST /caixa/cartela', { body: base({ op_id: 'x' }) });
  t('sem código da venda recusado', r.status === 400);
  r = await chamar('POST /caixa/cartela', { body: base(), usuario: 'u2' });
  t('sem caixa aberto recusado', r.status === 400 && /Abra o caixa/.test(r.erro));

  r = await chamar('POST /caixa/cartela', { body: base() });
  t('venda de 2 cartelas em dinheiro', r.sucesso && r.cartelas.length === 2 && r.total === 40 && r.troco === 10);
  const ped = T.pedidos[0];
  t('venda entra no caixa (sessão, pago, origem caixa)', ped && ped.caixa_sessao_id === 5 && ped.status_pagamento === 'pago' && ped.origem === 'caixa' && ped.valor_total === 40);
  t('item CARTELA sem produto, já entregue', T.pedido_itens.length === 1 && T.pedido_itens[0].produto_codigo === 'CARTELA' && T.pedido_itens[0].produto_id === null && T.pedido_itens[0].quantidade_entregue === 2);
  const pagas = T.cartelas.filter(c => c.status === 'pago');
  t('cartelas pagas no nome do comprador', pagas.length === 2 && pagas.every(c => c.nome_comprador === 'Maria Souza' && c.cpf_comprador === cpfOk && c.whatsapp_comprador === '69999991234' && c.valor_pago === 20 && c.vai_na_festa === 'sim'));
  t('pix_id ligado à venda (CX<id>-n)', pagas[0].pix_id === 'CX' + ped.id + '-1' && pagas[1].pix_id === 'CX' + ped.id + '-2');
  t('imagem das cartelas pedida', geradas.length === 2);

  r = await chamar('POST /caixa/cartela', { body: base() });
  t('mesmo código (resposta perdida): não vende de novo', r.sucesso && r.repetida && T.pedidos.length === 1 && T.cartelas.filter(c => c.status === 'pago').length === 2 && r.cartelas.length === 2);

  r = await chamar('GET /caixa/cartela/:id', { params: { id: String(ped.id) } });
  t('consulta a venda: cartelas com número', r.sucesso && r.cartelas[0].numero_cartela === '99000-11');
  T.pedidos[0].vendedor_id = 'u1';
  r = await chamar('GET /caixa/cartela/:id', { params: { id: String(ped.id) }, usuario: 'u9' });
  t('outro operador não vê a venda', r.status === 404);

  r = await chamar('POST /caixa/cartela', { body: base({ op_id: uuid(2), quantidade: 3, forma_pagamento: 'cartao', cartao_tipo: 'debito', valor_recebido: undefined }) });
  t('faltam cartelas: recusa e devolve as separadas', r.status === 409 && /Só há 2/.test(r.erro) && T.cartelas.filter(c => c.status === 'disponivel').length === 2);

  falharPedido = true;
  r = await chamar('POST /caixa/cartela', { body: base({ op_id: uuid(3), quantidade: 1, forma_pagamento: 'cartao', cartao_tipo: 'credito' }) });
  t('erro ao gravar a venda: cartela volta a ficar livre', r.status === 500 && T.cartelas.filter(c => c.status === 'disponivel').length === 2);
  falharPedido = false;

  r = await chamar('POST /caixa/cartela', { body: base({ op_id: uuid(4), quantidade: 1, forma_pagamento: 'cartao', cartao_tipo: 'credito' }) });
  t('venda no cartão de crédito', r.sucesso && r.total === 20 && T.pedido_pagamentos.some(p => p.forma === 'cartao' && p.pedido_id === T.pedidos[1].id));
  r = await chamar('POST /caixa/cartela', { body: base({ op_id: uuid(5), quantidade: 11 }) });
  t('mais de 10 por venda recusado', r.status === 400);
  r = await chamar('GET /caixa/cartela-preco');
  t('preço da cartela para a tela', r.sucesso && r.disponivel && r.preco === 20);
  semLote = true;
  r = await chamar('POST /caixa/cartela', { body: base({ op_id: uuid(6), quantidade: 1 }) });
  t('sem lote digital ativo: avisa', r.status === 503);
  r = await chamar('GET /caixa/cartela-preco');
  t('sem lote: tela avisa indisponível', r.sucesso && r.disponivel === false);

  console.log(`\n${ok} ok, ${fal} falhas`); process.exit(fal ? 1 : 0);
})();
