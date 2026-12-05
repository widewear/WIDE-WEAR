-- Finanzas y visitas.
--   products.cost  costo de proveedor por prenda, para calcular la ganancia de cada venta.
--   expenses       gastos del negocio: compras de mercadería, publicidad y otros.
--   visits         una fila por página vista en la tienda. No guarda IP ni datos personales:
--                  el visitante es un código al azar que el navegador renueva cada día.
--   ww_visit_stats resumen de visitas de los últimos N días para el panel.
-- Las tres tablas las usa solo la Edge Function ww-api (clave de servicio): RLS activado, sin políticas.
--
-- Para revertir:
--   drop function public.ww_visit_stats(int); drop table public.visits; drop table public.expenses;
--   alter table public.products drop column cost;

alter table public.products add column if not exists cost integer check (cost is null or cost >= 0);

create table if not exists public.expenses (
  id          uuid primary key default gen_random_uuid(),
  spent_on    date not null default ((now() at time zone 'America/Argentina/Buenos_Aires')::date),
  category    text not null check (category in ('mercaderia', 'publicidad', 'envios', 'packaging', 'comisiones', 'otros')),
  description text not null default '',
  amount      integer not null check (amount > 0),
  created_at  timestamptz not null default now()
);
alter table public.expenses enable row level security;
revoke all on public.expenses from anon, authenticated;
grant select, insert, delete on public.expenses to service_role;

create table if not exists public.visits (
  id       uuid primary key default gen_random_uuid(),
  at       timestamptz not null default now(),
  day      date not null default ((now() at time zone 'America/Argentina/Buenos_Aires')::date),
  visitor  text not null,
  page     text not null,
  slug     text,
  referrer text not null default '',
  device   text not null default ''
);
create index if not exists visits_day_idx on public.visits (day);
alter table public.visits enable row level security;
revoke all on public.visits from anon, authenticated;
grant select, insert on public.visits to service_role;

create or replace function public.ww_visit_stats(p_days int)
returns jsonb
language sql
stable
set search_path to ''
as $$
  with bounds as (
    select (now() at time zone 'America/Argentina/Buenos_Aires')::date as today,
           (now() at time zone 'America/Argentina/Buenos_Aires')::date - (greatest(1, least(p_days, 366)) - 1) as first_day
  ),
  v as (select * from public.visits, bounds where day between first_day and today),
  per_day as (
    select d::date as day, count(distinct v.visitor) as visitors, count(v.id) as views
    from bounds, generate_series(first_day, today, interval '1 day') d
    left join v on v.day = d::date
    group by 1
  ),
  people as (                                   -- un visitante por día: qué llegó a hacer
    select day, visitor,
           bool_or(page = 'producto') as saw_product,
           bool_or(page = 'carrito')  as added,
           bool_or(page = 'checkout') as checkout
    from v group by 1, 2
  ),
  made as (
    select count(*) as n from public.orders o, bounds
    where (o.created_at at time zone 'America/Argentina/Buenos_Aires')::date between first_day and today
      and coalesce(o.payment->>'mp_mode', case when (o.payment->>'mp_test')::boolean then 'test' end, '') <> 'test'
  )
  select jsonb_build_object(
    'days', (select coalesce(jsonb_agg(jsonb_build_object('day', day, 'visitors', visitors, 'views', views) order by day), '[]'::jsonb) from per_day),
    'visitors', (select count(*) from people),
    'views', (select count(*) from v),
    'today', (select count(*) from people, bounds where people.day = bounds.today),
    'funnel', jsonb_build_object(
      'visitors', (select count(*) from people),
      'product',  (select count(*) from people where saw_product),
      'cart',     (select count(*) from people where added),
      'checkout', (select count(*) from people where checkout),
      'orders',   (select n from made)),
    'products', (select coalesce(jsonb_agg(x order by (x->>'views')::int desc), '[]'::jsonb) from (
        select jsonb_build_object('slug', slug, 'views', count(*), 'visitors', count(distinct (day, visitor))) x
        from v where page = 'producto' and slug is not null group by slug order by count(*) desc limit 12) t),
    'referrers', (select coalesce(jsonb_agg(x order by (x->>'visitors')::int desc), '[]'::jsonb) from (
        select jsonb_build_object('referrer', referrer, 'visitors', count(distinct (day, visitor))) x
        from v group by referrer order by count(distinct (day, visitor)) desc limit 10) t),
    'devices', (select coalesce(jsonb_agg(x order by (x->>'visitors')::int desc), '[]'::jsonb) from (
        select jsonb_build_object('device', device, 'visitors', count(distinct (day, visitor))) x
        from v group by device) t)
  );
$$;
revoke all on function public.ww_visit_stats(int) from public, anon, authenticated;
grant execute on function public.ww_visit_stats(int) to service_role;
