-- Configuración de Mercado Pago editable desde el panel (pestaña "Mercado Pago").
-- Guarda las credenciales de prueba y de producción y el modo activo.
-- Solo la lee la Edge Function ww-api con la clave de servicio: RLS activado y sin políticas,
-- así que ni el navegador ni un usuario con sesión pueden consultarla.
-- Si la tabla está vacía, ww-api usa las variables MP_ACCESS_TOKEN / MP_WEBHOOK_SECRET / MP_MODE.
--
-- Para revertir: drop table public.mp_config;

create table if not exists public.mp_config (
  id           int primary key default 1 check (id = 1),
  mode         text not null default 'test' check (mode in ('off', 'test', 'live')),
  test_token   text,
  test_secret  text,
  test_account text,
  live_token   text,
  live_secret  text,
  live_account text,
  updated_at   timestamptz not null default now()
);

alter table public.mp_config enable row level security;
revoke all on public.mp_config from anon, authenticated;
-- La tabla se crea fuera de los permisos por defecto de Supabase: sin esto ni la clave de servicio la lee.
grant select, insert, update on public.mp_config to service_role;
