/* Conferir cartela no celular (/cartelas/conferir). Rode: node tests-offline/test-conferir.js */
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const bloco = src.slice(src.indexOf('function cartelaParaConferir'), src.indexOf('const codigoBonusValido'));
let ok = 0, fal = 0; const t = (n, c) => { c ? ok++ : fal++; console.log((c ? 'ok   ' : 'FALHA ') + n); };
const G = [2,8,11,14,15,18,20,22,23,30,34,35,40,43,51,53,56,59,60,67,70,71,73,74];
const T = { cartelas: [
  { id: 1, tipo: 'digital', status: 'pago', numero_chance1: '44003-50', numero_chance2: '49003-23', grade_chance1: G, grade_chance2: G, nome_comprador: 'Maria da Silva', cpf_comprador: '52998224725', whatsapp_comprador: '69999990000' },
  { id: 2, tipo: 'digital', status: 'pago', numero_chance1: '44004-11', numero_chance2: '49004-22', grade_chance1: G, grade_chance2: G, nome_comprador: 'Maria da Silva', cpf_comprador: '52998224725', whatsapp_comprador: '6999990000' },
  { id: 3, tipo: 'digital', status: 'pendente', numero_chance1: '44005-11', grade_chance1: G, grade_chance2: G, nome_comprador: 'Maria', cpf_comprador: '52998224725', whatsapp_comprador: '69999990000' },
  { id: 4, tipo: 'fisica', status: 'pago', numero_chance1: '24194-68', nome_comprador: 'Maria', cpf_comprador: '52998224725', whatsapp_comprador: '69999990000' },
  { id: 5, tipo: 'digital', status: 'pago', numero_chance1: '44006-33', numero_chance2: '49006-44', grade_chance1: G, grade_chance2: G, nome_comprador: 'João Souza', cpf_comprador: '11144477735', whatsapp_comprador: '69988887777' } ] };
const sb = { from: tb => { const f = []; const q = { select() { return q; }, eq(k, v) { f.push(r => r[k] === v); return q; }, order() { return q; }, limit() { return q; },
  or(s) { const vs = [...s.matchAll(/(\w+)\.(eq|like)\.([^,]+)/g)].map(m => [m[1], m[2], m[3]]); f.push(r => vs.some(([k, op, v]) => op === 'eq' ? r[k] === v : String(r[k] || '').startsWith(v.replace('%', '')))); return q; },
  then(res) { return res({ data: T[tb].filter(r => f.every(x => x(r))), error: null }); } }; return q; } };
const rotas = {}; const app = { get: (p, l, h) => rotas['GET ' + p] = h, post: (p, l, h) => rotas['POST ' + p] = h };
new Function('app', 'supabase', 'limitadorConferir', 'limparCPF', 'limparTelefone', 'validarCPF', 'console', bloco)(app, sb, null,
  c => String(c || '').replace(/\D/g, ''), c => String(c || '').replace(/\D/g, ''), c => c.length === 11 && c !== '00000000000', { log() {}, error() {} });
async function chama(body) { let st = 200, out; const res = { status(c) { st = c; return res; }, json(o) { out = o; return res; } }; await rotas['POST /cartelas/conferir']({ body }, res); return { st, ...out }; }
(async () => {
  let r = await chama({ cpf: '529.982.247-25', telefone: '(69) 99999-0000' });
  t('CPF + telefone: traz as 2 digitais pagas (telefone com ou sem 9)', r.sucesso && r.cartelas.length === 2 && r.cartelas.map(c => c.id).join() === '1,2');
  t('avisa que tem 1 física (que não aparece)', r.fisicas === 1);
  t('não devolve CPF, WhatsApp nem nome completo', !JSON.stringify(r).includes('52998224725') && !JSON.stringify(r).includes('99990000') && r.cartelas[0].dono === 'Maria');
  t('devolve os 24 números de cada chance', r.cartelas[0].grade_chance1.length === 24 && r.cartelas[0].grade_chance2.length === 24);
  r = await chama({ cpf: '529.982.247-25', telefone: '69 98888-1111' });
  t('telefone errado: não acha e avisa que o telefone não confere', r.st === 404 && /telefone não é igual/.test(r.erro));
  r = await chama({ cpf: '123', telefone: '69999990000' });
  t('CPF inválido: recusa', r.st === 400);
  r = await chama({ numero: '44006-33', cpf4: '7735' });
  t('acrescentar por número + 4 do CPF', r.sucesso && r.cartelas[0].id === 5 && r.cartelas[0].dono === 'João');
  r = await chama({ numero: '4900644', cpf4: '7735' });
  t('aceita o número da 2ª chance e sem traço', r.sucesso && r.cartelas[0].id === 5);
  r = await chama({ numero: '44006', cpf4: '7735' });
  t('aceita só os 5 primeiros números', r.sucesso && r.cartelas[0].id === 5);
  r = await chama({ numero: '689698', cpf4: '7735' });
  t('6 números: pede o número certo com exemplo', r.st === 400 && /44003-50/.test(r.erro));
  r = await chama({ numero: '44006-33', cpf4: '0000' });
  t('4 do CPF errado: não acha', r.st === 404);
  r = await chama({ numero: '44005-11', cpf4: '4725' });
  t('cartela não paga: não acha', r.st === 404);
  r = await chama({ numero: '24194-68', cpf4: '4725' });
  t('física: avisa para conferir no papel', r.st === 400 && /física/.test(r.erro));
  r = await chama({ numero: '1,numero_chance1.neq.x', cpf4: '4725' });
  t('número estranho: recusa (sem mexer no filtro)', r.st === 400);
  console.log(`\n${ok} ok, ${fal} falha(s)`); process.exit(fal ? 1 : 0);
})();
