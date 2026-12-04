-- Contenido y precios editables desde el panel, y slug propio en cada producto.
-- Es aditiva: no borra ni cambia datos existentes salvo completar products.slug donde estaba vacío.
--
-- Para revertir:
--   drop table public.site_settings;
--   drop index public.products_slug_key;
--   update public.products set slug = null where sku in ('WW001','WW002','WW003','WW004','WW005');

create table if not exists public.site_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.site_settings enable row level security;
revoke all on public.site_settings from anon, authenticated;
grant all on public.site_settings to service_role;

-- Los cinco modelos originales tomaban el slug de catalog.json; ahora vive en la base.
update public.products set slug = lower(name) where slug is null;
create unique index if not exists products_slug_key on public.products (slug);

insert into public.site_settings (key, value) values
('pricing', '{"list":39900,"promoPercent":15,"promoMethods":["efectivo","transferencia"],"maxPerLine":10,"promoActive":true}'::jsonb),
('content', '{
  "banner": "HASTA 15% OFF + ENVÍO GRATIS",
  "promoSpecial": "Precio especial de lanzamiento",
  "heroImage": "",
  "envioGratis": false,
  "retiroNote": "",
  "envioNote": "",
  "email": "",
  "transferAlias": "widewear.ar",
  "transferTitular": "Ticiana Bacino",
  "info": {
    "envios": "",
    "pagos": "Débito y crédito con link de pago de Mercado Pago, transferencia bancaria y efectivo. Después de hacer tu pedido te escribimos por WhatsApp o Instagram para coordinar el pago y la entrega. 15% OFF pagando en efectivo o transferencia.",
    "cambios": "",
    "devoluciones": ""
  }
}'::jsonb),
('size_guide', '{"note":"","columns":[],"rows":[]}'::jsonb)
on conflict (key) do nothing;
