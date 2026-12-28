-- Cartela bônus FÍSICA do vendedor (28/12/2026). Pode rodar de novo sem estragar.
-- Precisa ter rodado antes o 2026-12-28-cartela-bonus.sql.
-- 1. o link agora pode ser de cartela física (número escolhido pela equipe)
alter table public.cartela_bonus_links add column if not exists tipo text not null default 'digital';
alter table public.cartela_bonus_links add column if not exists cartela_numero text;
create index if not exists cartela_bonus_links_numero_idx on public.cartela_bonus_links (cartela_numero);

-- 2. cartela bônus NÃO conta como "paga no site" no acerto dos blocos
--    (ela é a cartela bônus do vendedor: não entrou dinheiro, então não abate nada)
create or replace function public.fpss_blocos_cartelas_pagas(p_numeros int[])
returns table (numero int, numero_chance1 text, tipo text, nome_comprador text,
               valor_pago numeric, data_pagamento timestamptz, via_pix boolean)
language sql stable as $$
  select (case when c.numero_chance1 ~ '^[0-9]+-[0-9]+$' then split_part(c.numero_chance1, '-', 1)::int end) as numero,
         c.numero_chance1, c.tipo, c.nome_comprador, c.valor_pago, c.data_pagamento,
         (c.pix_id is not null) as via_pix
    from public.cartelas c
   where c.status = 'pago'
     and not coalesce(c.bonus, false)
     and (case when c.numero_chance1 ~ '^[0-9]+-[0-9]+$' then split_part(c.numero_chance1, '-', 1)::int end) = any (p_numeros);
$$;

create or replace function public.fpss_blocos_pagas_site()
returns table (numero int, numero_chance1 text, nome_comprador text, valor_pago numeric, via_pix boolean)
language sql stable as $$
  select split_part(c.numero_chance1, '-', 1)::int as numero,
         c.numero_chance1, c.nome_comprador, c.valor_pago, (c.pix_id is not null) as via_pix
    from public.cartelas c
   where c.status = 'pago'
     and not coalesce(c.bonus, false)
     and c.numero_chance1 ~ '^[0-9]+-[0-9]+$';
$$;

grant execute on function public.fpss_blocos_cartelas_pagas(int[]) to service_role;
grant execute on function public.fpss_blocos_pagas_site() to service_role;
notify pgrst, 'reload schema';

-- conferência: as duas colunas devem dar true
select
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'cartela_bonus_links' and column_name = 'tipo') as tipo_ok,
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'cartela_bonus_links' and column_name = 'cartela_numero') as numero_ok;
