/* WIDE WEAR — API de la tienda y del panel (Supabase Edge Function).

   Público
     GET  bootstrap            todo lo que la tienda necesita para arrancar, en un solo pedido
     GET  catalog | stock      compatibilidad con la versión anterior de la tienda
     POST order                registra un pedido: recalcula precios y descuenta stock
                               con tarjeta y Mercado Pago activo, devuelve el enlace de pago
     POST mp-webhook           aviso de pago de Mercado Pago (llega reenviado por bright-function)
     POST visit                registra una página vista (sin datos personales)

   Administración (sesión de Supabase + fila en admin_users)
     GET  admin/data           modelos, variantes con stock, pedidos y contenido
     POST admin/stock          fija la cantidad de una variante
     POST admin/order-status   cambia el estado de un pedido (cancelar repone stock)
     POST admin/model          crea un modelo
     POST admin/model-update   precio, descripción, guía de talles y visibilidad de un modelo
     POST admin/color          agrega un color a un modelo
     POST admin/settings       precios, promoción, textos y guía de talles
     POST admin/purchase       registra una compra de mercadería
     GET  admin/purchases      historial de compras
     POST admin/mp-sync        consulta a Mercado Pago el pago de un pedido
     POST admin/mp-refund      devuelve el pago de un pedido cancelado
     POST admin/mp             modo (apagado, prueba, producción) y credenciales de Mercado Pago
     POST admin/expense        registra un gasto (mercadería, publicidad, otros)
     POST admin/expense-delete borra un gasto
     GET  admin/visits?days=   resumen de visitas de los últimos 7, 30 o 90 días

   Precios, promoción y textos viven en la tabla site_settings; los modelos, en products.
   Las credenciales de Mercado Pago viven en mp_config y nunca salen de esta función. */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("Faltan las variables de entorno de Supabase.");

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const FUNCTION_NAMES = ["ww-api", "rapid-handler"];
const PHOTO_BUCKET = "product-photos";
const SIZES = ["S", "M", "L", "XL", "XXL"];
const NUMERIC = ["36","38","40","42","44","46","48","50"];
const sizesFor = (type: unknown) => type === "numeric" ? NUMERIC : SIZES;
const productSizes = (p: Product) => [...new Set([...sizesFor(p.sizeType), ...p.variants.filter(v => v.active && v.qty > 0).map(v => v.size)])];
const PAYMENTS: Record<string, string> = { debito: "Débito", credito: "Crédito", efectivo: "Efectivo", transferencia: "Transferencia" };
const DELIVERIES: Record<string, string> = { retiro: "Retiro", envio: "Envío a domicilio" };
const STATUSES = ["pendiente", "confirmado", "pagado", "entregado", "cancelado"];
const IMAGE_EXT = /\.(avif|gif|jpe?g|png|webp)$/i;

const DEFAULT_PRICING = { list: 39900, promoPercent: 15, promoMethods: ["efectivo", "transferencia"], maxPerLine: 10, promoActive: true };
const DEFAULT_CONTENT = {
  promoTile: {"photos": [] as string[], "show": true, "kicker": "Lanzamiento WIDE WEAR", "title": "", "subtitle": "En efectivo y transferencia", "button": "Ver toda la tienda →", "showButton": true, "background": "#000000", "color": "#ffffff", "opacity": 100, "align": "left"},
  banner: "", promoSpecial: "", heroImage: "", envioGratis: false, retiroNote: "", envioNote: "",
  email: "", transferAlias: "", transferTitular: "",
  info: { envios: "", pagos: "", cambios: "", devoluciones: "" },
};
const DEFAULT_SIZE_GUIDE = { note: "", columns: [] as string[], rows: [] as string[][] };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

/* ---------- respuestas y utilidades ---------- */

/** Error con mensaje pensado para mostrarle a la persona. Cualquier otro error se responde como 500 genérico. */
class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const fail = (status: number, message: string) => new HttpError(status, message);

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const str = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const vkey = (slug: string, color: string, size: string) => `${slug}|${color}|${size}`;
const one = (v: any) => (Array.isArray(v) ? v[0] : v);

/* ---------- límite de uso ---------- */

/**
 * Huella de quien hace el pedido: el IP mezclado con la fecha y una clave del servidor. No se guarda
 * el IP, y la huella cambia cada día. cf-connecting-ip lo pone Cloudflare y no se puede falsear.
 */
async function callerKey(req: Request) {
  const ip = req.headers.get("cf-connecting-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (!ip) return null;
  const day = new Date().toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ip}|${day}|${SERVICE_KEY}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** true si todavía hay lugar para un intento más. Ante una falla del contador deja pasar: mejor eso que frenar ventas. */
async function allowed(key: string | null, bucket: string, limit: number, seconds: number) {
  if (!key) return true;
  const { data, error } = await db.rpc("ww_rate_hit", { p_bucket: bucket, p_key: key, p_limit: limit, p_seconds: seconds });
  if (error) { console.error("límite de uso:", error.message); return true; }
  return data !== false;
}

async function readJson(req: Request) {
  try { return (await req.json()) ?? {}; }
  catch { throw fail(400, "Pedido mal formado."); }
}

function orderId() {
  const d = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(2, 10).replace(/-/g, "");   // fecha de Argentina
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(4));
  return `WW-${d}-${Array.from(rnd, (b) => abc[b % abc.length]).join("")}`;
}

/* ---------- configuración (site_settings) ---------- */

async function loadSettings() {
  const { data, error } = await db.from("site_settings").select("key,value");
  if (error) throw error;
  const by: Record<string, any> = {};
  for (const row of data || []) by[row.key] = row.value;
  const content = { ...DEFAULT_CONTENT, ...(by.content || {}) };
  content.promoTile = { ...DEFAULT_CONTENT.promoTile, ...(content.promoTile || {}) };
  content.info = { ...DEFAULT_CONTENT.info, ...((by.content || {}).info || {}) };
  return {
    pricing: { ...DEFAULT_PRICING, ...(by.pricing || {}) },
    content,
    sizeGuide: { ...DEFAULT_SIZE_GUIDE, ...(by.size_guide || {}) },
  };
}

/* ---------- catálogo ---------- */

type SizeGuide = { note: string; columns: string[]; rows: string[][] };

/** Deja una guía de talles en su forma válida: hasta 8 columnas y 20 filas de texto corto. */
function cleanSizeGuide(g: any): SizeGuide {
  const columns = (Array.isArray(g?.columns) ? g.columns : []).slice(0, 8).map((x: unknown) => str(x, 40));
  const rows = (Array.isArray(g?.rows) ? g.rows : []).slice(0, 20)
    .map((r: unknown) => (Array.isArray(r) ? r : []).slice(0, columns.length).map((x: unknown) => str(x, 40)));
  return { note: str(g?.note, 500), columns, rows };
}
const hasSizeGuide = (g: SizeGuide | null) => !!g && g.columns.length > 0 && g.rows.length > 0;

type Variant = { id: string; color: string; hex: string; size: string; qty: number; active: boolean };
type Product = {
  id: string; sku: string; slug: string; name: string; description: string; price: number; active: boolean;
  cost: number | null;                               // costo de proveedor por prenda; nunca se envía a la tienda
  n: string; variants: Variant[]; categoryId: string | null; sizeType: string;
  sizeGuide: SizeGuide | null;                       // propia del modelo; si no tiene, la tienda usa la general
};

async function loadCategories() {
  const { data, error } = await db.from("product_categories").select("id,name,size_type").order("name");
  if (error) throw error;
  return data || [];
}
async function categoryId(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const id = String(value);
  if (!(await loadCategories()).some(c => c.id === id)) throw fail(400, "Categoría inexistente.");
  return id;
}
async function adminCategory(req: Request) {
  const b = await readJson(req);
  const id = await categoryId(b.id);
  const name = str(b.name, 60);
  const size_type = b.sizeType === "numeric" ? "numeric" : "letters";
  if (b.remove === true && !id) throw fail(400, "Elegí una categoría.");
  if (b.remove !== true && !name) throw fail(400, "Ingresá un nombre.");
  const result = b.remove === true ? await db.from("product_categories").delete().eq("id", id)
    : id ? await db.from("product_categories").update({ name, size_type }).eq("id", id)
    : await db.from("product_categories").insert({ name, size_type });
  if (result.error?.code === "23505") throw fail(409, "La categoría ya existe.");
  if (result.error) throw result.error;
  return json({ ok: true });
}

async function loadProducts(includeInactive = false): Promise<Product[]> {
  let query = db.from("products")
    .select("id,sku,slug,name,description,price,cost,active,sort_order,size_guide,category_id,product_categories(size_type),product_variants(id,active,colors(name,hex_code),sizes(name),inventory(quantity))")
    .order("sort_order");
  if (!includeInactive) query = query.eq("active", true);
  const { data, error } = await query;
  if (error) throw error;

  return (data || []).filter((p: any) => p.slug).map((p: any, i: number) => ({
    id: p.id, sku: p.sku, slug: p.slug, name: p.name, description: p.description || "", price: p.price, active: p.active,
    cost: p.cost ?? null, categoryId: p.category_id ?? null, sizeType: one(p.product_categories)?.size_type ?? "letters",
    n: String(i + 1).padStart(2, "0"),
    sizeGuide: p.size_guide ? cleanSizeGuide(p.size_guide) : null,
    variants: (p.product_variants || []).map((v: any) => {
      const c = one(v.colors), s = one(v.sizes), inv = one(v.inventory);
      return { id: v.id, color: c?.name || "", hex: c?.hex_code || "#777777", size: s?.name || "", qty: Number(inv?.quantity ?? 0), active: !!v.active };
    }).filter((v: Variant) => v.color && v.size),
  }));
}

/** Colores de un modelo, en el orden en que aparecen sus variantes activas. */
function colorsOf(p: Product) {
  const colors = new Map<string, { name: string; hex: string }>();
  for (const v of p.variants) if (v.active && !colors.has(v.color)) colors.set(v.color, { name: v.color, hex: v.hex });
  return [...colors.values()];
}
const variantOf = (p: Product, color: string, size: string) =>
  p.variants.find((v) => v.active && v.color === color && v.size === size);

async function photosOf(slug: string): Promise<string[]> {
  const { data, error } = await db.storage.from(PHOTO_BUCKET).list(slug, { limit: 200, sortBy: { column: "name", order: "asc" } });
  if (error) { console.error("No se pudieron listar las fotos de", slug, error.message); return []; }
  const rank = (name: string) => (/^AAfoto(?:-|\.|$)/i.test(name) ? 0 : /^foto(\.[^.]+)?$/i.test(name) ? 1 : 2);
  return (data || [])
    .filter((f: any) => f?.name && (IMAGE_EXT.test(f.name) || /^image\//i.test(f.metadata?.mimetype || "")))
    .sort((a: any, b: any) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, "es", { numeric: true, sensitivity: "base" }))
    .map((f: any) => `${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/${encodeURIComponent(slug)}/${encodeURIComponent(f.name)}?v=${encodeURIComponent(f.updated_at || f.created_at || f.id || "1")}`);
}

/** Forma pública de un modelo: todos los talles por color, con `available` según el stock. */
function publicProduct(p: Product, photos: string[]) {
  return {
    categoryId: p.categoryId, slug: p.slug, n: p.n, name: p.name, description: p.description, price: p.price, photos,
    sizeGuide: hasSizeGuide(p.sizeGuide) ? p.sizeGuide : null,
    colors: colorsOf(p).map((c) => ({
      ...c,
      sizes: productSizes(p).map((size) => ({ size, available: (variantOf(p, c.name, size)?.qty ?? 0) > 0 })),
    })),
  };
}

async function bootstrap() {
  // Si la configuración de Mercado Pago no se puede leer, la tienda abre igual, sin cobro con tarjeta.
  const quietMp = loadMp().catch((e) => { console.error("mp_config:", e?.message ?? e); return null; });
  const [settings, products, mp] = await Promise.all([loadSettings(), loadProducts(), quietMp]);
  const visible = products.filter((p) => colorsOf(p).length);
  const photos = await Promise.all(visible.map((p) => photosOf(p.slug)));
  return json({
    pricing: settings.pricing,
    content: settings.content,
    sizeGuide: settings.sizeGuide,
    mp: mp ? activeMode(mp) : "off",                                           // "off" | "test" | "live"
    categories: await loadCategories(),
    products: visible.map((p, i) => publicProduct(p, photos[i])),
  });
}

/* Compatibilidad: la tienda anterior pedía catálogo y stock por separado. */
async function legacyCatalog() {
  const [settings, products] = await Promise.all([loadSettings(), loadProducts()]);
  const { promoActive, ...pricing } = settings.pricing;
  return json({
    promoActive, pricing,
    products: products.filter((p) => colorsOf(p).length).map((p) => ({
      categoryId: p.categoryId, slug: p.slug, n: p.n, name: p.name, description: p.description, price: p.price, photos: [],
      colors: colorsOf(p).map((c) => ({ ...c, sizes: productSizes(p) })),
    })),
  });
}
async function legacyStock() {
  const available: Record<string, boolean> = {};
  for (const p of await loadProducts()) for (const v of p.variants) if (v.active) available[vkey(p.slug, v.color, v.size)] = v.qty > 0;
  return json({ available });
}

/* ---------- pedido ---------- */

async function createOrder(req: Request) {
  const body = await readJson(req);
  if (body.website) return json({ ok: true });                      // campo trampa: lo completan los bots

  if (!Object.hasOwn(PAYMENTS, body.payment)) throw fail(400, "Elegí un medio de pago.");
  if (!Object.hasOwn(DELIVERIES, body.delivery)) throw fail(400, "Elegí un método de entrega.");
  const card = ["credito", "debito"].includes(body.payment);
  // Mercado Pago: en producción cobra toda tarjeta; en prueba, solo si la tienda se abrió con ?mp_test=1.
  const mpConfig = card ? await loadMp() : null;
  const active = mpConfig ? activeMode(mpConfig) : "off";
  const mpMode: MpMode | null = active === "live" ? "live" : active === "test" && body.mpTest === true ? "test" : null;
  if (card && body.mpTest === true && !mpMode) throw fail(400, "Mercado Pago de prueba no está habilitado.");
  const mp = mpMode !== null;
  const key = str(body.requestId, 36);
  if (mp && !UUID.test(key)) throw fail(mpMode === "live" ? 409 : 400, mpMode === "live" ? "Actualizá la página para pagar con tarjeta." : "Identificador de pago inválido.");
  const pickup = body.delivery === "retiro";

  const c = body.customer || {};
  const customer = {
    nombre: str(c.nombre, 80), tel: str(c.tel, 30), mail: str(c.mail, 120),
    prov: str(c.prov, 60), loc: str(c.loc, 80),
    dir: pickup ? "" : str(c.dir, 120), cp: pickup ? "" : str(c.cp, 10),   // con retiro no se pide domicilio
  };
  if (customer.nombre.length < 3 || !customer.nombre.includes(" ")) throw fail(400, "Ingresá nombre y apellido.");
  if (customer.tel.replace(/\D/g, "").length < 8) throw fail(400, "Ingresá un teléfono válido.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(customer.mail)) throw fail(400, "Ingresá un correo válido.");
  if (!customer.prov || customer.loc.length < 2) throw fail(400, "Completá provincia y localidad.");
  if (!pickup && customer.dir.length < 4) throw fail(400, "Ingresá tu dirección.");
  if (!pickup && !/^[A-Za-z0-9 ]{4,8}$/.test(customer.cp)) throw fail(400, "Ingresá un código postal válido.");

  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 30) throw fail(400, "El carrito está vacío.");

  const [settings, products] = await Promise.all([loadSettings(), loadProducts()]);
  const pricing = settings.pricing;
  const max = Math.min(10, Number(pricing.maxPerLine) || 10);         // ww_create_order rechaza más de 10 por línea
  const discounted = pricing.promoActive && pricing.promoMethods.includes(body.payment);

  const merged = new Map<string, { p: Product; color: string; size: string; qty: number }>();
  for (const item of body.items) {
    const p = products.find((x) => x.slug === item?.slug);
    const v = p && variantOf(p, String(item.color), String(item.size));
    const qty = Math.floor(Number(item?.qty));
    if (!p || !v || !(qty >= 1)) throw fail(400, "Hay un producto inválido en el carrito.");
    const key = vkey(p.slug, v.color, v.size);
    merged.set(key, { p, color: v.color, size: v.size, qty: Math.min(max, (merged.get(key)?.qty || 0) + qty) });
  }

  const lines = [...merged.values()].map(({ p, color, size, qty }) => {
    const listUnit = p.price;
    const unit = discounted ? Math.round((listUnit * (1 - pricing.promoPercent / 100)) / 100) * 100 : listUnit;
    return { productSku: p.sku, slug: p.slug, name: p.name, color, size, qty, listUnit, unit, subtotal: unit * qty };
  });
  const list = lines.reduce((sum, l) => sum + l.listUnit * l.qty, 0);
  const total = lines.reduce((sum, l) => sum + l.subtotal, 0);

  const order = {
    id: "", createdAt: new Date().toISOString(), status: "pendiente", customer,
    delivery: { id: body.delivery, label: DELIVERIES[body.delivery] },
    payment: { id: body.payment, label: PAYMENTS[body.payment], ...(mp ? { mp_mode: mpMode, ...(mpMode === "test" ? { mp_test: true } : {}), mp_status: "creating" } : {}) },
    items: lines.map(({ productSku: _sku, ...rest }) => rest),
    totals: { list, discount: list - total, total },
  };

  // Hasta 5 pedidos cada 10 minutos y 12 por día desde una misma conexión. Se responde 409 porque la
  // tienda muestra ese mensaje; con otro código armaría un resumen para enviar a mano.
  const caller = await callerKey(req);
  if (!(await allowed(caller, "order-10m", 5, 600)) || !(await allowed(caller, "order-day", 12, 86400))) {
    throw fail(409, "Recibimos varios pedidos seguidos desde tu conexión. Esperá unos minutos o escribinos para terminar la compra.");
  }

  // El código de pedido es aleatorio: si justo choca con uno existente, se prueba con otro.
  for (let attempt = 0; ; attempt++) {
    order.id = mp ? `MP-${key}` : orderId();
    const { items: _items, ...header } = order;
    const { error } = await db.rpc("ww_create_order", { p_order: header, p_items: lines });
    if (!error) break;
    if (error.code === "23505" && mp) {
      const {data: old, error: lookup} = await db.from("orders").select("*").eq("order_code", order.id).single();
      if (lookup || !orderMode(old?.payment) || old.customer.mail !== customer.mail || old.payment.id !== body.payment || old.status === "cancelado") throw fail(409, "No se puede reutilizar este intento.");
      return await startMp(old.order_code, old.customer.mail, old.totals.total, old.payment, key);
    }
    if (error.code === "23505" && attempt < 3) continue;
    if (error.message.includes("STOCK_INSUFICIENTE")) {
      const name = error.message.split("STOCK_INSUFICIENTE:")[1]?.trim();
      throw fail(409, name ? `${name}: no queda stock suficiente.` : "No queda stock suficiente.");
    }
    console.error("No se pudo registrar el pedido:", error);
    throw fail(500, "No pudimos registrar el pedido. Probá de nuevo.");
  }
  if (mp) return await startMp(order.id, customer.mail, total, order.payment, key);
  return json({ ok: true, order });
}

/* ---------- Mercado Pago ---------- */

type MpMode = "test" | "live";
type MpConfig = { mode: "off" | MpMode; test: MpKeys; live: MpKeys };
type MpKeys = { token: string; secret: string; account: string; fromEnv: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MP_API = "https://api.mercadopago.com";
const STORE_URL = "https://widewear.github.io/WIDE-WEAR/";

/** Configuración de Mercado Pago: la del panel (tabla mp_config) y, si falta, las variables de la función. */
async function loadMp(): Promise<MpConfig> {
  const { data, error } = await db.from("mp_config").select("*").eq("id", 1).maybeSingle();
  if (error) throw error;
  const envToken = Deno.env.get("MP_ACCESS_TOKEN") || "", envSecret = Deno.env.get("MP_WEBHOOK_SECRET") || "";
  return {
    mode: data?.mode ?? (Deno.env.get("MP_MODE") === "test" ? "test" : "off"),
    test: { token: data?.test_token || envToken, secret: data?.test_secret || envSecret, account: data?.test_account || "", fromEnv: !data?.test_token && !!envToken },
    live: { token: data?.live_token || "", secret: data?.live_secret || "", account: data?.live_account || "", fromEnv: false },
  };
}

/** Modo en el que la tienda cobra de verdad: sin credenciales para el modo elegido, Mercado Pago queda apagado. */
const activeMode = (c: MpConfig) => (c.mode !== "off" && c[c.mode].token ? c.mode : "off");

/** Modo con el que se creó un pedido. Los primeros pedidos de prueba solo tienen mp_test. */
const orderMode = (payment: any): MpMode | null =>
  payment?.mp_mode === "live" || payment?.mp_mode === "test" ? payment.mp_mode : payment?.mp_test ? "test" : null;

const mpHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

async function startMp(code: string, email: string, total: number, payment: any, key: string) {
  if (payment.mp_url) return json({ ok: true, checkout_url: payment.mp_url, order_code: code });
  const mode = orderMode(payment)!;
  const token = (await loadMp())[mode].token;
  if (!token) throw fail(409, "Mercado Pago no está configurado.");
  const response = await fetch(`${MP_API}/v1/orders`, {
    method: "POST", headers: { ...mpHeaders(token), "X-Idempotency-Key": key },
    body: JSON.stringify({
      type: "online", processing_mode: "manual", total_amount: Number(total).toFixed(2), external_reference: code, payer: { email },
      description: mode === "test" ? "WIDE WEAR - prueba" : "WIDE WEAR", expiration_time: "PT15M",
      config: { online: { success_url: STORE_URL + "?mp=success", failure_url: STORE_URL + "?mp=failure", pending_url: STORE_URL + "?mp=pending", auto_return: "all" } },
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.id || !result.checkout_url) {
    console.error("MP create", response.status, result.error);
    throw fail(409, "No se pudo abrir Mercado Pago. Reintentá sin cambiar el carrito; tu pedido quedó reservado.");
  }
  const url = new URL(result.checkout_url);
  if (url.protocol !== "https:" || url.hostname !== "www.mercadopago.com.ar") throw fail(500, "URL de pago inesperada.");
  const { error } = await db.from("orders").update({ payment: { ...payment, mp_id: result.id, mp_url: url.href, mp_status: "created" } }).eq("order_code", code);
  if (error) throw error;
  return json({ ok: true, checkout_url: url.href, order_code: code });
}

/** Trae de Mercado Pago la orden de un pedido y verifica que sea la suya. */
async function fetchMpOrder(o: any, token: string) {
  const r = await fetch(`${MP_API}/v1/orders/${encodeURIComponent(o.payment.mp_id)}`, { headers: mpHeaders(token) });
  if (!r.ok) throw fail(502, "No se pudo consultar Mercado Pago.");
  const m = await r.json();
  if (m.id !== o.payment.mp_id || m.external_reference !== o.order_code || m.currency !== "ARS" || Number(m.total_amount) !== Number(o.totals.total)) {
    throw fail(409, "La orden de Mercado Pago no coincide con el pedido.");
  }
  return m;
}

const mpPaid = (m: any, o: any) => m.status === "processed" && m.status_detail === "accredited" && Number(m.total_paid_amount) === Number(o.totals.total);

/**
 * Guarda en el pedido el estado que informa Mercado Pago. Un pago acreditado pasa el pedido a "pagado";
 * un pedido cancelado no cambia de estado, pero queda registrado que su pago está en Mercado Pago.
 * Devuelve false si otro proceso modificó el pedido al mismo tiempo.
 */
async function recordMp(o: any, m: any, extra: Record<string, unknown> = {}) {
  const paid = mpPaid(m, o);
  const { data, error } = await db.from("orders").update({
    payment: { ...o.payment, mp_status: m.status, mp_detail: m.status_detail, ...extra },
    updated_at: new Date().toISOString(),
    ...(paid && ["pendiente", "confirmado"].includes(o.status) ? { status: "pagado" } : {}),
  }).eq("id", o.id).eq("status", o.status).select("id");
  if (error) throw error;
  return { paid, saved: !!data?.length };
}

async function mpOrderForAdmin(req: Request) {
  const body = await readJson(req);
  const { data: o, error } = await db.from("orders").select("*").eq("order_code", str(body.id, 40)).single();
  const mode = orderMode(o?.payment);
  if (error || !mode || !o.payment.mp_id) throw fail(400, "El pedido no tiene una orden de Mercado Pago registrada.");
  const token = (await loadMp())[mode].token;
  if (!token) throw fail(400, mode === "test" ? "Faltan las credenciales de prueba de Mercado Pago." : "Faltan las credenciales de producción de Mercado Pago.");
  return { o, token };
}

async function syncMp(req: Request) {
  const { o, token } = await mpOrderForAdmin(req);
  const m = await fetchMpOrder(o, token);
  const { paid, saved } = await recordMp(o, m);
  if (!saved) throw fail(409, "El pedido cambió mientras se consultaba. Probá de nuevo.");
  return json({ ok: true, status: m.status, paid });
}

/** Devuelve al comprador el pago completo de un pedido cancelado. */
async function refundMp(req: Request) {
  const { o, token } = await mpOrderForAdmin(req);
  if (o.status !== "cancelado") throw fail(400, "Cancelá el pedido antes de devolver el pago.");
  if (o.payment.mp_refunded_at) throw fail(409, "Este pago ya fue devuelto.");
  const m = await fetchMpOrder(o, token);
  if (!mpPaid(m, o)) {
    await recordMp(o, m);
    throw fail(409, `Mercado Pago no tiene un pago acreditado para devolver (estado: ${str(m.status, 30)}).`);
  }
  const r = await fetch(`${MP_API}/v1/orders/${encodeURIComponent(o.payment.mp_id)}/refund`, {
    method: "POST", headers: { ...mpHeaders(token), "X-Idempotency-Key": crypto.randomUUID() },
  });
  const result = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("MP refund", r.status, JSON.stringify(result.errors ?? result.error ?? result.message ?? "").slice(0, 500));
    throw fail(502, "Mercado Pago rechazó la devolución. Revisá que la cuenta tenga saldo disponible y probá de nuevo.");
  }
  // El estado final se lee de Mercado Pago; si esa consulta falla, vale la respuesta de la devolución.
  const after = await fetchMpOrder(o, token).catch(() => ({ status: result.status ?? "refunded", status_detail: result.status_detail ?? "refunded" }));
  const { saved } = await recordMp(o, after, { mp_refunded_at: new Date().toISOString(), mp_refunded_amount: Number(o.totals.total) });
  if (!saved) throw fail(409, "El pago se devolvió, pero el pedido cambió mientras tanto. Actualizá el panel y verificá el pago.");
  return json({ ok: true, status: after.status });
}

/** Aviso de pago de Mercado Pago. Lo recibe la función bright-function y lo reenvía acá sin tocarlo. */
async function mpWebhook(req: Request) {
  const reply = (status: number, message: string) => json({ message }, status);
  const config = await loadMp();
  const id = new URL(req.url).searchParams.get("data.id");
  const rid = req.headers.get("x-request-id");
  const parts = Object.fromEntries((req.headers.get("x-signature") || "").split(",").map((s) => s.trim().split("=", 2)));
  if (!id || !rid || !/^\d+$/.test(parts.ts || "") || !/^[a-f0-9]{64}$/i.test(parts.v1 || "")) return reply(401, "Invalid signature");

  // La firma dice con qué credenciales se generó el aviso: las de prueba o las de producción.
  const enc = new TextEncoder();
  const signature = Uint8Array.from(parts.v1.match(/../g)!, (s: string) => parseInt(s, 16));
  const manifest = enc.encode(`id:${id.toLowerCase()};request-id:${rid};ts:${parts.ts};`);
  let mode: MpMode | null = null;
  for (const candidate of ["live", "test"] as MpMode[]) {
    const secret = config[candidate].secret;
    if (!secret) continue;
    const hmac = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (await crypto.subtle.verify("HMAC", hmac, signature, manifest)) { mode = candidate; break; }
  }
  if (!mode) return reply(401, "Invalid signature");
  const token = config[mode].token;
  if (!token) return reply(503, "Configuration missing");

  const body = await req.json().catch(() => ({}));
  if (body.type !== "order" || String(body.data?.id).toLowerCase() !== id.toLowerCase()) return reply(400, "Invalid event");
  const r = await fetch(`${MP_API}/v1/orders/${encodeURIComponent(id)}`, { headers: mpHeaders(token) });
  if (!r.ok) return reply(502, "Order lookup failed");
  const m = await r.json();
  const { data: o, error } = await db.from("orders").select("id,order_code,status,payment,totals").eq("order_code", str(m.external_reference, 40)).maybeSingle();
  if (error) throw error;
  if (!o) return reply(200, "Unrelated order");
  if (orderMode(o.payment) !== mode || !o.payment.mp_id) return reply(503, "Order not linked yet");
  if (String(m.id).toLowerCase() !== id.toLowerCase() || m.id !== o.payment.mp_id || m.currency !== "ARS" || Number(m.total_amount) !== Number(o.totals.total)) return reply(409, "Order mismatch");
  const { saved } = await recordMp(o, m);
  return saved ? reply(200, "OK") : reply(503, "Concurrent update; retry");
}

/** Lo que el panel puede ver de la configuración: nunca las credenciales, solo si están y cómo terminan. */
function mpSummary(c: MpConfig) {
  const keys = (k: MpKeys) => ({ hasToken: !!k.token, tokenEnd: k.token ? k.token.slice(-4) : "", hasSecret: !!k.secret, account: k.account, fromEnv: k.fromEnv });
  return { mode: c.mode, active: activeMode(c), test: keys(c.test), live: keys(c.live), webhookUrl: `${SUPABASE_URL}/functions/v1/bright-function` };
}

/** Pregunta a Mercado Pago de quién es un token. Rechaza los que Mercado Pago no reconoce. */
async function mpAccount(token: string) {
  const r = await fetch(`${MP_API}/users/me`, { headers: mpHeaders(token) }).catch(() => null);
  if (!r) throw fail(502, "No se pudo consultar Mercado Pago. Probá de nuevo.");
  if (r.status === 401 || r.status === 403) throw fail(400, "Mercado Pago no reconoce ese Access Token.");
  if (!r.ok) throw fail(502, "No se pudo consultar Mercado Pago. Probá de nuevo.");
  const me = await r.json().catch(() => ({}));
  return { name: str(me.nickname || me.id || "", 80), isTestUser: Array.isArray(me.tags) && me.tags.includes("test_user") };
}

async function adminSaveMp(req: Request) {
  const b = await readJson(req);
  if (!["off", "test", "live"].includes(b.mode)) throw fail(400, "Elegí un modo.");
  const current = await loadMp();
  const row: Record<string, unknown> = { id: 1, mode: b.mode, updated_at: new Date().toISOString() };
  const warnings: string[] = [];

  for (const mode of ["test", "live"] as MpMode[]) {
    const label = mode === "test" ? "de prueba" : "de producción";
    const token = str(b[mode + "Token"], 300), secret = str(b[mode + "Secret"], 300);
    if (token) {
      if (!/^(APP_USR|TEST)-[A-Za-z0-9_-]{20,}$/.test(token)) throw fail(400, `El Access Token ${label} no tiene el formato de Mercado Pago (empieza con APP_USR-).`);
      const account = await mpAccount(token);
      if (mode === "live" && account.isTestUser) throw fail(400, "Ese Access Token es de una cuenta de prueba: no sirve para producción.");
      if (mode === "test" && !account.isTestUser) warnings.push("El Access Token de prueba no parece de una cuenta de prueba: revisá que no sea el de producción.");
      row[mode + "_token"] = token;
      row[mode + "_account"] = account.name;
    }
    if (secret) {
      if (secret.length < 16 || /\s/.test(secret)) throw fail(400, `La clave secreta ${label} no es válida.`);
      row[mode + "_secret"] = secret;
    }
  }
  if (b.mode === "live" && !(row.live_token || current.live.token)) throw fail(400, "Para pasar a producción cargá primero el Access Token de producción.");
  if (b.mode === "live" && !(row.live_secret || current.live.secret)) warnings.push("Falta la clave secreta de producción: los pagos no se van a marcar solos, habrá que usar «Verificar pago».");

  const { error } = await db.from("mp_config").upsert(row);
  if (error) throw error;
  return json({ ok: true, mp: mpSummary(await loadMp()), warnings });
}

/* ---------- administración ---------- */

async function requireAdmin(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw fail(401, "Sesión no iniciada.");
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) throw fail(401, "Sesión inválida o vencida.");
  const { data: admin, error: adminError } = await db.from("admin_users").select("user_id").eq("user_id", data.user.id).maybeSingle();
  if (adminError) throw adminError;
  if (!admin) throw fail(403, "No tenés permisos de administrador.");
  return data.user;
}

/**
 * Pedidos con tarjeta que nunca se pagaron. El enlace de Mercado Pago vence a los 15 minutos; pasados 20,
 * se consulta a Mercado Pago y, si no hay pago, el pedido se cancela. Si resulta que sí se pagó, queda pagado.
 * No toca stock: un pedido sin pagar no lo descuenta. Se ejecuta al abrir el panel.
 */
async function expireMpOrders() {
  const cutoff = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const { data, error } = await db.from("orders").select("*").eq("status", "pendiente").lt("created_at", cutoff).order("created_at").limit(50);
  if (error) throw error;
  const stale = (data || []).filter((o: any) => orderMode(o.payment));
  if (!stale.length) return;
  const config = await loadMp();
  for (const o of stale) {
    try {
      let payment = o.payment;
      if (payment.mp_id) {
        const token = config[orderMode(payment)!].token;
        if (!token) continue;                                        // sin credenciales no se puede saber: no se toca
        const m = await fetchMpOrder(o, token);
        const dead = ["created", "expired", "canceled", "cancelled", "failed"].includes(m.status);
        if (mpPaid(m, o) || !dead) { await recordMp(o, m); continue; }
        payment = { ...payment, mp_status: m.status, mp_detail: m.status_detail };
      }
      const { error: cancelError } = await db.rpc("ww_update_order_status", { p_order_code: o.order_code, p_status: "cancelado" });
      if (cancelError) throw cancelError;
      await db.from("orders").update({ payment: { ...payment, mp_expired: true } }).eq("id", o.id);
    } catch (e) {
      console.error("vencimiento de pedido", o.order_code, e instanceof Error ? e.message : e);
    }
  }
}

async function adminData() {
  // Con un tope de 4 segundos: si Mercado Pago tarda, el panel abre igual y se reintenta la próxima vez.
  await Promise.race([
    expireMpOrders().catch((e) => console.error("vencimientos:", e instanceof Error ? e.message : e)),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
  const [settings, products, mp, expensesRes, ordersRes] = await Promise.all([
    loadSettings(),
    loadProducts(true),
    loadMp(),
    db.from("expenses").select("id,spent_on,category,description,amount").order("spent_on", { ascending: false }).order("created_at", { ascending: false }).limit(1000),
    db.from("orders").select("*, order_items(*)").order("created_at", { ascending: false }).limit(300),
  ]);
  if (ordersRes.error) throw ordersRes.error;
  if (expensesRes.error) throw expensesRes.error;

  const variants = products.filter((p) => p.active).flatMap((p) =>
    colorsOf(p).flatMap((c) => productSizes(p).map((size) => {
      const v = variantOf(p, c.name, size);
      return { id: v?.id ?? null, key: vkey(p.slug, c.name, size), slug: p.slug, name: p.name, color: c.name, size, qty: v?.qty ?? 0 };
    })));

  const orders = (ordersRes.data || []).map((o: any) => ({
    id: o.order_code, createdAt: o.created_at, updatedAt: o.updated_at, status: o.status,
    stockConflict: o.stock_conflict === true,                       // pagado, pero no había stock para descontar
    customer: o.customer, delivery: o.delivery, payment: o.payment, totals: o.totals,
    items: (o.order_items || []).map((i: any) => ({
      slug: i.product_slug, name: i.product_name, color: i.color_name, size: i.size_label,
      qty: i.quantity, listUnit: i.list_unit_price, unit: i.unit_price, subtotal: i.subtotal,
    })),
  }));

  return json({
    variants, orders, categories: await loadCategories(),
    products: products.map((p) => ({ categoryId: p.categoryId, slug: p.slug, name: p.name, price: p.price, cost: p.cost, description: p.description, active: p.active, colors: colorsOf(p), sizeGuide: p.sizeGuide })),
    settings,
    mp: mpSummary(mp),
    expenses: (expensesRes.data || []).map((e: any) => ({ id: e.id, date: e.spent_on, category: e.category, description: e.description, amount: e.amount })),
  });
}

async function adminSetStock(req: Request) {
  const body = await readJson(req);
  const [slug, color, size, extra] = str(body.key, 200).split("|");
  if (!slug || !color || !size || extra !== undefined) throw fail(400, "Variante inválida.");

  const p = (await loadProducts()).find((x) => x.slug === slug);
  if (!p) throw fail(404, "Producto inexistente.");
  if (!productSizes(p).includes(size) || !colorsOf(p).some((c) => c.name === color)) throw fail(400, "Variante inválida.");

  const qty = body.qty === null || body.qty === "" || body.qty === undefined ? 0 : Math.floor(Number(body.qty));
  if (!(qty >= 0 && qty <= 9999)) throw fail(400, "La cantidad debe ser un número entre 0 y 9999.");

  const { data: variantId, error } = await db.rpc("ww_ensure_variant", { p_name: p.name, p_color: color, p_size: size });
  if (error) throw error;
  const { error: setError } = await db.rpc("ww_set_stock", { p_variant_id: variantId, p_quantity: qty });
  if (setError) throw setError;
  return json({ ok: true, key: vkey(slug, color, size), qty });
}

async function adminOrderStatus(req: Request) {
  const body = await readJson(req);
  if (!STATUSES.includes(body.status)) throw fail(400, "Estado inválido.");
  const {data: existing, error: lookup} = await db.from("orders").select("payment,status").eq("order_code",str(body.id,40)).single();
  if(lookup) throw lookup;
  // Pedido de Mercado Pago: "pagado" lo marca solo la verificación con Mercado Pago, nunca el panel.
  // Se puede cancelar siempre (devuelve el stock; no devuelve el dinero) y, una vez pagado, marcar entregado.
  if (orderMode(existing.payment) && body.status !== "cancelado" && !(existing.status === "pagado" && body.status === "entregado")) {
    throw fail(400, existing.status === "pagado" ? "Un pedido pagado por Mercado Pago solo puede pasar a entregado o cancelado." : "Pedido de Mercado Pago sin pago acreditado: verificá el pago o cancelalo.");
  }
  const { data, error } = await db.rpc("ww_update_order_status", { p_order_code: str(body.id, 40), p_status: body.status });
  if (error) {
    if (error.code === "P0001") throw fail(400, error.message);     // RAISE EXCEPTION de la función: mensaje para el panel
    throw error;
  }
  return json({ ok: true, order: data });
}

const validPrice = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 100000000;
const validHex = (s: string) => /^#[0-9a-f]{6}$/i.test(s);

async function adminAddModel(req: Request) {
  const b = await readJson(req);
  const name = str(b.name, 80), slug = str(b.slug, 80), color = str(b.color, 60), hex = str(b.hex, 7), price = Number(b.price);
  if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !color || color.includes("|") || !validHex(hex) || !validPrice(price)) {
    throw fail(400, "Datos del modelo inválidos.");
  }
  const quantities = b.quantities || {};
  const selectedCategory = await categoryId(b.categoryId);
  const allowed = sizesFor((await loadCategories()).find(c => c.id === selectedCategory)?.size_type);
  if (Object.keys(quantities).length !== allowed.length || !allowed.every((k) => Number.isInteger(quantities[k]) && quantities[k] >= 0 && quantities[k] <= 9999)) throw fail(400, "Stock inválido.");

  const existing = await loadProducts(true);
  if (existing.some((p) => p.slug === slug || p.name.toLowerCase() === name.toLowerCase())) throw fail(409, "El modelo ya existe.");

  const { error } = await db.rpc("ww_add_model_categorized", {
    p_category_id: await categoryId(b.categoryId),
    p_slug: slug, p_name: name, p_color: color, p_hex: hex, p_price: price,
    p_description: str(b.description, 1000), p_quantities: quantities,
  });
  if (error) throw error;
  return json({ ok: true });
}

async function adminUpdateModel(req: Request) {
  const b = await readJson(req);
  const slug = str(b.slug, 80);
  const patch: Record<string, unknown> = {};
  if (b.price !== undefined) {
    const price = Number(b.price);
    if (!validPrice(price)) throw fail(400, "El precio debe ser un número entero mayor a cero.");
    patch.price = price;
  }
  if (b.categoryId !== undefined) patch.category_id = await categoryId(b.categoryId);
  if (b.description !== undefined) patch.description = str(b.description, 1000);
  if (b.active !== undefined) patch.active = b.active === true;
  if (b.cost !== undefined) {
    const cost = b.cost === null || b.cost === "" ? null : Number(b.cost);
    if (cost !== null && !(Number.isInteger(cost) && cost >= 0 && cost <= 100000000)) throw fail(400, "El costo debe ser un número entero, o quedar vacío.");
    patch.cost = cost;
  }
  if (b.sizeGuide !== undefined) {
    const guide = cleanSizeGuide(b.sizeGuide);
    patch.size_guide = hasSizeGuide(guide) || guide.note ? guide : null;      // vacía: vuelve a usar la general
  }
  if (!Object.keys(patch).length) throw fail(400, "No hay cambios para guardar.");

  const { data, error } = await db.from("products").update(patch).eq("slug", slug).select("slug");
  if (error) throw error;
  if (!data?.length) throw fail(404, "Producto inexistente.");
  return json({ ok: true });
}

async function adminAddColor(req: Request) {
  const b = await readJson(req);
  const slug = str(b.slug, 80), color = str(b.color, 60), hex = str(b.hex, 7);
  if (!color || color.includes("|") || !validHex(hex)) throw fail(400, "Color inválido.");
  const p = (await loadProducts()).find((x) => x.slug === slug);
  if (!p) throw fail(404, "Producto inexistente o oculto.");
  if (colorsOf(p).some((c) => c.name.toLowerCase() === color.toLowerCase())) throw fail(409, "Ese modelo ya tiene ese color.");

  // Si el color ya existe para otro modelo se reutiliza tal cual, sin cambiarle el tono.
  const { data: found, error: findError } = await db.from("colors").select("name").ilike("name", color).maybeSingle();
  if (findError) throw findError;
  const colorName = found?.name || color;
  if (!found) {
    const { error } = await db.from("colors").insert({ name: color, hex_code: hex });
    if (error) throw error;
  }
  for (const size of sizesFor(p.sizeType)) {
    const { error } = await db.rpc("ww_ensure_variant", { p_name: p.name, p_color: colorName, p_size: size });
    if (error) throw error;
  }
  return json({ ok: true, color: colorName });
}

async function adminSaveSettings(req: Request) {
  const b = await readJson(req);
  const rows: { key: string; value: unknown; updated_at: string }[] = [];
  const now = new Date().toISOString();

  if (b.pricing !== undefined) {
    const p = b.pricing || {};
    const list = Number(p.list), promoPercent = Number(p.promoPercent);
    if (!validPrice(list)) throw fail(400, "El precio de lista debe ser un número entero mayor a cero.");
    if (!Number.isInteger(promoPercent) || promoPercent < 0 || promoPercent > 90) throw fail(400, "El descuento debe estar entre 0 y 90.");
    const current = (await loadSettings()).pricing;
    rows.push({ key: "pricing", value: { ...current, list, promoPercent, promoActive: p.promoActive === true }, updated_at: now });
  }

  if (b.content !== undefined) {
    const c = b.content || {}, info = c.info || {};
    const currentTile = (await loadSettings()).content.promoTile;
    const heroImage = str(c.heroImage, 500);
    if (heroImage && !/^https:\/\//i.test(heroImage)) throw fail(400, "La foto de portada debe ser una dirección https.");
    rows.push({
      key: "content", updated_at: now,
      value: {
        promoTile: (() => {
          const x = c.promoTile;
          if (!x) return currentTile;
          const photos = Array.isArray(x.photos) ? x.photos.map((u: unknown) => str(u, 1000)).filter(Boolean) : (currentTile.photos || []);
          if (photos.some((u: string) => !/^https:\/\//i.test(u))) throw fail(400, "Las fotos del banner deben tener URL https.");
          return { photos, show: x.show === true, kicker: str(x.kicker,120), title: str(x.title,120), subtitle: str(x.subtitle,180), button: str(x.button,80), showButton: x.showButton === true, background: validHex(x.background) ? x.background : "#000000", color: validHex(x.color) ? x.color : "#ffffff", opacity: Number.isFinite(Number(x.opacity)) ? Math.max(0,Math.min(100,Number(x.opacity))) : 100, align: ["left","center","right"].includes(x.align) ? x.align : "left" };
        })(),
        banner: str(c.banner, 120), promoSpecial: str(c.promoSpecial, 120), heroImage,
        envioGratis: c.envioGratis === true, retiroNote: str(c.retiroNote, 300), envioNote: str(c.envioNote, 300),
        email: str(c.email, 120), transferAlias: str(c.transferAlias, 60), transferTitular: str(c.transferTitular, 80),
        info: { envios: str(info.envios, 3000), pagos: str(info.pagos, 3000), cambios: str(info.cambios, 3000), devoluciones: str(info.devoluciones, 3000) },
      },
    });
  }

  if (b.sizeGuide !== undefined) {
    rows.push({ key: "size_guide", value: cleanSizeGuide(b.sizeGuide), updated_at: now });
  }

  if (!rows.length) throw fail(400, "No hay cambios para guardar.");
  const { error } = await db.from("site_settings").upsert(rows);
  if (error) throw error;
  return json({ ok: true, settings: await loadSettings() });
}

async function adminRegisterPurchase(req: Request) {
  const body = await readJson(req);
  const variantId = str(body.variant_id, 50), quantity = Math.floor(Number(body.quantity));
  if (!variantId) throw fail(400, "Falta seleccionar la variante.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999) throw fail(400, "Cantidad inválida.");
  const { data, error } = await db.rpc("ww_register_stock_purchase", { p_variant_id: variantId, p_quantity: quantity });
  if (error) throw error;
  return json(data);
}

async function adminPurchases() {
  const { data, error } = await db.from("stock_purchases").select("id,variant_id,quantity,created_at").order("created_at", { ascending: false }).limit(300);
  if (error) throw error;
  return json({ purchases: data || [] });
}

/* ---------- gastos ---------- */

const EXPENSE_CATEGORIES = ["mercaderia", "publicidad", "envios", "packaging", "comisiones", "otros"];

async function adminAddExpense(req: Request) {
  const b = await readJson(req);
  const amount = Number(b.amount), date = str(b.date, 10), category = str(b.category, 20);
  if (!EXPENSE_CATEGORIES.includes(category)) throw fail(400, "Elegí una categoría.");
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000000000) throw fail(400, "El monto debe ser un número entero mayor a cero.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw fail(400, "Ingresá una fecha válida.");
  const { error } = await db.from("expenses").insert({ spent_on: date, category, description: str(b.description, 200), amount });
  if (error) throw error;
  return json({ ok: true });
}

async function adminDeleteExpense(req: Request) {
  const b = await readJson(req);
  const id = str(b.id, 40);
  if (!UUID_ANY.test(id)) throw fail(400, "Gasto inválido.");
  const { data, error } = await db.from("expenses").delete().eq("id", id).select("id");
  if (error) throw error;
  if (!data?.length) throw fail(404, "Ese gasto ya no existe.");
  return json({ ok: true });
}

/* ---------- visitas ---------- */

const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VISIT_PAGES = ["inicio", "shop", "producto", "carrito", "checkout", "pedido", "info", "otro"];
const BOTS = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|curl|wget|python|facebookexternalhit|whatsapp/i;

/**
 * Registra una página vista. No guarda IP ni nada que identifique a la persona: el "visitante"
 * es un código al azar que el navegador genera y renueva cada día.
 */
async function recordVisit(req: Request) {
  const ua = req.headers.get("user-agent") || "";
  const b = await readJson(req).catch(() => ({}));
  const visitor = str(b.v, 40), page = str(b.page, 20), slug = str(b.slug, 80), ref = str(b.ref, 80).toLowerCase();
  if (!ua || BOTS.test(ua) || !UUID_ANY.test(visitor) || !VISIT_PAGES.includes(page)) return json({ ok: true });
  // Más de 90 páginas en 10 minutos desde una conexión no es una persona navegando: se ignoran sin avisar.
  if (!(await allowed(await callerKey(req), "visit", 90, 600))) return json({ ok: true });
  const { error } = await db.from("visits").insert({
    visitor, page,
    slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : null,
    referrer: /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(ref) ? ref : "",          // solo nombres de sitio (con punto)
    device: /Mobi|Android|iPhone|iPod/i.test(ua) ? "celular" : /iPad|Tablet/i.test(ua) ? "tablet" : "computadora",
  });
  if (error) console.error("visita:", error.message);
  return json({ ok: true });
}

async function adminVisits(req: Request) {
  const days = Math.floor(Number(new URL(req.url).searchParams.get("days")));
  const { data, error } = await db.rpc("ww_visit_stats", { p_days: [7, 30, 90].includes(days) ? days : 30 });
  if (error) throw error;
  return json(data);
}

/* ---------- rutas ---------- */

const PUBLIC_ROUTES: Record<string, (req: Request) => Promise<Response>> = {
  "GET bootstrap": bootstrap,
  "GET catalog": legacyCatalog,
  "GET stock": legacyStock,
  "POST order": createOrder,
  "POST mp-webhook": mpWebhook,
  "POST visit": recordVisit,
};
const ADMIN_ROUTES: Record<string, (req: Request) => Promise<Response>> = {
  "GET admin/data": adminData,
  "POST admin/stock": adminSetStock,
  "POST admin/order-status": adminOrderStatus,
  "POST admin/mp-sync": syncMp,
  "POST admin/mp-refund": refundMp,
  "POST admin/mp": adminSaveMp,
  "POST admin/model": adminAddModel,
  "POST admin/category": adminCategory,
  "POST admin/model-update": adminUpdateModel,
  "POST admin/color": adminAddColor,
  "POST admin/settings": adminSaveSettings,
  "POST admin/purchase": adminRegisterPurchase,
  "GET admin/purchases": adminPurchases,
  "POST admin/expense": adminAddExpense,
  "POST admin/expense-delete": adminDeleteExpense,
  "GET admin/visits": adminVisits,
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const segments = new URL(req.url).pathname.split("/").filter(Boolean);
    const at = Math.max(...FUNCTION_NAMES.map((n) => segments.lastIndexOf(n)));
    const route = `${req.method} ${at >= 0 ? segments.slice(at + 1).join("/") : segments.join("/")}`;

    if (PUBLIC_ROUTES[route]) return await PUBLIC_ROUTES[route](req);
    if (ADMIN_ROUTES[route]) {
      await requireAdmin(req);
      return await ADMIN_ROUTES[route](req);
    }
    return json({ error: "Ruta no encontrada." }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error("Error interno:", e instanceof Error ? e.stack : JSON.stringify(e));
    return json({ error: "Error del servidor. Probá de nuevo en un momento." }, 500);
  }
});
