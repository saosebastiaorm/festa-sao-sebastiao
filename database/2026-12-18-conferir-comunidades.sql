-- =====================================================================
-- 2026-12-18 — CONFERÊNCIA (só lê, não muda nada)
-- Mostra cada comunidade da paróquia, quem é o responsável, o plano
-- usado na entrega dos blocos e se ela aparece certinho na tela
-- Contatos WhatsApp como "Comunidade da paróquia".
-- Linhas com ✅ estão certas; as outras dizem o que está errado.
-- =====================================================================
with ent as (
  select responsavel_id, string_agg(distinct plano_nome, ', ') as planos
    from public.blocos_entregas
   where status <> 'cancelada'
   group by responsavel_id
), resp as (
  select r.*,
         regexp_replace(regexp_replace(coalesce(r.telefone, ''), '\D', '', 'g'), '^55(?=[0-9]{10,11}$)', '') as dig
    from public.blocos_responsaveis r
), fone as (
  select resp.*,
         case when dig ~ '^[0-9]{2}9[0-9]{8}$' then dig
              when dig ~ '^[0-9]{2}[6-9][0-9]{7}$' then substr(dig, 1, 2) || '9' || substr(dig, 3)
         end as cel
    from resp
), lista as (
  select c.ordem, c.nome as comunidade, f.id as resp_id, f.nome as responsavel, f.telefone, e.planos,
         f.cel, count(*) over (partition by f.cel) as mesmo_fone
    from public.blocos_comunidades c
    left join fone f on f.comunidade_id = c.id
                     or (f.comunidade_id is null and lower(trim(f.comunidade)) = lower(trim(c.nome)))
    left join ent e on e.responsavel_id = f.id
   where c.ativa
)
select ordem, comunidade, responsavel, telefone, planos,
       case
         when resp_id is null then '❌ Nenhum responsável ligado a esta comunidade'
         when planos is null then '⚠️ Sem bloco no momento'
         when planos not ilike '%comunidade da par%' then '⚠️ Blocos entregues em outro plano: ' || planos
         when cel is null then '⚠️ Telefone vazio ou inválido (não aparece em Contatos)'
         when mesmo_fone > 1 then '⚠️ Mesmo telefone de outro responsável (conta como 1 só)'
         else '✅ Certo'
       end as situacao
  from lista
 order by (case when resp_id is not null and planos ilike '%comunidade da par%' and cel is not null and mesmo_fone = 1 then 1 else 0 end),
          ordem, responsavel;
