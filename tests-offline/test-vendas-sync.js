const {criarSync}=require('../src/vendas/sync-vendas.js');
let ok=0,fal=0;const t=(n,c)=>{ if(c){ok++;console.log('ok  ',n)}else{fal++;console.log('FALHA',n)} };
const db={produtos:[{codigo:'ESPETO',nome:'Espeto',estoque:5}],pedidos:[],entregas:[]};
const supabase={from:(tb)=>{const q={f:{},_cols:null,select(c,o){q._cols=c;q._opt=o;return q},in(k,v){q.f.in=[k,v];return q},eq(k,v){q.f[k]=v;return q},maybeSingle:async()=>({data:tb==='pedidos'?db.pedidos.find(p=>p.codigo_pedido===q.f.codigo_pedido)||null:null}),
  then(res){ if(tb==='produtos') return res({data:db.produtos.filter(p=>q.f.in[1].includes(p.codigo))}); if(tb==='pedido_entregas') return res({count:db.entregas.filter(e=>e.pedido_id===q.f.pedido_id).length}); return res({data:[]}); },
  single:async()=>({data:db.pedidos.find(p=>p.id===q.f.id)})};return q;}};
const helpers={arred:v=>Math.round(Number(v||0)*100)/100,intPos:v=>Math.floor(v),
  montarItensDoCarrinho:async(sb,itens)=>{ if(itens[0].codigo==='INATIVO') return {erro:'Produto indisponível: INATIVO.'}; const q=itens.reduce((s,i)=>s+i.quantidade,0); return {itens:[{produto_codigo:'ESPETO',quantidade:q,preco_unitario:20}],total:q*20,quantidadeTotal:q}; },
  montarPagamentosCaixa:(b,total)=>({pagamentos:[{forma:'dinheiro',valor:total,valor_recebido:total,troco:0}],forma:'dinheiro',valorPix:b.forma_pagamento==='pix'?total:0,valorRecebido:total,troco:0}),
  criarPedidoComItens:async(sb,ped,itens,pre,pag,opId)=>{ const ex=db.pedidos.find(p=>p.sync_op_id===opId); if(ex) return {id:ex.id,codigo_pedido:ex.codigo_pedido,ja_existia:true}; const id=db.pedidos.length+1; db.pedidos.push({id,codigo_pedido:'FPSS-CX-'+id,sync_op_id:opId,...ped}); return {id,codigo_pedido:'FPSS-CX-'+id,ja_existia:false}; },
  marcarPedidoComoPago:async(sb,p)=>p,registrarEntrega:async(sb,p,itens)=>{ if(itens.some(i=>i.quantidade>1)) return {erro:'Quantidade maior que o pendente para X: restam 1.'}; return {resultado:{status_retirada:'retirado'}}; },
  anexarItens:async()=>{},produtoComLotes:p=>p,sessaoAberta:async(uid)=>uid==='sem-caixa'?null:{id:7},
  entregarPorCodigo:async(ped)=>{ db.entregas.push({pedido_id:ped.id}); return {status_retirada:'retirado'}; }};
const {handlers}=criarSync({supabase,lotesProduto:{},helpers});
const req=(id='u1')=>({usuarioAdmin:{id,email:'a@a'},nomeUsuario:'Maria'});
(async()=>{
 const H=handlers.venda_caixa;
 t('valida: Pix offline é bloqueado',/Pix/.test(H.validar({itens:[{}],forma_pagamento:'pix'})));
 t('valida: misto com pix bloqueado',/Pix/.test(H.validar({itens:[{}],forma_pagamento:'misto',pagamentos:[{forma:'pix'}]})));
 t('valida: dinheiro ok',H.validar({itens:[{}],forma_pagamento:'dinheiro'})===null);
 const op={op_id:'11111111-1111-4111-8111-111111111111',criado_em:'2027-01-24T14:00:00Z',payload:{itens:[{codigo:'ESPETO',quantidade:2}],forma_pagamento:'dinheiro',total_aparelho:40}};
 let r=await H.aplicar(op,{req:req()});
 t('venda aplicada: pedido criado, 1 entrega',r.status==='aplicada'&&db.pedidos.length===1&&db.entregas.length===1&&r.resultado.total===40);
 t('data do pagamento = hora da venda no aparelho',db.pedidos[0].data_pagamento==='2027-01-24T14:00:00Z');
 r=await H.aplicar(op,{req:req()});
 t('reaplicar o mesmo op: não cria 2º pedido nem 2ª entrega',db.pedidos.length===1&&db.entregas.length===1&&r.resultado.ja_existia===true);
 const op2={...op,op_id:'22222222-2222-4222-8222-222222222222',payload:{...op.payload,itens:[{codigo:'ESPETO',quantidade:9}],total_aparelho:180}};
 r=await H.aplicar(op2,{req:req()});
 t('estoque insuficiente: aceita e marca conflito',r.status==='conflito'&&/Estoque insuficiente/.test(r.aviso));
 const op3={...op,op_id:'33333333-3333-4333-8333-333333333333',payload:{...op.payload,total_aparelho:35}};
 r=await H.aplicar(op3,{req:req()});
 t('preço diferente do aparelho: conflito com aviso',r.status==='conflito'&&/Preço diferente/.test(r.aviso));
 let err=null;try{await H.aplicar({...op,op_id:'44444444-4444-4444-8444-444444444444'},{req:req('sem-caixa')})}catch(e){err=e}
 t('caixa fechado: recusada',err&&err.recusada&&/não estava aberto/.test(err.message));
 err=null;try{await H.aplicar({...op,op_id:'55555555-5555-4555-8555-555555555555',payload:{...op.payload,itens:[{codigo:'INATIVO',quantidade:1}]}},{req:req()})}catch(e){err=e}
 t('produto inativo: recusada (venda já entregue, registrar manual)',err&&err.recusada);
 const E=handlers.entrega_retirada;
 t('entrega valida código/itens',E.validar({codigo_pedido:'x',itens:[]})!==null&&E.validar({codigo_pedido:'FPSS-2027-CX-000001',itens:[{item_id:1,quantidade:1}]})===null);
 db.pedidos.push({id:50,codigo_pedido:'FPSS-2027-P-000050',status_pagamento:'pago',status_retirada:'retirado'});
 r=await E.aplicar({payload:{codigo_pedido:'FPSS-2027-P-000050',itens:[{item_id:1,quantidade:1}]}},{req:req()});
 t('entrega de pedido já retirado: conflito',r.status==='conflito');
 db.pedidos.push({id:51,codigo_pedido:'FPSS-2027-P-000051',status_pagamento:'pago',status_retirada:'pendente'});
 r=await E.aplicar({payload:{codigo_pedido:'FPSS-2027-P-000051',itens:[{item_id:1,quantidade:2}]}},{req:req()});
 t('entrega maior que o pendente: conflito (não recusa nem entrega em dobro)',r.status==='conflito');
 r=await E.aplicar({payload:{codigo_pedido:'FPSS-2027-P-000051',itens:[{item_id:1,quantidade:1}]}},{req:req()});
 t('entrega normal: aplicada',r.status==='aplicada');
 err=null;try{await E.aplicar({payload:{codigo_pedido:'FPSS-2027-P-999999',itens:[{item_id:1,quantidade:1}]}},{req:req()})}catch(e){err=e}
 t('pedido inexistente: recusada',err&&err.recusada);
 console.log(`\n${ok} ok, ${fal} falhas`);process.exit(fal?1:0);
})();
