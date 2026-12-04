-- Guía de talles propia de cada modelo. Vacía (null), el modelo usa la guía general de site_settings.
-- Para revertir: alter table public.products drop column size_guide;

alter table public.products add column if not exists size_guide jsonb;
