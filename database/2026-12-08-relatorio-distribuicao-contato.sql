-- =====================================================================
-- FPSS 2027 — Relatório de distribuição de blocos (08/12/2026)
-- Acrescenta TELEFONE e ENDEREÇO de quem pegou o bloco e aumenta o
-- limite da lista de 3.000 para 20.000 entregas (para exportar tudo).
-- Pode rodar de novo sem estragar. Não mexe em nenhum dado.
-- =====================================================================
create or replace function public.fpss_relatorio_distribuicao(p_de date, p_ate date, p_comunidade text default null,
  p_distribuidor text default null, p_status text default null) returns jsonb
language plpgsql as $$
declare v_lista jsonb; v_dist jsonb; v_tot jsonb; v_n int;
begin
  create temporary table _ent_dist on commit drop as
    select e.id, coalesce(e.entregue_em, e.created_at) as quando, e.status, e.quantidade_entregue as qtd, e.plano_nome,
           e.preco, e.cobra, e.separada, e.distribuidor_id, coalesce(e.distribuidor_nome, '(sem distribuidor)') as distribuidor,
           r.nome as responsavel, r.telefone, r.endereco, coalesce(r.comunidade, '(sem comunidade)') as comunidade,
           b.sequencial, b.numero_inicial, b.numero_final
      from public.blocos_entregas e
      join public.blocos_responsaveis r on r.id = e.responsavel_id
      left join public.blocos b on b.id = e.bloco_id
     where public.fpss_dia(coalesce(e.entregue_em, e.created_at)) between p_de and p_ate
       and (p_comunidade is null or p_comunidade = '' or r.comunidade = p_comunidade)
       and (p_distribuidor is null or p_distribuidor = '' or e.distribuidor_id::text = p_distribuidor)
       and (p_status is null or p_status = '' or e.status = p_status);

  select count(*) into v_n from _ent_dist;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.quando), '[]'::jsonb) into v_lista from (select * from _ent_dist order by quando limit 20000) x;
  select coalesce(jsonb_agg(x order by x.distribuidor), '[]'::jsonb) into v_dist from (
    select distribuidor, count(*) as blocos, sum(qtd) as cartelas,
           count(*) filter (where status = 'cancelada') as cancelados
      from _ent_dist group by distribuidor) x;
  select jsonb_build_object(
    'blocos', count(*) filter (where status <> 'cancelada'),
    'cartelas', coalesce(sum(qtd) filter (where status <> 'cancelada'), 0),
    'cancelados', count(*) filter (where status = 'cancelada'),
    'valor_previsto', coalesce(sum(qtd * preco) filter (where status <> 'cancelada' and cobra), 0)
  ) into v_tot from _ent_dist;
  return jsonb_build_object('de', p_de, 'ate', p_ate, 'lista', v_lista, 'distribuidores', v_dist, 'totais', v_tot,
                            'truncada', v_n > 20000);
end;
$$;
notify pgrst, 'reload schema';

-- conferência: deve aparecer "telefone" e "endereco" (podem estar vazios)
select x -> 'responsavel' as responsavel, x -> 'telefone' as telefone, x -> 'endereco' as endereco
  from jsonb_array_elements(public.fpss_relatorio_distribuicao('2026-01-01', current_date) -> 'lista') x limit 3;
