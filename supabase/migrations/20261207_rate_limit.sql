-- Límite de pedidos y de visitas por persona, para frenar el envío masivo.
--   rate_hits     una fila por intento. La clave es una huella del IP que cambia cada día:
--                 no permite saber el IP ni seguir a alguien de un día al otro.
--   ww_rate_hit   cuenta los intentos recientes de una clave; si hay lugar anota uno más y devuelve true.
-- Solo los usa la Edge Function ww-api (clave de servicio).
--
-- Para revertir: drop function public.ww_rate_hit(text, text, int, int); drop table public.rate_hits;

create table if not exists public.rate_hits (
  bucket text not null,
  key    text not null,
  at     timestamptz not null default now()
);
create index if not exists rate_hits_lookup_idx on public.rate_hits (bucket, key, at);
create index if not exists rate_hits_at_idx on public.rate_hits (at);
alter table public.rate_hits enable row level security;
revoke all on public.rate_hits from anon, authenticated;
grant select, insert, delete on public.rate_hits to service_role;

create or replace function public.ww_rate_hit(p_bucket text, p_key text, p_limit int, p_seconds int)
returns boolean
language plpgsql
set search_path to ''
as $$
declare
  v_count int;
begin
  delete from public.rate_hits where at < now() - interval '2 days';
  select count(*) into v_count from public.rate_hits
   where bucket = p_bucket and key = p_key and at > now() - make_interval(secs => p_seconds);
  if v_count >= p_limit then
    return false;
  end if;
  insert into public.rate_hits (bucket, key) values (p_bucket, p_key);
  return true;
end;
$$;
revoke all on function public.ww_rate_hit(text, text, int, int) from public, anon, authenticated;
grant execute on function public.ww_rate_hit(text, text, int, int) to service_role;
