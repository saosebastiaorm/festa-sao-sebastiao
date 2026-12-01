-- =====================================================================
-- FPSS 2027 — Modo offline para BLOCOS DE CARTELAS (acerto sem internet)
-- Data: 2026-12-01 — rodar DEPOIS do 2026-11-30-sync-offline.sql
-- Seguro para rodar mais de uma vez.
--
-- 1. blocos_acertos.sync_op_id: código único da operação vinda do aparelho.
--    O mesmo acerto reenviado (internet caiu no meio) NUNCA é gravado duas vezes.
-- 2. blocos_entregas.atualizado_em: para o aparelho baixar só o que mudou.
-- 3. fpss_blocos_acertar_op(): acerto + formas de pagamento numa coisa só
--    (tudo ou nada), conferindo o código único.
-- 4. fpss_blocos_pagas_site(): cartelas de bloco que já constam PAGAS no site
--    (cópia no aparelho para abater o "Pix no site" mesmo sem internet).
-- 5. blocos_recibos.sync_op_id + fpss_blocos_entregar_op(): entrega de blocos sem internet.
-- 6. fpss_cartelas_pagas_conferencia(): cartelas pagas para a conferência do sorteio sem internet.
-- =====================================================================

-- 1. código único do acerto
alter table public.blocos_acertos add column if not exists sync_op_id uuid;
create unique index if not exists blocos_acertos_sync_op_uk
  on public.blocos_acertos (sync_op_id) where sync_op_id is not null;

-- 2. quando a entrega mudou pela última vez
alter table public.blocos_entregas add column if not exists atualizado_em timestamptz not null default now();
create index if not exists blocos_entregas_atualizado_idx on public.blocos_entregas (atualizado_em, id);
create index if not exists blocos_cartelas_atualizado_idx on public.blocos_cartelas (atualizado_em, numero);

create or replace function public.fpss_blocos_entrega_mudou()
returns trigger language plpgsql as $$
begin
  new.atualizado_em := now();
  return new;
end;
$$;
drop trigger if exists blocos_entregas_mudou on public.blocos_entregas;
create trigger blocos_entregas_mudou before update on public.blocos_entregas
  for each row execute function public.fpss_blocos_entrega_mudou();

-- 3. acerto com código único + formas de pagamento (tudo na mesma transação)
--    p_pagamentos: [{forma, valor, detalhe}]
create or replace function public.fpss_blocos_acertar_op(
  p_op_id uuid, p_responsavel_id bigint, p_itens jsonb, p_valor_pago numeric, p_observacao text,
  p_lancador_id uuid, p_lancador_nome text, p_pagamentos jsonb
) returns jsonb
language plpgsql as $$
declare v_a public.blocos_acertos%rowtype; v jsonb; v_p jsonb;
begin
  if p_op_id is null then raise exception 'OP_INVALIDA'; end if;
  -- dois envios do mesmo código ao mesmo tempo: o segundo espera o primeiro terminar
  perform pg_advisory_xact_lock(hashtext('blocos_acerto:' || p_op_id::text));

  select * into v_a from public.blocos_acertos where sync_op_id = p_op_id;
  if v_a.id is not null then
    return jsonb_build_object('acerto_id', v_a.id, 'vendidas', v_a.vendidas, 'devolvidas', v_a.devolvidas,
      'valor_bruto', v_a.valor_bruto, 'valor_comissao', v_a.valor_comissao, 'valor_devido', v_a.valor_devido,
      'valor_pago', v_a.valor_pago, 'ja_existia', true);
  end if;

  v := public.fpss_blocos_acertar(p_responsavel_id, p_itens, p_valor_pago, p_observacao, p_lancador_id, p_lancador_nome);
  update public.blocos_acertos set sync_op_id = p_op_id where id = (v->>'acerto_id')::bigint;

  for v_p in select * from jsonb_array_elements(coalesce(p_pagamentos, '[]'::jsonb)) loop
    if coalesce((v_p->>'valor')::numeric, 0) > 0 then
      insert into public.blocos_acerto_pagamentos (acerto_id, forma, valor, detalhe)
      values ((v->>'acerto_id')::bigint, v_p->>'forma', (v_p->>'valor')::numeric,
              case when jsonb_typeof(v_p->'detalhe') = 'object' then v_p->'detalhe' else null end);
    end if;
  end loop;

  return v || jsonb_build_object('ja_existia', false);
end;
$$;

-- 4. cartelas de bloco já pagas no site (todas)
create or replace function public.fpss_blocos_pagas_site()
returns table (numero int, numero_chance1 text, nome_comprador text, valor_pago numeric, via_pix boolean)
language sql stable as $$
  select split_part(c.numero_chance1, '-', 1)::int as numero,
         c.numero_chance1, c.nome_comprador, c.valor_pago, (c.pix_id is not null) as via_pix
    from public.cartelas c
   where c.status = 'pago'
     and c.numero_chance1 ~ '^[0-9]+-[0-9]+$';
$$;

-- 5. ENTREGA de blocos com código único (entrega feita sem internet no dia da festa)
alter table public.blocos_recibos add column if not exists sync_op_id uuid;
create unique index if not exists blocos_recibos_sync_op_uk
  on public.blocos_recibos (sync_op_id) where sync_op_id is not null;

create or replace function public.fpss_blocos_entregar_op(
  p_op_id uuid, p_responsavel jsonb, p_blocos jsonb, p_plano_id bigint, p_assinatura text,
  p_lancador_id uuid, p_lancador_nome text, p_distribuidor_id bigint, p_separada boolean default false
) returns jsonb
language plpgsql as $$
declare v_r public.blocos_recibos%rowtype; v jsonb;
begin
  if p_op_id is null then raise exception 'OP_INVALIDA'; end if;
  perform pg_advisory_xact_lock(hashtext('blocos_entrega:' || p_op_id::text));

  select * into v_r from public.blocos_recibos where sync_op_id = p_op_id;
  if v_r.id is not null then
    return jsonb_build_object('recibo_id', v_r.id, 'responsavel_id', v_r.responsavel_id, 'ja_existia', true,
      'cartelas', (select coalesce(sum(quantidade_entregue), 0) from public.blocos_entregas where recibo_id = v_r.id),
      'entregas', (select coalesce(jsonb_agg(jsonb_build_object('entrega_id', e.id, 'sequencial', b.sequencial,
                     'numero_inicial', b.numero_inicial, 'numero_final', b.numero_final, 'quantidade', e.quantidade_entregue) order by e.id), '[]'::jsonb)
                   from public.blocos_entregas e join public.blocos b on b.id = e.bloco_id where e.recibo_id = v_r.id));
  end if;

  v := public.fpss_blocos_entregar(p_responsavel, p_blocos, p_plano_id, p_assinatura, p_lancador_id, p_lancador_nome, p_distribuidor_id, p_separada);
  update public.blocos_recibos set sync_op_id = p_op_id where id = (v->>'recibo_id')::bigint;
  return v || jsonb_build_object('ja_existia', false);
end;
$$;

-- 6. cartelas PAGAS do site (física e digital) para a conferência do sorteio sem internet
--    (só número, tipo, nome e data — CPF e WhatsApp continuam só com internet)
create or replace function public.fpss_cartelas_pagas_conferencia()
returns table (numero_chance1 text, numero_chance2 text, tipo text, nome_comprador text, data_pagamento timestamptz)
language sql stable as $$
  select c.numero_chance1, c.numero_chance2, c.tipo, c.nome_comprador, c.data_pagamento
    from public.cartelas c
   where c.status = 'pago' and c.numero_chance1 is not null
   order by c.numero_chance1;
$$;

grant execute on function public.fpss_blocos_entregar_op(uuid, jsonb, jsonb, bigint, text, uuid, text, bigint, boolean) to service_role;
grant execute on function public.fpss_cartelas_pagas_conferencia() to service_role;
grant execute on function public.fpss_blocos_acertar_op(uuid, bigint, jsonb, numeric, text, uuid, text, jsonb) to service_role;
grant execute on function public.fpss_blocos_pagas_site() to service_role;
notify pgrst, 'reload schema';

select 'Modo offline de blocos instalado' as resultado;
