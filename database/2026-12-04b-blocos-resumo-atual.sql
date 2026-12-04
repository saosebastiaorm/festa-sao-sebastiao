-- =====================================================================
-- FPSS 2027 — Lista de blocos mostra só quem está com o bloco AGORA
-- Data: 2026-12-04 — pode rodar mais de uma vez sem estragar.
--
-- Antes: as colunas Responsável, Comunidade, Distribuidor, Lançador e Plano
-- juntavam TODAS as entregas já feitas do bloco (menos as canceladas).
-- Ex.: bloco que voltou da Ivanete e foi entregue ao Wellington aparecia
-- com os dois nomes. Agora vêm só das entregas que estão com as cartelas
-- hoje. O histórico completo continua em Blocos → Localizar bloco.
-- Mesmas colunas, mesma ordem: nada mais no sistema muda.
-- =====================================================================
create or replace view public.blocos_resumo_bloco as
select b.id, b.sequencial, b.numero_inicial, b.numero_final, b.quantidade,
  count(*) filter (where c.status = 'estoque')         as estoque,
  count(*) filter (where c.status = 'com_responsavel') as com_responsavel,
  count(*) filter (where c.status = 'vendida')         as vendidas,
  count(*) filter (where c.status = 'devolvida')       as devolvidas,
  (select string_agg(distinct r.nome, ', ')
     from public.blocos_entregas e join public.blocos_responsaveis r on r.id = e.responsavel_id
    where e.status <> 'cancelada'
      and e.id in (select c2.entrega_id from public.blocos_cartelas c2 where c2.bloco_id = b.id and c2.entrega_id is not null)) as responsaveis,
  (select string_agg(distinct r.comunidade, ', ')
     from public.blocos_entregas e join public.blocos_responsaveis r on r.id = e.responsavel_id
    where e.status <> 'cancelada' and nullif(trim(r.comunidade), '') is not null
      and e.id in (select c2.entrega_id from public.blocos_cartelas c2 where c2.bloco_id = b.id and c2.entrega_id is not null)) as comunidades,
  (select string_agg(distinct e.distribuidor_nome, ', ')
     from public.blocos_entregas e
    where e.status <> 'cancelada' and nullif(trim(e.distribuidor_nome), '') is not null
      and e.id in (select c2.entrega_id from public.blocos_cartelas c2 where c2.bloco_id = b.id and c2.entrega_id is not null)) as distribuidores,
  (select string_agg(distinct e.lancador_nome, ', ')
     from public.blocos_entregas e
    where e.status <> 'cancelada' and nullif(trim(e.lancador_nome), '') is not null
      and e.id in (select c2.entrega_id from public.blocos_cartelas c2 where c2.bloco_id = b.id and c2.entrega_id is not null)) as lancadores,
  (select string_agg(distinct e.plano_nome, ', ')
     from public.blocos_entregas e
    where e.status <> 'cancelada'
      and e.id in (select c2.entrega_id from public.blocos_cartelas c2 where c2.bloco_id = b.id and c2.entrega_id is not null)) as planos
from public.blocos b join public.blocos_cartelas c on c.bloco_id = b.id
group by b.id, b.sequencial, b.numero_inicial, b.numero_final, b.quantidade;

notify pgrst, 'reload schema';

select 'Lista de blocos mostra só quem está com o bloco agora' as resultado;
