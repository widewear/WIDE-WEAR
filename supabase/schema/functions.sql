-- Funciones del esquema public (copia de solo lectura tomada el 2026-12-04)

CREATE OR REPLACE FUNCTION public.is_ww_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.admin_users
    WHERE user_id = (SELECT auth.uid())
  );
$function$;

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

CREATE OR REPLACE FUNCTION public.ww_create_order(p_order jsonb, p_items jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_order_id UUID;
  v_item JSONB;
  v_variant UUID;
  v_stock INTEGER;
  v_qty INTEGER;
  v_previous INTEGER;
  v_code TEXT;
BEGIN
  IF jsonb_typeof(p_items) <> 'array'
     OR jsonb_array_length(p_items) < 1
     OR jsonb_array_length(p_items) > 30 THEN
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

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_qty := (v_item->>'qty')::INTEGER;

    IF v_qty < 1 OR v_qty > 10 THEN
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
      AND pv.active = TRUE
      AND p.active = TRUE
    FOR UPDATE OF i;

    IF v_variant IS NULL THEN
      RAISE EXCEPTION 'Variante inexistente';
    END IF;

    IF v_stock < v_qty THEN
      RAISE EXCEPTION 'STOCK_INSUFICIENTE: %',
        v_item->>'name';
    END IF;

    v_previous := v_stock;

    UPDATE public.inventory
    SET quantity = quantity - v_qty,
        updated_at = NOW()
    WHERE variant_id = v_variant;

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
      (v_item->>'listUnit')::INTEGER,
      (v_item->>'unit')::INTEGER,
      (v_item->>'subtotal')::INTEGER
    );

    INSERT INTO public.stock_movements (
      variant_id, movement_type, quantity_change,
      previous_stock, new_stock, reason, reference_id
    )
    VALUES (
      v_variant, 'sale_online', -v_qty,
      v_previous, v_previous - v_qty,
      'Pedido online ' || v_code, v_order_id
    );

    v_variant := NULL;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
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
  if p_size not in ('S','M','L','XL','XXL') then raise exception 'Talle inválido'; end if;
  select id into strict pid from products where name=p_name and active;
  select id into strict cid from colors where name=p_color;
  select id into sid from sizes where name=p_size;
  if sid is null then insert into sizes(name,sort_order) values(p_size,array_position(array['S','M','L','XL','XXL'],p_size)) returning id into sid; end if;
  select id into vid from product_variants where product_id=pid and color_id=cid and size_id=sid;
  if vid is null then insert into product_variants(product_id,color_id,size_id,sku) values(pid,cid,sid,'WW-'||gen_random_uuid()::text) returning id into vid; end if;
  update product_variants set active=true where id=vid;
  if not exists(select 1 from inventory where variant_id=vid) then insert into inventory(variant_id,quantity) values(vid,0); end if;
  return vid;
end $function$;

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
  v_item RECORD;
  v_previous INTEGER;
BEGIN
  IF p_status NOT IN (
    'pendiente','confirmado','pagado','entregado','cancelado'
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
    RAISE EXCEPTION 'Un pedido cancelado no se puede reactivar';
  END IF;

  IF p_status = 'cancelado' THEN
    FOR v_item IN
      SELECT variant_id, quantity
      FROM public.order_items
      WHERE order_id = v_order.id
    LOOP
      SELECT quantity INTO v_previous
      FROM public.inventory
      WHERE variant_id = v_item.variant_id
      FOR UPDATE;

      UPDATE public.inventory
      SET quantity = quantity + v_item.quantity,
          updated_at = NOW()
      WHERE variant_id = v_item.variant_id;

      INSERT INTO public.stock_movements (
        variant_id, movement_type, quantity_change,
        previous_stock, new_stock, reason, reference_id
      )
      VALUES (
        v_item.variant_id, 'cancellation',
        v_item.quantity, v_previous,
        v_previous + v_item.quantity,
        'Cancelación ' || p_order_code, v_order.id
      );
    END LOOP;
  END IF;

  UPDATE public.orders
  SET status = p_status, updated_at = NOW()
  WHERE id = v_order.id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', p_order_code,
    'status', p_status
  );
END;
$function$;
