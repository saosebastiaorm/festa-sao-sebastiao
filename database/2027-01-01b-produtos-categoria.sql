-- Produtos: CATEGORIA (agrupa no cadastro, no caixa e no site) e "SÓ NA FESTA"
-- (aparece no site, mas não dá para comprar pelo site; só no caixa, no dia da festa).
-- Pode rodar de novo sem estragar nada.

alter table public.produtos add column if not exists categoria text;
alter table public.produtos add column if not exists so_na_festa boolean not null default false;

-- categorias iniciais (só preenche quem ainda não tem)
update public.produtos set categoria = case
  when codigo in ('CHU') then 'refeicao'
  when codigo in ('PCA','PCC','FAR','PCM') then 'acompanhamentos'
  when codigo in ('SKO','BRA','HEI','MIC','SSA') then 'cervejas'
  when codigo in ('BEB','AMG','AMN','GUA','PEP','SKL','SKU','SOD','MON') then 'bebidas'
  when codigo in ('PFR','PCZ','PFD','PCD','SAL','COX','ENR','ESF','EMP','PQJ','MPZ','CQT','CQE','MHB') then 'salgados'
  when codigo in ('DOC','BCP','BCR','BCV','BNP','BSP','BSV','BMP','BML','BCO','BCI','BCM','PUD','PUI','PDS','DLP','DLE','DAM','PMO','CCD','DOD','BRI','BEI','CUP','BRW','COK','CRR','MOU','MOS','MOV','PAV','SOB') then 'doces'
  when codigo in ('PLE','PFT','PIV','MRN','GEL','IOG','SCO','SPQ','SMD','SGR','SVS','SPT','SPB','SPC','SPM','SPR','ACA','MSH','SUN') then 'sorvetes'
  else 'outros' end
where categoria is null;

-- os 75 produtos do cardápio (2027-01-01) aparecem no site só para ver: compra só na festa
update public.produtos set so_na_festa = true
where ordem >= 300 and codigo in ('GUA','PEP','SKL','SKU','SOD','MON','SKO','BRA','HEI','MIC','SSA','PFR','PCZ','PFD','PCD','SAL','COX','ENR','ESF','EMP','PQJ','MPZ','CQT','CQE','MHB','BCP','BCR','BCV','BNP','BSP','BSV','BMP','BML','BCO','BCI','BCM','PUD','PUI','PDS','DLP','DLE','DAM','PMO','CCD','DOD','BRI','BEI','CUP','BRW','COK','CRR','MOU','MOS','MOV','PAV','SOB','PLE','PFT','PIV','MRN','GEL','IOG','SCO','SPQ','SMD','SGR','SVS','SPT','SPB','SPC','SPM','SPR','ACA','MSH','SUN')
  and so_na_festa = false;

notify pgrst, 'reload schema';

-- conferência
select categoria, count(*) as produtos, count(*) filter (where so_na_festa) as so_na_festa
from public.produtos group by categoria order by categoria;

-- PERÍODO de venda pelo site do produto "só na festa" (datas no horário de Rondônia).
-- Fora do período: aparece no site, mas sem botão de comprar. Sem datas: nunca vende pelo site.
alter table public.produtos add column if not exists venda_inicio date;
alter table public.produtos add column if not exists venda_fim date;
-- padrão dos produtos "só na festa": só no dia da festa (24/01/2027); dá para mudar no cadastro
update public.produtos set venda_inicio = '2027-01-24', venda_fim = '2027-01-24'
where so_na_festa and venda_inicio is null and venda_fim is null;
notify pgrst, 'reload schema';
