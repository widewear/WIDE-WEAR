import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// =====================================================
// CONFIGURACIÓN
// =====================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("Faltan las variables de entorno de Supabase.");
}

const db = createClient(SUPABASE_URL, SERVICE_KEY);

const CATALOG_URL =
  "https://raw.githubusercontent.com/widewear/WIDE-WEAR/main/catalog.json";

const PAYMENTS: Record<string, string> = {
  debito: "Débito",
  credito: "Crédito",
  efectivo: "Efectivo",
  transferencia: "Transferencia",
};

const DELIVERIES: Record<string, string> = {
  retiro: "Retiro",
  envio: "Envío a domicilio",
};

const STATUSES = [
  "pendiente",
  "confirmado",
  "pagado",
  "entregado",
  "cancelado",
];

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// =====================================================
// RESPUESTAS Y UTILIDADES
// =====================================================

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });

const error = (message: string, status = 400) =>
  json({ error: message }, status);

const str = (v: unknown, max: number) =>
  String(v ?? "").trim().slice(0, max);

const vkey = (slug: string, color: string, size: string) =>
  `${slug}|${color}|${size}`;

function relationOne(value: any): any {
  return Array.isArray(value) ? value[0] : value;
}

function orderId() {
  const d = new Date(Date.now() - 3 * 3600 * 1000)
    .toISOString()
    .slice(2, 10)
    .replace(/-/g, "");

  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";

  for (let i = 0; i < 4; i++) {
    suffix += abc[Math.floor(Math.random() * abc.length)];
  }

  return `WW-${d}-${suffix}`;
}

// =====================================================
// CATÁLOGO
// =====================================================

async function catalog() {
  const r = await fetch(CATALOG_URL, {
    headers: { "Cache-Control": "no-cache" },
  });

  if (!r.ok) {
    throw new Error("No se pudo leer el catálogo de WIDE WEAR.");
  }

  const cat = await r.json();
  const {data: rows,error: e} = await db.from("products").select("id,sku,name,description,price,sort_order,image_url,slug,product_variants(active,colors(name,hex_code),sizes(name))").eq("active",true).order("sort_order");
  if(e) throw e;
  const sizes = ["S","M","L","XL","XXL"];
  cat.products = (rows || []).map((p:any,i:number) => {
    const old = cat.products.find((x:any)=>x.name===p.name);
    const colors = new Map<string,any>();
    for(const c of old?.colors || []) colors.set(c.name,{...c,sizes});
    for(const v of p.product_variants || []) {
      const c=relationOne(v.colors);
      if(v.active && c) colors.set(c.name,{name:c.name,hex:c.hex_code || "#777777",sizes});
    }
    return {...old,slug:p.slug || old?.slug,name:p.name,n:old?.n || String(i+1).padStart(2,"0"),description:p.slug ? p.description : old?.description || p.description,price:p.slug ? p.price : old?.price ?? cat.pricing.list,photos:old?.photos || [],colors:[...colors.values()]};
  }).filter((p:any)=>p.slug && p.colors.length);
  return cat;
}

// =====================================================
// AUTENTICACIÓN DE ADMINISTRADOR
// =====================================================

async function requireAdmin(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");

  if (!token) {
    throw new Error("Sesión no iniciada.");
  }

  const { data: userData, error: authError } =
    await db.auth.getUser(token);

  if (authError || !userData.user) {
    throw new Error("Sesión inválida o vencida.");
  }

  const { data: admin, error: adminError } = await db
    .from("admin_users")
    .select("user_id")
    .eq("user_id", userData.user.id)
    .maybeSingle();

  if (adminError) throw adminError;

  if (!admin) {
    throw new Error("No tenés permisos de administrador.");
  }

  return userData.user;
}

// =====================================================
// STOCK PÚBLICO
// =====================================================

async function publicStock() {
  const { data, error: dbError } = await db
    .from("product_variants")
    .select(`
      id,
      products!inner(name, active),
      colors!inner(name),
      sizes!inner(name),
      inventory(quantity)
    `)
    .eq("active", true)
    .eq("products.active", true);

  if (dbError) throw dbError;

  const cat = await catalog();
  const result: Record<string, boolean> = {};

  for (const row of data || []) {
    const product = relationOne(row.products);
    const color = relationOne(row.colors);
    const size = relationOne(row.sizes);
    const inventory = relationOne(row.inventory);

    const p = cat.products.find(
      (x: any) => x.name === product?.name
    );

    if (!p || !color || !size) continue;

    const quantity = Number(inventory?.quantity ?? 0);

    result[vkey(p.slug, color.name, size.name)] =
      quantity > 0;
  }

  return json({ available: result });
}

// =====================================================
// REGISTRAR PEDIDO Y DESCONTAR STOCK
// =====================================================

async function createOrder(req: Request) {
  const body = await req.json();

  if (body.website) {
    return json({ ok: true });
  }

  const c = body.customer || {};

  const customer = {
    nombre: str(c.nombre, 80),
    tel: str(c.tel, 30),
    mail: str(c.mail, 120),
    prov: str(c.prov, 60),
    loc: str(c.loc, 80),
    dir: str(c.dir, 120),
    cp: str(c.cp, 10),
  };

  if (
    customer.nombre.length < 3 ||
    !customer.nombre.includes(" ")
  ) {
    return error("Ingresá nombre y apellido.");
  }

  if (customer.tel.replace(/\D/g, "").length < 8) {
    return error("Ingresá un teléfono válido.");
  }

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(customer.mail)) {
    return error("Ingresá un correo válido.");
  }

  if (
    !customer.prov ||
    customer.loc.length < 2 ||
    customer.dir.length < 4
  ) {
    return error("Completá provincia, localidad y dirección.");
  }

  if (!/^[A-Za-z0-9 ]{4,8}$/.test(customer.cp)) {
    return error("Ingresá un código postal válido.");
  }

  if (
    !Object.prototype.hasOwnProperty.call(PAYMENTS, body.payment)
  ) {
    return error("Elegí un medio de pago.");
  }

  if (
    !Object.prototype.hasOwnProperty.call(DELIVERIES, body.delivery)
  ) {
    return error("Elegí un método de entrega.");
  }

  if (
    !Array.isArray(body.items) ||
    !body.items.length ||
    body.items.length > 30
  ) {
    return error("El carrito está vacío.");
  }

  const cat = await catalog();
  const max = cat.pricing.maxPerLine || 10;

  const { data: dbProducts, error: productsError } = await db
    .from("products")
    .select("sku,name,price,active");

  if (productsError) throw productsError;

  const merged = new Map<string, any>();

  for (const item of body.items) {
    const p = cat.products.find(
      (x: any) => x.slug === item.slug
    );

    const color = p?.colors.find(
      (x: any) => x.name === item.color
    );

    const size = color?.sizes.find(
      (x: string) => x === item.size
    );

    const quantity = Math.floor(Number(item.qty));

    if (!p || !color || !size || !(quantity >= 1)) {
      return error("Hay un producto inválido en el carrito.");
    }

    const key = vkey(p.slug, color.name, size);

    const previous = merged.get(key);

    merged.set(key, {
      p,
      color: color.name,
      size,
      qty: Math.min(
        max,
        (previous?.qty || 0) + quantity
      ),
    });
  }

  const lines: any[] = [];

  for (const item of merged.values()) {
    const product = dbProducts?.find(
      (x: any) => x.name === item.p.name && x.active
    );

    if (!product) {
      return error("Producto no disponible.");
    }

    const listUnit =
      typeof item.p.price === "number"
        ? item.p.price
        : cat.pricing.list;

    const discounted =
      cat.promoActive &&
      cat.pricing.promoMethods.includes(body.payment);

    const unit = discounted
      ? Math.round(
          (listUnit *
            (1 - cat.pricing.promoPercent / 100)) / 100
        ) * 100
      : listUnit;

    lines.push({
      productSku: product.sku,
      slug: item.p.slug,
      name: item.p.name,
      color: item.color,
      size: item.size,
      qty: item.qty,
      listUnit,
      unit,
      subtotal: unit * item.qty,
    });
  }

  const list = lines.reduce(
    (sum, x) => sum + x.listUnit * x.qty,
    0
  );

  const total = lines.reduce(
    (sum, x) => sum + x.subtotal,
    0
  );

  const order = {
    id: orderId(),
    createdAt: new Date().toISOString(),
    status: "pendiente",
    customer,
    delivery: {
      id: body.delivery,
      label: DELIVERIES[body.delivery],
    },
    payment: {
      id: body.payment,
      label: PAYMENTS[body.payment],
    },
    totals: {
      list,
      discount: list - total,
      total,
    },
  };

  const { error: rpcError } = await db.rpc(
    "ww_create_order",
    {
      p_order: order,
      p_items: lines,
    }
  );

  if (rpcError) {
    console.error("ERROR AL REGISTRAR PEDIDO:", rpcError);

    if (rpcError.message.includes("STOCK_INSUFICIENTE")) {
      return error(rpcError.message, 409);
    }

    return error(
      "No pudimos registrar el pedido. Probá de nuevo.",
      400
    );
  }

  return json({ ok: true, order });
}

// =====================================================
// DATOS DEL ADMINISTRADOR
// =====================================================

async function adminData() {
  const cat = await catalog();

  const { data: variants, error: variantError } = await db
    .from("product_variants")
    .select(`
      id,
      sku,
      products!inner(name,active),
      colors!inner(name),
      sizes!inner(name),
      inventory(quantity,minimum_stock)
    `)
    .eq("products.active", true)
    .order("sku");

  if (variantError) throw variantError;

  const { data: orders, error: orderError } = await db
    .from("orders")
    .select(`
      *,
      order_items(*)
    `)
    .order("created_at", { ascending: false })
    .limit(300);

  if (orderError) throw orderError;

  const resultVariants = (variants || []).map((v: any) => {
    const product = relationOne(v.products);
    const color = relationOne(v.colors);
    const size = relationOne(v.sizes);
    const inventory = relationOne(v.inventory);

    const p = cat.products.find(
      (x: any) => x.name === product?.name
    );

    return {
      id: v.id,
      key: vkey(
        p?.slug || "",
        color?.name || "",
        size?.name || ""
      ),
      slug: p?.slug || "",
      name: product?.name || "",
      color: color?.name || "",
      size: size?.name || "",
      qty: Number(inventory?.quantity ?? 0),
      minQuantity: Number(inventory?.minimum_stock ?? 2),
    };
  });

  const resultOrders = (orders || []).map((o: any) => ({
    id: o.order_code,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    status: o.status,
    customer: o.customer,
    delivery: o.delivery,
    payment: o.payment,
    totals: o.totals,
    items: (o.order_items || []).map((i: any) => ({
      slug: i.product_slug,
      name: i.product_name,
      color: i.color_name,
      size: i.size_label,
      qty: i.quantity,
      listUnit: i.list_unit_price,
      unit: i.unit_price,
      subtotal: i.subtotal,
    })),
  }));

  return json({
    variants: cat.products.flatMap((p:any)=>p.colors.flatMap((c:any)=>c.sizes.map((size:string)=>resultVariants.find(v=>v.key===vkey(p.slug,c.name,size)) || {key:vkey(p.slug,c.name,size),slug:p.slug,name:p.name,color:c.name,size,qty:0,minQuantity:2}))),
    orders: resultOrders,
  });
}

// =====================================================
// MODIFICAR STOCK MANUALMENTE
// =====================================================

async function adminSetStock(req: Request) {
  const body = await req.json();

  const key = str(body.key, 200);
  const parts = key.split("|");

  if (parts.length !== 3) {
    return error("Variante inválida.");
  }

  const [slug, color, size] = parts;

  const cat = await catalog();

  const p = cat.products.find(
    (x: any) => x.slug === slug
  );

  if (!p) {
    return error("Producto inexistente.");
  }

  const { data: product, error: productError } = await db
    .from("products")
    .select("sku")
    .eq("name", p.name)
    .maybeSingle();

  if (productError) throw productError;

  if (!product) {
    return error("Producto inexistente.");
  }

  const { data: found, error: findError } = await db
    .from("product_variants")
    .select(`
      id,
      products!inner(sku),
      colors!inner(name),
      sizes!inner(name)
    `)
    .eq("products.sku", product.sku)
    .eq("colors.name", color)
    .eq("sizes.name", size)
    .maybeSingle();

  if (findError) throw findError;

  if (!p.colors.some((c:any)=>c.name===color && c.sizes.includes(size))) return error("Variante inválida.");

  const quantity =
    body.qty === null || body.qty === ""
      ? 0
      : Math.floor(Number(body.qty));

  if (!(quantity >= 0 && quantity <= 9999)) {
    return error("Cantidad inválida.");
  }

  const {data: variantId,error: ensureError}=await db.rpc("ww_ensure_variant",{p_name:p.name,p_color:color,p_size:size});
  if(ensureError) throw ensureError;
  const { error: rpcError } = await db.rpc(
    "ww_set_stock",
    {
      p_variant_id: variantId,
      p_quantity: quantity,
    }
  );

  if (rpcError) throw rpcError;

  return json({
    ok: true,
    key,
    qty: quantity,
  });
}

// =====================================================
// REGISTRAR COMPRA DE MERCADERÍA
// =====================================================

async function adminRegisterPurchase(req: Request) {
  const body = await req.json();

  const variantId = str(body.variant_id, 50);
  const quantity = Math.floor(Number(body.quantity));

  if (!variantId) {
    return error("Falta seleccionar la variante.");
  }

  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999) {
    return error("Cantidad inválida.");
  }

  const { data, error: rpcError } = await db.rpc(
    "ww_register_stock_purchase",
    {
      p_variant_id: variantId,
      p_quantity: quantity,
    }
  );

  if (rpcError) throw rpcError;

  return json(data);
}
// =====================================================
// HISTORIAL DE COMPRAS
// =====================================================

async function adminPurchases() {
  const { data, error: dbError } = await db
    .from("stock_purchases")
    .select(`
      id,
      variant_id,
      quantity,
      created_at
    `)
    .order("created_at", { ascending: false })
    .limit(300);

  if (dbError) throw dbError;

  return json({ purchases: data || [] });
}

// =====================================================
// ACTUALIZAR ESTADO DE PEDIDO
// =====================================================

async function adminOrderStatus(req: Request) {
  const body = await req.json();

  if (!STATUSES.includes(body.status)) {
    return error("Estado inválido.");
  }

  const { data, error: rpcError } = await db.rpc(
    "ww_update_order_status",
    {
      p_order_code: str(body.id, 40),
      p_status: body.status,
    }
  );

  if (rpcError) {
    return error(rpcError.message, 400);
  }

  return json({
    ok: true,
    order: data,
  });
}

// =====================================================
// ROUTER PRINCIPAL
// =====================================================

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers });
  }

  try {
    const url = new URL(req.url);

    const segments = url.pathname
      .split("/")
      .filter(Boolean);

    const functionIndex = segments.lastIndexOf("rapid-handler");

    let route = functionIndex >= 0
      ? segments.slice(functionIndex + 1).join("/")
      : "";

    console.log("URL:", req.url);
    console.log("RUTA:", route);
    console.log("MÉTODO:", req.method);

    if (
      req.method === "GET" &&
      (route === "" || route === "rapid-handler")
    ) {
      route = "stock";
    }

    // STOCK PÚBLICO
    if (req.method === "GET" && route === "catalog") return json(await catalog());
    if (req.method === "GET" && route === "stock") {
      return await publicStock();
    }

    // REGISTRAR PEDIDO
    if (req.method === "POST" && route === "order") {
      return await createOrder(req);
    }

    // RUTAS ADMINISTRATIVAS
    if (
      route === "admin/model" ||
      route === "admin/data" ||
      route === "admin/stock" ||
      route === "admin/purchase" ||
      route === "admin/purchases" ||
      route === "admin/order-status"
    ) {
      await requireAdmin(req);
      if(req.method === "POST" && route === "admin/model") {
        const b=await req.json();
        const name=str(b.name,80), slug=str(b.slug,80), color=str(b.color,60), hex=str(b.hex,7);
        const price=Number(b.price);
        if(!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !color || color.includes("|") || !/^#[0-9a-f]{6}$/i.test(hex) || !Number.isInteger(price) || price<1 || price>100000000) return error("Datos del modelo inválidos.");
        const quantities=b.quantities || {};
        if(!["S","M","L","XL","XXL"].every(k=>Number.isInteger(quantities[k]) && quantities[k]>=0 && quantities[k]<=9999)) return error("Stock inválido.");
        const cat=await catalog();
        if(cat.products.some((p:any)=>p.slug===slug || p.name.toLowerCase()===name.toLowerCase())) return error("El modelo ya existe.");
        const {error:e}=await db.rpc("ww_add_model",{p_slug:slug,p_name:name,p_color:color,p_hex:hex,p_price:price,p_description:str(b.description,1000),p_quantities:quantities});
        if(e) throw e;
        return json({ok:true});
      }

      if (req.method === "GET" && route === "admin/data") {
        return await adminData();
      }

      if (req.method === "POST" && route === "admin/stock") {
        return await adminSetStock(req);
      }

      if (req.method === "POST" && route === "admin/purchase") {
        return await adminRegisterPurchase(req);
      }

      if (req.method === "GET" && route === "admin/purchases") {
        return await adminPurchases();
      }

      if (req.method === "POST" && route === "admin/order-status") {
        return await adminOrderStatus(req);
      }
    }

    return error("Ruta no encontrada: " + route, 404);

  } catch (e) {
    console.error(
      "ERROR WW API:",
      e instanceof Error ? e.stack : JSON.stringify(e)
    );

    return error(
      e instanceof Error
        ? e.message
        : "Error interno del servidor.",
      400
    );
  }
});