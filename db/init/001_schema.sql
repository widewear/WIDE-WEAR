-- Esquema de la tienda. Se carga una sola vez, al crear la base.
-- Generado a partir de la base de WIDE WEAR en Supabase (2026-12-21), sin roles ni permisos de Supabase.

create extension if not exists pgcrypto;

create table colors (
  id uuid default gen_random_uuid() not null,
  name text not null,
  hex_code text,
  active boolean default true not null,
  constraint colors_name_key UNIQUE (name),
  constraint colors_pkey PRIMARY KEY (id)
);

create table expenses (
  id uuid default gen_random_uuid() not null,
  spent_on date default ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires'::text))::date not null,
  category text not null,
  description text default ''::text not null,
  amount integer not null,
  created_at timestamp with time zone default now() not null,
  constraint expenses_pkey PRIMARY KEY (id),
  constraint expenses_amount_check CHECK ((amount > 0)),
  constraint expenses_category_check CHECK ((category = ANY (ARRAY['mercaderia'::text, 'publicidad'::text, 'envios'::text, 'packaging'::text, 'comisiones'::text, 'otros'::text])))
);

create table inventory (
  variant_id uuid not null,
  quantity integer default 0 not null,
  minimum_stock integer default 2 not null,
  updated_at timestamp with time zone default now() not null,
  constraint inventory_pkey PRIMARY KEY (variant_id),
  constraint inventory_minimum_stock_check CHECK ((minimum_stock >= 0)),
  constraint inventory_quantity_check CHECK ((quantity >= 0))
);

create table mp_config (
  id integer default 1 not null,
  mode text default 'test'::text not null,
  test_token text,
  test_secret text,
  test_account text,
  live_token text,
  live_secret text,
  live_account text,
  updated_at timestamp with time zone default now() not null,
  constraint mp_config_pkey PRIMARY KEY (id),
  constraint mp_config_id_check CHECK ((id = 1)),
  constraint mp_config_mode_check CHECK ((mode = ANY (ARRAY['off'::text, 'test'::text, 'live'::text])))
);

create table order_items (
  id uuid default gen_random_uuid() not null,
  order_id uuid not null,
  variant_id uuid not null,
  product_slug text not null,
  product_name text not null,
  color_name text not null,
  size_label text not null,
  quantity integer not null,
  list_unit_price integer not null,
  unit_price integer not null,
  subtotal integer not null,
  constraint order_items_pkey PRIMARY KEY (id),
  constraint order_items_quantity_check CHECK ((quantity > 0))
);

create table orders (
  id uuid default gen_random_uuid() not null,
  order_code text not null,
  status text default 'pendiente'::text not null,
  customer jsonb default '{}'::jsonb not null,
  delivery jsonb default '{}'::jsonb not null,
  payment jsonb default '{}'::jsonb not null,
  totals jsonb default '{}'::jsonb not null,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null,
  stock_conflict boolean default false not null,
  constraint orders_order_code_key UNIQUE (order_code),
  constraint orders_pkey PRIMARY KEY (id),
  constraint orders_status_check CHECK ((status = ANY (ARRAY['pendiente'::text, 'confirmado'::text, 'pagado'::text, 'entregado'::text, 'cancelado'::text])))
);

create table product_categories (
  id uuid default gen_random_uuid() not null,
  name text not null,
  size_type text default 'letters'::text not null,
  constraint product_categories_pkey PRIMARY KEY (id),
  constraint product_categories_name_check CHECK (((char_length(TRIM(BOTH FROM name)) >= 1) AND (char_length(TRIM(BOTH FROM name)) <= 60))),
  constraint product_categories_size_type_check CHECK ((size_type = ANY (ARRAY['letters'::text, 'numeric'::text])))
);

create table product_photos (
  id uuid default gen_random_uuid() not null,
  product_slug text not null,
  storage_path text not null,
  sort_order integer default 0 not null,
  is_cover boolean default false not null,
  created_at timestamp with time zone default now() not null,
  constraint product_photos_storage_path_key UNIQUE (storage_path),
  constraint product_photos_pkey PRIMARY KEY (id)
);

create table product_variants (
  id uuid default gen_random_uuid() not null,
  product_id uuid not null,
  color_id uuid not null,
  size_id uuid not null,
  sku text not null,
  active boolean default true not null,
  constraint product_variants_product_id_color_id_size_id_key UNIQUE (product_id, color_id, size_id),
  constraint product_variants_sku_key UNIQUE (sku),
  constraint product_variants_pkey PRIMARY KEY (id)
);

create table products (
  id uuid default gen_random_uuid() not null,
  sku text not null,
  name text not null,
  description text default ''::text,
  price integer default 0 not null,
  active boolean default true not null,
  created_at timestamp with time zone default now() not null,
  sort_order integer default 0 not null,
  image_url text,
  slug text,
  size_guide jsonb,
  cost integer,
  category_id uuid,
  constraint products_sku_key UNIQUE (sku),
  constraint products_pkey PRIMARY KEY (id),
  constraint products_cost_check CHECK (((cost IS NULL) OR (cost >= 0))),
  constraint products_price_check CHECK ((price >= 0))
);

create table purchase_items (
  id uuid default gen_random_uuid() not null,
  purchase_id uuid not null,
  variant_id uuid not null,
  quantity integer not null,
  unit_cost integer not null,
  subtotal integer not null,
  constraint purchase_items_pkey PRIMARY KEY (id),
  constraint purchase_items_quantity_check CHECK ((quantity > 0)),
  constraint purchase_items_subtotal_check CHECK ((subtotal >= 0)),
  constraint purchase_items_unit_cost_check CHECK ((unit_cost >= 0))
);

create table purchases (
  id uuid default gen_random_uuid() not null,
  supplier text default ''::text,
  purchase_date date default CURRENT_DATE not null,
  total_cost integer default 0 not null,
  notes text default ''::text,
  created_at timestamp with time zone default now() not null,
  constraint purchases_pkey PRIMARY KEY (id),
  constraint purchases_total_cost_check CHECK ((total_cost >= 0))
);

create table rate_hits (
  bucket text not null,
  key text not null,
  at timestamp with time zone default now() not null
);

create table sale_items (
  id uuid default gen_random_uuid() not null,
  sale_id uuid not null,
  variant_id uuid not null,
  quantity integer not null,
  unit_price integer not null,
  unit_cost integer default 0 not null,
  subtotal integer not null,
  constraint sale_items_pkey PRIMARY KEY (id),
  constraint sale_items_quantity_check CHECK ((quantity > 0)),
  constraint sale_items_subtotal_check CHECK ((subtotal >= 0)),
  constraint sale_items_unit_cost_check CHECK ((unit_cost >= 0)),
  constraint sale_items_unit_price_check CHECK ((unit_price >= 0))
);

create table sales (
  id uuid default gen_random_uuid() not null,
  sale_number text not null,
  source text not null,
  external_order_id text,
  status text default 'pending'::text not null,
  customer_name text,
  customer_phone text,
  customer_email text,
  payment_method text,
  total_amount integer default 0 not null,
  created_at timestamp with time zone default now() not null,
  constraint sales_external_order_id_key UNIQUE (external_order_id),
  constraint sales_sale_number_key UNIQUE (sale_number),
  constraint sales_pkey PRIMARY KEY (id),
  constraint sales_source_check CHECK ((source = ANY (ARRAY['online'::text, 'manual'::text]))),
  constraint sales_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'confirmed'::text, 'cancelled'::text, 'refunded'::text])))
);

create table site_settings (
  key text not null,
  value jsonb not null,
  updated_at timestamp with time zone default now() not null,
  constraint site_settings_pkey PRIMARY KEY (key)
);

create table sizes (
  id uuid default gen_random_uuid() not null,
  name text not null,
  sort_order integer default 0 not null,
  active boolean default true not null,
  constraint sizes_name_key UNIQUE (name),
  constraint sizes_pkey PRIMARY KEY (id)
);

create table stock_movements (
  id uuid default gen_random_uuid() not null,
  variant_id uuid not null,
  movement_type text not null,
  quantity_change integer not null,
  previous_stock integer not null,
  new_stock integer not null,
  reason text default ''::text,
  reference_id uuid,
  created_at timestamp with time zone default now() not null,
  constraint stock_movements_pkey PRIMARY KEY (id),
  constraint stock_movements_movement_type_check CHECK ((movement_type = ANY (ARRAY['purchase'::text, 'sale_online'::text, 'sale_manual'::text, 'return'::text, 'adjustment_in'::text, 'adjustment_out'::text, 'cancellation'::text]))),
  constraint stock_movements_new_stock_check CHECK ((new_stock >= 0)),
  constraint stock_movements_previous_stock_check CHECK ((previous_stock >= 0)),
  constraint stock_movements_quantity_change_check CHECK ((quantity_change <> 0))
);

create table stock_purchases (
  id uuid default gen_random_uuid() not null,
  variant_id uuid not null,
  quantity integer not null,
  unit_cost numeric(12,2) not null,
  purchase_date date default CURRENT_DATE not null,
  supplier text,
  notes text,
  created_at timestamp with time zone default now() not null,
  constraint stock_purchases_pkey PRIMARY KEY (id),
  constraint stock_purchases_quantity_check CHECK ((quantity > 0)),
  constraint stock_purchases_unit_cost_check CHECK ((unit_cost >= (0)::numeric))
);

create table visits (
  id uuid default gen_random_uuid() not null,
  at timestamp with time zone default now() not null,
  day date default ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires'::text))::date not null,
  visitor text not null,
  page text not null,
  slug text,
  referrer text default ''::text not null,
  device text default ''::text not null,
  constraint visits_pkey PRIMARY KEY (id)
);

create table admin_users (
  id uuid default gen_random_uuid() not null primary key,
  email text not null,
  password_hash text not null,
  created_at timestamp with time zone default now() not null
);
create unique index admin_users_email_key on admin_users (lower(email));

create table admin_sessions (
  token_hash text not null primary key,
  user_id uuid not null references admin_users(id) on delete cascade,
  created_at timestamp with time zone default now() not null,
  expires_at timestamp with time zone not null
);
create index admin_sessions_expires_idx on admin_sessions (expires_at);

alter table inventory add constraint inventory_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id);
alter table order_items add constraint order_items_order_id_fkey FOREIGN KEY (order_id) REFERENCES orders(id);
alter table order_items add constraint order_items_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id);
alter table product_variants add constraint product_variants_color_id_fkey FOREIGN KEY (color_id) REFERENCES colors(id);
alter table product_variants add constraint product_variants_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id);
alter table product_variants add constraint product_variants_size_id_fkey FOREIGN KEY (size_id) REFERENCES sizes(id);
alter table products add constraint products_category_id_fkey FOREIGN KEY (category_id) REFERENCES product_categories(id) ON DELETE SET NULL;
alter table purchase_items add constraint purchase_items_purchase_id_fkey FOREIGN KEY (purchase_id) REFERENCES purchases(id);
alter table purchase_items add constraint purchase_items_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id);
alter table sale_items add constraint sale_items_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES sales(id);
alter table sale_items add constraint sale_items_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id);
alter table stock_movements add constraint stock_movements_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id);
alter table stock_purchases add constraint stock_purchases_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id);

CREATE INDEX idx_ww_order_items_order ON order_items USING btree (order_id);
CREATE INDEX idx_ww_orders_date ON orders USING btree (created_at DESC);
CREATE UNIQUE INDEX product_categories_name_unique ON product_categories USING btree (lower(TRIM(BOTH FROM name)));
CREATE INDEX idx_variants_product ON product_variants USING btree (product_id);
CREATE INDEX products_category_id_idx ON products USING btree (category_id);
CREATE UNIQUE INDEX products_slug_key ON products USING btree (slug);
CREATE UNIQUE INDEX ww_products_slug_unique ON products USING btree (slug) WHERE (slug IS NOT NULL);
CREATE INDEX idx_purchases_date ON purchases USING btree (purchase_date DESC);
CREATE INDEX rate_hits_at_idx ON rate_hits USING btree (at);
CREATE INDEX rate_hits_lookup_idx ON rate_hits USING btree (bucket, key, at);
CREATE INDEX idx_sales_date ON sales USING btree (created_at DESC);
CREATE INDEX idx_movements_variant_date ON stock_movements USING btree (variant_id, created_at DESC);
CREATE INDEX visits_day_idx ON visits USING btree (day);

CREATE OR REPLACE FUNCTION public.ww_add_model(p_slug text, p_name text, p_color text, p_hex text, p_price integer, p_description text, p_quantities jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare t text; q integer; vid uuid;
begin
  perform pg_advisory_xact_lock(782431);
  if exists(select 1 from products where lower(name)=lower(p_name) or slug=p_slug) then raise exception 'Modelo existente'; end if;
  if not exists(select 1 from colors where name=p_color) then insert into colors(name,hex_code) values(p_color,p_hex); end if;
  insert into products(sku,slug,name,price,description,sort_order) values('WW-'||gen_random_uuid()::text,p_slug,p_name,p_price,p_description,coalesce((select max(sort_order)+1 from products),0));
  foreach t in array array['S','M','L','XL','XXL'] loop
    q := (p_quantities->>t)::integer;
    if q is null or q<0 or q>9999 then raise exception 'Stock inválido'; end if;
    vid := ww_ensure_variant(p_name,p_color,t);
    perform ww_set_stock(vid,q);
  end loop;
end $function$;

CREATE OR REPLACE FUNCTION public.ww_add_model_categorized(p_slug text, p_name text, p_color text, p_hex text, p_price integer, p_description text, p_quantities jsonb, p_category_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare t text; q integer; vid uuid; allowed text[];
begin
 perform pg_advisory_xact_lock(782431);
 if exists(select 1 from products where lower(name)=lower(p_name) or slug=p_slug) then raise exception 'Modelo existente'; end if;
 allowed := case when (select size_type from product_categories where id=p_category_id)='numeric' then array['36','38','40','42','44','46','48','50'] else array['S','M','L','XL','XXL'] end;
 insert into colors(name,hex_code) select p_color,p_hex where not exists(select 1 from colors where name=p_color);
 insert into products(sku,slug,name,price,description,sort_order,category_id) values('WW-'||gen_random_uuid()::text,p_slug,p_name,p_price,p_description,coalesce((select max(sort_order)+1 from products),0),p_category_id);
 foreach t in array allowed loop
 q := (p_quantities->>t)::integer;
 if q is null or q<0 or q>9999 then raise exception 'Stock inválido'; end if;
 vid := ww_ensure_variant(p_name,p_color,t);
 perform ww_set_stock(vid,q);
 end loop;
end; $function$;

CREATE OR REPLACE FUNCTION public.ww_create_order(p_order jsonb, p_items jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_order_id uuid;
    v_item jsonb;
    v_variant uuid;
    v_stock integer;
    v_qty integer;
    v_code text;
BEGIN
    IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Carrito inválido';
    END IF;

    IF jsonb_array_length(p_items) NOT BETWEEN 1 AND 30 THEN
        RAISE EXCEPTION 'Carrito inválido';
    END IF;

    v_code := p_order->>'id';

    IF v_code IS NULL OR length(v_code) > 40 THEN
        RAISE EXCEPTION 'Identificador inválido';
    END IF;

    INSERT INTO public.orders (
        order_code, customer, delivery, payment, totals
    )
    VALUES (
        v_code,
        COALESCE(p_order->'customer', '{}'::jsonb),
        COALESCE(p_order->'delivery', '{}'::jsonb),
        COALESCE(p_order->'payment', '{}'::jsonb),
        COALESCE(p_order->'totals', '{}'::jsonb)
    )
    RETURNING id INTO v_order_id;

    FOR v_item IN
        SELECT value FROM jsonb_array_elements(p_items)
    LOOP
        v_qty := (v_item->>'qty')::integer;

        IF v_qty IS NULL OR v_qty NOT BETWEEN 1 AND 10 THEN
            RAISE EXCEPTION 'Cantidad inválida';
        END IF;

        SELECT pv.id, i.quantity
        INTO v_variant, v_stock
        FROM public.product_variants pv
        JOIN public.products p ON p.id = pv.product_id
        JOIN public.colors c ON c.id = pv.color_id
        JOIN public.sizes s ON s.id = pv.size_id
        JOIN public.inventory i ON i.variant_id = pv.id
        WHERE p.sku = v_item->>'productSku'
          AND c.name = v_item->>'color'
          AND s.name = v_item->>'size'
          AND pv.active = true
          AND p.active = true;

        IF v_variant IS NULL THEN
            RAISE EXCEPTION 'Variante inexistente';
        END IF;

        IF v_stock < v_qty + COALESCE((
            SELECT SUM(quantity)
            FROM public.order_items
            WHERE order_id = v_order_id
              AND variant_id = v_variant
        ), 0) THEN
            RAISE EXCEPTION 'STOCK_INSUFICIENTE: %',
                v_item->>'name';
        END IF;

        INSERT INTO public.order_items (
            order_id, variant_id, product_slug,
            product_name, color_name, size_label,
            quantity, list_unit_price, unit_price, subtotal
        )
        VALUES (
            v_order_id, v_variant,
            v_item->>'slug',
            v_item->>'name',
            v_item->>'color',
            v_item->>'size',
            v_qty,
            (v_item->>'listUnit')::integer,
            (v_item->>'unit')::integer,
            (v_item->>'subtotal')::integer
        );
    END LOOP;

    RETURN jsonb_build_object(
        'ok', true,
        'id', v_code,
        'database_id', v_order_id
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_ensure_variant(p_name text, p_color text, p_size text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare pid uuid; cid uuid; sid uuid; vid uuid;
begin
  perform pg_advisory_xact_lock(782431);
  if p_size not in ('S','M','L','XL','XXL','36','38','40','42','44','46','48','50') then raise exception 'Talle inválido'; end if;
  select id into strict pid from products where name=p_name and active;
  select id into strict cid from colors where name=p_color;
  select id into sid from sizes where name=p_size;
  if sid is null then insert into sizes(name,sort_order) values(p_size,array_position(array['S','M','L','XL','XXL','36','38','40','42','44','46','48','50'],p_size)) returning id into sid; end if;
  select id into vid from product_variants where product_id=pid and color_id=cid and size_id=sid;
  if vid is null then insert into product_variants(product_id,color_id,size_id,sku) values(pid,cid,sid,'WW-'||gen_random_uuid()::text) returning id into vid; end if;
  update product_variants set active=true where id=vid;
  if not exists(select 1 from inventory where variant_id=vid) then insert into inventory(variant_id,quantity) values(vid,0); end if;
  return vid;
end $function$;

CREATE OR REPLACE FUNCTION public.ww_rate_hit(p_bucket text, p_key text, p_limit integer, p_seconds integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.ww_register_purchase(p_variant_id uuid, p_quantity integer, p_unit_cost numeric, p_supplier text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_purchase_id UUID;
  v_new_quantity INTEGER;
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'La cantidad debe ser mayor a cero.';
  END IF;

  IF p_unit_cost IS NULL OR p_unit_cost < 0 THEN
    RAISE EXCEPTION 'El costo no puede ser negativo.';
  END IF;

  UPDATE public.inventory
  SET
    quantity = quantity + p_quantity,
    updated_at = NOW()
  WHERE variant_id = p_variant_id
  RETURNING quantity INTO v_new_quantity;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No existe inventario para esta variante.';
  END IF;

  INSERT INTO public.stock_purchases (
    variant_id,
    quantity,
    unit_cost,
    supplier,
    notes
  )
  VALUES (
    p_variant_id,
    p_quantity,
    p_unit_cost,
    p_supplier,
    p_notes
  )
  RETURNING id INTO v_purchase_id;

  RETURN jsonb_build_object(
    'ok', true,
    'purchase_id', v_purchase_id,
    'new_quantity', v_new_quantity
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_register_stock_purchase(p_variant_id uuid, p_quantity integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_quantity integer;
BEGIN
  IF p_quantity IS NULL OR p_quantity < 1 OR p_quantity > 9999 THEN
    RAISE EXCEPTION 'Cantidad inválida';
  END IF;

  INSERT INTO public.inventory (
    variant_id,
    quantity,
    minimum_stock,
    updated_at
  )
  VALUES (
    p_variant_id,
    p_quantity,
    2,
    now()
  )
  ON CONFLICT (variant_id)
  DO UPDATE SET
    quantity = public.inventory.quantity + EXCLUDED.quantity,
    updated_at = now();

  INSERT INTO public.stock_purchases (
    variant_id,
    quantity
  )
  VALUES (
    p_variant_id,
    p_quantity
  );

  SELECT quantity
  INTO v_quantity
  FROM public.inventory
  WHERE variant_id = p_variant_id;

  RETURN jsonb_build_object(
    'ok', true,
    'variant_id', p_variant_id,
    'added', p_quantity,
    'stock', v_quantity
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_set_stock(p_variant_id uuid, p_quantity integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_previous INTEGER;
BEGIN
  IF p_quantity < 0 OR p_quantity > 9999 THEN
    RAISE EXCEPTION 'Cantidad inválida';
  END IF;

  SELECT quantity INTO v_previous
  FROM public.inventory
  WHERE variant_id = p_variant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Variante inexistente';
  END IF;

  UPDATE public.inventory
  SET quantity = p_quantity, updated_at = NOW()
  WHERE variant_id = p_variant_id;

  IF p_quantity <> v_previous THEN
    INSERT INTO public.stock_movements (
      variant_id, movement_type, quantity_change,
      previous_stock, new_stock, reason
    )
    VALUES (
      p_variant_id,
      CASE WHEN p_quantity > v_previous
        THEN 'adjustment_in' ELSE 'adjustment_out' END,
      p_quantity - v_previous,
      v_previous, p_quantity,
      'Ajuste manual de administrador'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'previous', v_previous,
    'quantity', p_quantity
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_stock_on_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    r RECORD;
    anterior integer;
BEGIN
    IF NEW.status = OLD.status THEN
        RETURN NEW;
    END IF;

    IF OLD.status = 'cancelado' THEN
        RAISE EXCEPTION 'Pedido cancelado';
    END IF;

    IF OLD.status IN ('pagado', 'entregado')
       AND NEW.status IN ('pendiente', 'confirmado') THEN
        RAISE EXCEPTION 'El pedido ya fue pagado';
    END IF;

    IF NEW.status = 'entregado' THEN
        IF OLD.status <> 'pagado'
           OR OLD.stock_conflict THEN
            RAISE EXCEPTION
                'El pedido requiere pago y stock disponible';
        END IF;
    END IF;

    IF NEW.status = 'pagado'
       AND OLD.status NOT IN ('pagado', 'entregado') THEN

        -- Bloquear variantes para evitar descuentos simultáneos.
        PERFORM i.variant_id
        FROM public.inventory i
        WHERE i.variant_id IN (
            SELECT variant_id
            FROM public.order_items
            WHERE order_id = NEW.id
        )
        ORDER BY i.variant_id
        FOR UPDATE;

        -- Registrar el pago aunque exista falta de stock.
        IF EXISTS (
            SELECT 1
            FROM (
                SELECT variant_id, SUM(quantity) AS qty
                FROM public.order_items
                WHERE order_id = NEW.id
                GROUP BY variant_id
            ) x
            LEFT JOIN public.inventory i
              ON i.variant_id = x.variant_id
            WHERE i.variant_id IS NULL
               OR i.quantity < x.qty
        ) THEN
            NEW.stock_conflict := true;
            RETURN NEW;
        END IF;

        FOR r IN
            SELECT variant_id,
                   SUM(quantity)::integer AS qty
            FROM public.order_items
            WHERE order_id = NEW.id
            GROUP BY variant_id
            ORDER BY variant_id
        LOOP
            UPDATE public.inventory
            SET quantity = quantity - r.qty,
                updated_at = NOW()
            WHERE variant_id = r.variant_id
            RETURNING quantity + r.qty INTO anterior;

            INSERT INTO public.stock_movements (
                variant_id, movement_type,
                quantity_change, previous_stock,
                new_stock, reason, reference_id
            )
            VALUES (
                r.variant_id, 'sale_online',
                -r.qty, anterior, anterior - r.qty,
                'Pago confirmado ' || NEW.order_code,
                NEW.id
            );
        END LOOP;

        NEW.stock_conflict := false;
    END IF;

    IF NEW.status = 'cancelado' THEN
        FOR r IN
            SELECT variant_id,
                   (-SUM(quantity_change))::integer AS qty
            FROM public.stock_movements
            WHERE reference_id = NEW.id
              AND movement_type IN (
                  'sale_online', 'cancellation'
              )
            GROUP BY variant_id
            HAVING SUM(quantity_change) < 0
            ORDER BY variant_id
        LOOP
            UPDATE public.inventory
            SET quantity = quantity + r.qty,
                updated_at = NOW()
            WHERE variant_id = r.variant_id
            RETURNING quantity - r.qty INTO anterior;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Inventario inexistente';
            END IF;

            INSERT INTO public.stock_movements (
                variant_id, movement_type,
                quantity_change, previous_stock,
                new_stock, reason, reference_id
            )
            VALUES (
                r.variant_id, 'cancellation',
                r.qty, anterior, anterior + r.qty,
                'Cancelación ' || NEW.order_code,
                NEW.id
            );
        END LOOP;
    END IF;

    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_sync_catalog(p_catalog jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_product jsonb;
  v_color jsonb;
  v_size text;
  v_product_id uuid;
  v_color_id uuid;
  v_size_id uuid;
  v_variant_id uuid;
  v_sku text;
  v_created_products integer := 0;
  v_created_variants integer := 0;
BEGIN
  IF jsonb_typeof(p_catalog->'products') <> 'array' THEN
    RAISE EXCEPTION 'Catálogo inválido';
  END IF;

  FOR v_product IN
    SELECT value FROM jsonb_array_elements(p_catalog->'products')
  LOOP
    SELECT id INTO v_product_id
    FROM public.products
    WHERE sku = (
      SELECT sku FROM public.products
      WHERE name = v_product->>'name'
      LIMIT 1
    );

    IF v_product_id IS NULL THEN
      RAISE EXCEPTION
        'Producto inexistente: %. Primero debemos definir su SKU.',
        v_product->>'name';
    END IF;

    UPDATE public.products
    SET
      name = v_product->>'name',
      description = COALESCE(v_product->>'description', ''),
      price = COALESCE(
        (v_product->>'price')::integer,
        (p_catalog->'pricing'->>'list')::integer
      ),
      active = true
    WHERE id = v_product_id;

    FOR v_color IN
      SELECT value
      FROM jsonb_array_elements(v_product->'colors')
    LOOP
      INSERT INTO public.colors (name, hex_code, active)
      VALUES (
        v_color->>'name',
        v_color->>'hex',
        true
      )
      ON CONFLICT (name)
      DO UPDATE SET
        hex_code = EXCLUDED.hex_code,
        active = true
      RETURNING id INTO v_color_id;

      FOR v_size IN
        SELECT value #>> '{}'
        FROM jsonb_array_elements(v_color->'sizes')
      LOOP
        INSERT INTO public.sizes (name, active)
        VALUES (v_size, true)
        ON CONFLICT (name)
        DO UPDATE SET active = true
        RETURNING id INTO v_size_id;

        v_sku :=
          upper(
            regexp_replace(v_product->>'name', '[^a-zA-Z0-9]+', '-', 'g')
          ) || '-' ||
          upper(
            regexp_replace(v_color->>'name', '[^a-zA-Z0-9]+', '-', 'g')
          ) || '-' ||
          upper(v_size);

        INSERT INTO public.product_variants (
          product_id, color_id, size_id, sku, active
        )
        VALUES (
          v_product_id, v_color_id, v_size_id, v_sku, true
        )
        ON CONFLICT (product_id, color_id, size_id)
        DO UPDATE SET active = true
        RETURNING id INTO v_variant_id;

        INSERT INTO public.inventory (
          variant_id, quantity, minimum_stock
        )
        VALUES (v_variant_id, 0, 2)
        ON CONFLICT (variant_id) DO NOTHING;

        IF NOT FOUND THEN
          NULL;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'message', 'Catálogo sincronizado'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_update_order_status(p_order_code text, p_status text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_order public.orders%ROWTYPE;
BEGIN
    IF p_status IS NULL OR p_status NOT IN (
        'pendiente', 'confirmado', 'pagado',
        'entregado', 'cancelado'
    ) THEN
        RAISE EXCEPTION 'Estado inválido';
    END IF;

    SELECT * INTO v_order
    FROM public.orders
    WHERE order_code = p_order_code
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Pedido inexistente';
    END IF;

    IF v_order.status = 'cancelado' THEN
        RAISE EXCEPTION 'Pedido cancelado';
    END IF;

    UPDATE public.orders
    SET status = p_status,
        updated_at = NOW()
    WHERE id = v_order.id;

    RETURN jsonb_build_object(
        'ok', true,
        'id', p_order_code,
        'status', p_status
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ww_visit_stats(p_days integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$;

CREATE TRIGGER ww_stock_status_trigger BEFORE UPDATE OF status ON public.orders FOR EACH ROW EXECUTE FUNCTION ww_stock_on_status();
