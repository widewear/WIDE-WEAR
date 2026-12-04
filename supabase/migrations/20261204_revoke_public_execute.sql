-- Cierra dos funciones que cualquier visitante podía ejecutar con la clave pública.
-- ww_sync_catalog es SECURITY DEFINER: permitía cambiar precios y descripciones sin ser admin.
-- La Edge Function usa service_role, que conserva el permiso.
--
-- Para revertir:
--   grant execute on function public.ww_sync_catalog(jsonb) to public;
--   grant execute on function public.ww_register_purchase(uuid, integer, numeric, text, text) to public;

revoke execute on function public.ww_sync_catalog(jsonb) from public, anon, authenticated;
revoke execute on function public.ww_register_purchase(uuid, integer, numeric, text, text) from public, anon, authenticated;
grant execute on function public.ww_sync_catalog(jsonb) to service_role;
grant execute on function public.ww_register_purchase(uuid, integer, numeric, text, text) to service_role;
