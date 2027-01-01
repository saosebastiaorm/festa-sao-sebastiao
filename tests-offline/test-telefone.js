/* Telefone com DDD (compras do site). Rode: node tests-offline/test-telefone.js */
const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const ini = src.indexOf('function limparTelefone'), fim = src.indexOf('const ERRO_TELEFONE');
const { telefoneComDDD } = new Function(src.slice(ini, fim) + '; return { telefoneComDDD };')();
let ok = 0, f = 0; const t = (n, c) => { c ? ok++ : f++; console.log((c ? 'ok   ' : 'FALHA ') + n); };
t('(69) 98429-7818 aceito', telefoneComDDD('(69) 98429-7818') === '69984297818');
t('sem DDD (984297818) recusado', telefoneComDDD('984297818') === null);
t('sem DDD e sem 9 (84297818) recusado', telefoneComDDD('84297818') === null);
t('+55 69 98429-7818 aceito sem o 55', telefoneComDDD('+55 69 98429-7818') === '69984297818');
t('DDD 44 e 46 aceitos', telefoneComDDD('44999990000') === '44999990000' && telefoneComDDD('46 99923-2807') === '46999232807');
t('fixo com DDD (10 números) aceito', telefoneComDDD('69 3442-1234') === '6934421234');
t('DDD que não existe (20) recusado', telefoneComDDD('20999990000') === null);
t('11 números sem o 9 na frente recusado', telefoneComDDD('69884297818') === null);
t('vazio recusado', telefoneComDDD('') === null);
console.log(`\n${ok} ok, ${f} falha(s)`); process.exit(f ? 1 : 0);
