-- =====================================================================
-- FPSS 2027 — Caixa: RETIRAR fichas de um caixa (06/12/2026)
-- O administrador pode recolher fichas de um caixa (devolvidas).
-- Novo tipo 'retirada' em caixa_fichas: diminui das fichas recebidas.
-- Pode rodar de novo sem estragar.
-- =====================================================================
alter table public.caixa_fichas drop constraint if exists caixa_fichas_tipo_check;
alter table public.caixa_fichas add constraint caixa_fichas_tipo_check
  check (tipo in ('recebida', 'sobra', 'retirada'));

-- conferência: deve aparecer 'retirada' na lista
select pg_get_constraintdef(oid) as regra
  from pg_constraint where conname = 'caixa_fichas_tipo_check';
