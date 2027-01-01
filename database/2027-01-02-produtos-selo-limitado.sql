-- Produtos: selo "⚡ QUANTIDADE LIMITADA" no site, marcado no cadastro (sem precisar de lote).
-- Pode rodar de novo sem estragar nada.
alter table public.produtos add column if not exists selo_limitado boolean not null default false;
notify pgrst, 'reload schema';
select count(*) filter (where selo_limitado) as com_selo, count(*) as produtos from public.produtos;
