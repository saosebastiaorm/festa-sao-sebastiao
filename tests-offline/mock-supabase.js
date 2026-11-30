/* mini Supabase em memória, só o que o sync.js usa */
function criarMock(){
  const T = { sync_operacoes: [], sync_aparelhos: [], sync_config: [{chave:'modo_offline',valor:true},{chave:'versao_minima_app',valor:0}] };
  const pk = { sync_operacoes:'op_id', sync_aparelhos:'id', sync_config:'chave' };
  class Q {
    constructor(t){ this.t=t; this.f=[]; this.op='select'; this.cols=null; this.lim=null; this.ord=null; }
    select(c){ this.cols=c; return this; }
    insert(o){ this.op='insert'; this.o=o; return this; }
    update(o){ this.op='update'; this.o=o; return this; }
    upsert(o){ this.op='upsert'; this.o=Array.isArray(o)?o:[o]; return this; }
    eq(k,v){ this.f.push(r=>r[k]===v); return this; }
    in(k,vs){ this.f.push(r=>vs.includes(r[k])); return this; }
    is(k,v){ this.f.push(r=>(r[k]??null)===v); return this; }
    order(k,{ascending}={}){ this.ord=[k,ascending!==false]; return this; }
    limit(n){ this.lim=n; return this; }
    maybeSingle(){ this.single=true; return this; }
    then(res,rej){ return Promise.resolve(this.run()).then(res,rej); }
    run(){
      const rows=T[this.t], key=pk[this.t];
      if(this.op==='insert'){
        if(this.failInsert) return {error:{code:'XX',message:'x'}};
        if(rows.some(r=>r[key]===this.o[key])) return {error:{code:'23505',message:'duplicate'}};
        rows.push({...this.o}); return {error:null};
      }
      if(this.op==='upsert'){ for(const o of this.o){ const i=rows.findIndex(r=>r[key]===o[key]); if(i>=0) rows[i]={...rows[i],...o}; else rows.push({...o}); } return {error:null}; }
      let sel=rows.filter(r=>this.f.every(fn=>fn(r)));
      if(this.op==='update'){ sel.forEach(r=>Object.assign(r,this.o)); return {error:null}; }
      if(this.ord){ const [k,asc]=this.ord; sel=[...sel].sort((a,b)=>(a[k]>b[k]?1:-1)*(asc?1:-1)); }
      if(this.lim) sel=sel.slice(0,this.lim);
      if(this.single) return {data:sel[0]||null,error:null};
      return {data:sel,error:null};
    }
  }
  return { T, from:t=>new Q(t) };
}
module.exports={criarMock};
