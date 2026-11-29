-- =====================================================================
-- FPSS 2027 — SINCRONIZAÇÃO / MODO OFFLINE (caixa e retirada)
-- Rodar UMA vez no SQL Editor do Supabase (pode rodar de novo sem problema).
-- Só CRIA tabelas novas. Não altera nenhuma tabela existente.
--   sync_aparelhos   aparelhos que já sincronizaram
--   sync_operacoes   cada operação feita offline (código único = op_id: evita gravar duas vezes)
--   sync_config      interruptores (modo_offline liga/desliga; versao_minima_app)
-- =====================================================================

create table if not exists public.sync_aparelhos (
  id            uuid primary key,
  usuario_id    uuid,
  usuario_nome  text,
  nome          text,
  versao_app    text,
  ultima_vez    timestamptz not null default now(),
  created_at    timestamptz not null default now()
);

create table if not exists public.sync_operacoes (
  op_id                  uuid primary key,
  aparelho_id            uuid,
  usuario_id             uuid,
  usuario_nome           text,
  tipo                   text not null,
  payload                jsonb not null default '{}'::jsonb,
  status                 text not null default 'recebida'
                         check (status in ('recebida','aplicada','conflito','recusada')),
  resultado              jsonb,
  aviso                  text,
  erro                   text,
  criado_no_aparelho_em  timestamptz,
  recebido_em            timestamptz not null default now(),
  aplicado_em            timestamptz,
  revisado_por           text,
  revisado_em            timestamptz,
  nota_revisao           text
);
create index if not exists sync_operacoes_status_idx   on public.sync_operacoes (status, recebido_em desc);
create index if not exists sync_operacoes_aparelho_idx on public.sync_operacoes (aparelho_id, recebido_em desc);
create index if not exists sync_operacoes_tipo_idx     on public.sync_operacoes (tipo, recebido_em desc);

create table if not exists public.sync_config (
  chave       text primary key,
  valor       jsonb not null,
  atualizado_em timestamptz not null default now()
);
-- começa DESLIGADO: ninguém usa o modo offline até a equipe ligar
insert into public.sync_config (chave, valor) values
  ('modo_offline',      'false'::jsonb),
  ('versao_minima_app', '0'::jsonb)
on conflict (chave) do nothing;

-- só o servidor (service_role) acessa
do $$
declare t text;
begin
  foreach t in array array['sync_aparelhos','sync_operacoes','sync_config'] loop
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on public.%I from anon', t); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on public.%I from authenticated', t); end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant all on public.%I to service_role', t); end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

-- =====================================================================
-- IDEMPOTÊNCIA DA VENDA DO CAIXA
-- Coluna NOVA e opcional em pedidos (nenhuma linha atual muda) + função
-- que cria o pedido UMA vez só para cada código de operação (op_id).
-- Se a internet cair depois de gravar, reenviar a venda devolve o pedido
-- que já existe — nunca cria outro.
-- =====================================================================
alter table public.pedidos add column if not exists sync_op_id uuid;
create unique index if not exists pedidos_sync_op_id_uidx on public.pedidos (sync_op_id) where sync_op_id is not null;

create or replace function public.fpss_criar_pedido_sync(p_op_id uuid, p_pedido jsonb, p_itens jsonb, p_prefixo text, p_pagamentos jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
as $$
declare
  v_id bigint;
  v_cod text;
  v_r jsonb;
begin
  select id, codigo_pedido into v_id, v_cod from public.pedidos where sync_op_id = p_op_id;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'codigo_pedido', v_cod, 'ja_existia', true);
  end if;

  v_r := public.fpss_criar_pedido(p_pedido, p_itens, p_prefixo, p_pagamentos);
  update public.pedidos set sync_op_id = p_op_id where id = (v_r->>'id')::bigint;
  return v_r || jsonb_build_object('ja_existia', false);
exception when unique_violation then
  -- dois envios ao mesmo tempo: o outro ganhou; devolve o que ele criou
  select id, codigo_pedido into v_id, v_cod from public.pedidos where sync_op_id = p_op_id;
  return jsonb_build_object('id', v_id, 'codigo_pedido', v_cod, 'ja_existia', true);
end;
$$;

notify pgrst, 'reload schema';
