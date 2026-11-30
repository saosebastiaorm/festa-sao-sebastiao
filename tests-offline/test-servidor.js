const express=require('express');const crypto=require('crypto');
const {registrarRotasSync}=require('../src/sync/sync.js');const {criarMock}=require('./mock-supabase.js');
const sb=criarMock();
const banco={vendas:[]}; /* simula a tabela real de vendas do caixa */
const handlers={
  venda_caixa:{permissao:'caixa',
    validar:p=>Array.isArray(p.itens)&&p.itens.length?null:'Venda sem itens.',
    aplicar:async(op)=>{
      if(banco.vendas.some(v=>v.op_id===op.op_id)) return {resultado:{venda_id:banco.vendas.find(v=>v.op_id===op.op_id).id}}; /* idempotente também no handler */
      const total=op.payload.itens.reduce((s,i)=>s+i.qtd*2000,0); /* servidor recalcula preço */
      if(op.payload.itens.some(i=>i.produto==='esgotado')){ const e=new Error('x'); e.recusada=false; banco.vendas.push({id:banco.vendas.length+1,op_id:op.op_id,total}); return {status:'conflito',resultado:{total},aviso:'Estoque insuficiente (venda já entregue).'}; }
      if(op.payload.itens.some(i=>i.produto==='proibido')){ throw Object.assign(new Error('Produto inativo.'),{recusada:true}); }
      if(op.payload.itens.some(i=>i.produto==='quebra')){ throw new Error('banco caiu'); }
      const id=banco.vendas.length+1; banco.vendas.push({id,op_id:op.op_id,total}); return {resultado:{venda_id:id,total}};
    }}};
const provedores={produtos:{permissao:'caixa',ler:async(c)=>({dados:[{id:1,nome:'Espeto',preco:20}],cursor:(c||0)+1})}};
const app=express();app.use(express.json());
const exigir=(...pags)=>(req,res,next)=>{ const u=req.headers['x-user']; if(!u) return res.status(401).json({sucesso:false}); req.nomeUsuario=u; req.paginasUsuario=(req.headers['x-pags']||'').split(',').filter(Boolean); req.usuarioAdmin={id:u}; next(); };
registrarRotasSync(app,{supabase:sb,exigirPagina:exigir,criarLimitador:()=>(q,s,n)=>n(),handlers,provedores});
const srv=app.listen(0);const base='http://127.0.0.1:'+srv.address().port;
let ok=0,falhas=0;const t=(n,c)=>{ if(c){ok++;console.log('ok  ',n);} else {falhas++;console.log('FALHA',n);} };
const post=(u,b,h={})=>fetch(base+u,{method:'POST',headers:{'content-type':'application/json','x-user':'Maria','x-pags':'caixa',...h},body:JSON.stringify(b)}).then(async r=>({s:r.status,j:await r.json()}));
const get=(u,h={})=>fetch(base+u,{headers:{'x-user':'Maria','x-pags':'caixa',...h}}).then(async r=>({s:r.status,j:await r.json()}));
const uuid=()=>crypto.randomUUID();
(async()=>{
  const ap={id:uuid(),nome:'Caixa 1',versao_app:'3'};
  const op=(tipo,payload,id=uuid())=>({op_id:id,tipo,payload,usuario_id:'Maria',criado_em:new Date().toISOString()});
  /* 1 idempotência */
  const o1=op('venda_caixa',{itens:[{produto:'espeto',qtd:2}]});
  let ultimo;for(let i=0;i<5;i++) ultimo=await post('/sync/push',{aparelho:ap,operacoes:[o1]});
  t('mesma op 5x => 1 venda',banco.vendas.length===1&&sb.T.sync_operacoes.length===1&&ultimo.j.resultados[0].status==='aplicada');
  t('preço recalculado no servidor',ultimo.j.resultados[0].resultado.total===4000);
  /* 2 conflito de estoque */
  const r2=await post('/sync/push',{aparelho:ap,operacoes:[op('venda_caixa',{itens:[{produto:'esgotado',qtd:1}]})]});
  t('estoque esgotado => aceita e marca conflito',r2.j.resultados[0].status==='conflito'&&/Estoque/.test(r2.j.resultados[0].aviso));
  /* 3 recusa de negócio */
  const r3=await post('/sync/push',{aparelho:ap,operacoes:[op('venda_caixa',{itens:[{produto:'proibido',qtd:1}]})]});
  t('produto inativo => recusada com motivo',r3.j.resultados[0].status==='recusada'&&/inativo/.test(r3.j.resultados[0].erro));
  /* 4 erro inesperado não vira final e pode tentar de novo */
  const idq=uuid();const r4=await post('/sync/push',{aparelho:ap,operacoes:[op('venda_caixa',{itens:[{produto:'quebra',qtd:1}]},idq)]});
  t('erro inesperado => erro_temporario',r4.j.resultados[0].status==='erro_temporario');
  const linha=sb.T.sync_operacoes.find(r=>r.op_id===idq);
  t('erro inesperado fica "recebida" (reaplicável)',linha&&linha.status==='recebida');
  linha.recebido_em=new Date(Date.now()-120000).toISOString();
  const r4b=await post('/sync/push',{aparelho:ap,operacoes:[op('venda_caixa',{itens:[{produto:'espeto',qtd:1}]},idq)]});
  t('"recebida" antiga é reaplicada',r4b.j.resultados[0].status==='aplicada');
  /* 5 sem permissão */
  const r5=await post('/sync/push',{aparelho:ap,operacoes:[op('venda_caixa',{itens:[{produto:'espeto',qtd:1}]})]},{'x-pags':'blocos'});
  t('sem permissão => recusada',r5.j.resultados[0].status==='recusada');
  const r5b=await post('/sync/push',{aparelho:ap,operacoes:[]},{'x-user':''}); t('sem login => 401',r5b.s===401);
  /* 5c usuário diferente */
  const r5c=await post('/sync/push',{aparelho:ap,operacoes:[{...op('venda_caixa',{itens:[{produto:'espeto',qtd:1}]}),usuario_id:'Joao'}]});
  t('operação de outro usuário => recusada',r5c.j.resultados[0].status==='recusada'&&/outro usuário/.test(r5c.j.resultados[0].erro));
  /* 6 validações */
  const r6=await post('/sync/push',{aparelho:ap,operacoes:[{op_id:'abc',tipo:'venda_caixa',usuario_id:'Maria',payload:{itens:[1]}},op('desconhecido',{a:1}),op('venda_caixa',{itens:[]}),op('venda_caixa',{itens:[{produto:'x',qtd:1}],lixo:'a'.repeat(30000)})]});
  t('op_id inválido / tipo desconhecido / sem itens / grande demais => todas recusadas',r6.j.resultados.every(x=>x.status==='recusada'));
  const r6b=await post('/sync/push',{aparelho:ap,operacoes:'x'});t('lote malformado => 400',r6b.s===400);
  const grande=Array.from({length:101},()=>op('venda_caixa',{itens:[{produto:'x',qtd:1}]}));
  const r6c=await post('/sync/push',{aparelho:ap,operacoes:grande});t('lote de 101 => 400',r6c.s===400);
  /* 7 versão mínima / flag */
  sb.T.sync_config.find(r=>r.chave==='versao_minima_app').valor=5; await post('/admin/sync/config',{versao_minima_app:5},{'x-pags':'usuarios'});
  const r7=await post('/sync/push',{aparelho:{...ap,versao_app:'3'},operacoes:[]});t('app antigo => 426',r7.s===426&&r7.j.atualizar);
  await post('/admin/sync/config',{versao_minima_app:0},{'x-pags':'usuarios'});
  await post('/admin/sync/config',{modo_offline:false},{'x-pags':'usuarios'});
  const r7b=await post('/sync/push',{aparelho:ap,operacoes:[]});t('flag desligada => 503',r7b.s===503&&r7b.j.desligado);
  await post('/admin/sync/config',{modo_offline:true},{'x-pags':'usuarios'});
  /* 8 pull */
  const p1=await get('/sync/pull');t('pull devolve produtos + cursor',p1.j.provedores.produtos.dados.length===1&&p1.j.provedores.produtos.cursor===1);
  const p2=await get('/sync/pull?cursor='+encodeURIComponent(JSON.stringify({produtos:1})));t('pull com cursor avança',p2.j.provedores.produtos.cursor===2);
  const p3=await get('/sync/pull',{'x-pags':'retirada'});t('pull respeita permissão do provedor',!p3.j.provedores.produtos);
  /* 9 painel */
  const c=await get('/admin/sync/conflitos',{'x-pags':'caixas'});t('lista conflitos/recusadas',c.j.conflitos.length>=2);
  const pend=await get('/admin/sync/pendencias',{'x-pags':'caixas'});t('resumo por status',pend.j.resumo.aplicada>=1&&pend.j.resumo.conflito>=1);
  const idc=c.j.conflitos[0].op_id;await post(`/admin/sync/conflitos/${idc}/resolver`,{nota:'ok'},{'x-pags':'caixas'});
  const c2=await get('/admin/sync/conflitos',{'x-pags':'caixas'});t('resolvido sai da lista',!c2.j.conflitos.some(x=>x.op_id===idc));
  console.log(`\n${ok} ok, ${falhas} falhas`);srv.close();process.exit(falhas?1:0);
})();
