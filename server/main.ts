/* API de la tienda y del panel. Corre en el contenedor `app`, detrás del proxy, bajo /api.

   Público
     GET  bootstrap            todo lo que la tienda necesita para arrancar, en un solo pedido
     POST order                registra un pedido: recalcula precios y verifica stock
                               con tarjeta y Mercado Pago activo, devuelve el enlace de pago
     POST mp-webhook           aviso de pago de Mercado Pago
     POST visit                registra una página vista (sin datos personales)
     POST login | logout       ingreso y salida del panel
     GET  session              si hay una sesión del panel abierta
     GET  health               estado del servidor y de la base

   Administración (cookie de sesión del panel)
     GET  admin/data           modelos, variantes con stock, pedidos y contenido
     POST admin/stock          fija la cantidad de una variante
     POST admin/order-status   cambia el estado de un pedido
     POST admin/model          crea un modelo
     POST admin/model-update   precio, costo, descripción, categoría, guía de talles y visibilidad
     POST admin/category       crea, cambia o elimina una categoría
     POST admin/color          agrega un color a un modelo
     POST admin/settings       precios, promoción, textos y guía de talles
     POST admin/purchase       registra una compra de mercadería
     GET  admin/purchases      historial de compras
     POST admin/mp-sync        consulta a Mercado Pago el pago de un pedido
     POST admin/mp-refund      devuelve el pago de un pedido cancelado
     POST admin/mp             modo (apagado, prueba, producción) y credenciales de Mercado Pago
     POST admin/expense        registra un gasto
     POST admin/expense-delete borra un gasto
     GET  admin/visits?days=   resumen de visitas de los últimos 7, 30 o 90 días
     GET  admin/photos         fotos de cada modelo
     POST admin/photo          sube una foto (el cuerpo es el archivo)
     POST admin/photo-delete   borra una foto

   Precios, promoción y textos viven en la tabla site_settings; los modelos, en products.
   Las credenciales de Mercado Pago viven en mp_config y nunca salen de este servidor. */
import { migrate, sql } from "./db.ts";
import { allowed, callerKey, fail, HttpError, json, PUBLIC_URL, readJson, str } from "./http.ts";
import { login, logout, requireAdmin, session } from "./auth.ts";
import { adminDeletePhoto, adminPhotos, adminUploadPhoto, photosOf } from "./photos.ts";

const SIZES = ["S", "M", "L", "XL", "XXL"];
const NUMERIC = ["36","38","40","42","44","46","48","50"];
const sizesFor = (type: unknown) => type === "numeric" ? NUMERIC : SIZES;
const productSizes = (p: Product) => [...new Set([...sizesFor(p.sizeType), ...p.variants.filter(v => v.active && v.qty > 0).map(v => v.size)])];
const PAYMENTS: Record<string, string> = { debito: "Débito", credito: "Crédito", efectivo: "Efectivo", transferencia: "Transferencia" };
const DELIVERIES: Record<string, string> = { retiro: "Retiro", envio: "Envío a domicilio" };
const STATUSES = ["pendiente", "confirmado", "pagado", "entregado", "cancelado"];

const DEFAULT_PRICING = { list: 39900, promoPercent: 15, promoMethods: ["efectivo", "transferencia"], maxPerLine: 10, promoActive: true };
const DEFAULT_CONTENT = {
  promoTile: {"photos": [] as string[], "show": true, "kicker": "Lanzamiento WIDE WEAR", "title": "", "subtitle": "En efectivo y transferencia", "button": "Ver toda la tienda →", "showButton": true, "background": "#000000", "color": "#ffffff", "opacity": 100, "align": "left"},
  banner: "", promoSpecial: "", heroImage: "", envioGratis: false, retiroNote: "", envioNote: "",
  email: "", transferAlias: "", transferTitular: "",
  info: { envios: "", pagos: "", cambios: "", devoluciones: "" },
};
const DEFAULT_SIZE_GUIDE = { note: "", columns: [] as string[], rows: [] as string[][] };

const vkey = (slug: string, color: string, size: string) => `${slug}|${color}|${size}`;

function orderId() {
  const d = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(2, 10).replace(/-/g, "");   // fecha de Argentina
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(4));
  return `WW-${d}-${Array.from(rnd, (b) => abc[b % abc.length]).join("")}`;
}

/* ---------- configuración (site_settings) ---------- */

async function loadSettings() {
  const data = await sql`select key, value from site_settings`;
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
  return await sql`select id, name, size_type from product_categories order by name`;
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
  try {
    if (b.remove === true) await sql`delete from product_categories where id = ${id}`;
    else if (id) await sql`update product_categories set name = ${name}, size_type = ${size_type} where id = ${id}`;
    else await sql`insert into product_categories (name, size_type) values (${name}, ${size_type})`;
  } catch (e: any) {
    if (e?.code === "23505") throw fail(409, "La categoría ya existe.");
    throw e;
  }
  return json({ ok: true });
}

async function loadProducts(includeInactive = false): Promise<Product[]> {
  const data = await sql`
    select p.id, p.sku, p.slug, p.name, p.description, p.price, p.cost, p.active, p.size_guide, p.category_id, c.size_type,
      coalesce((
        select json_agg(json_build_object('id', v.id, 'active', v.active, 'color', co.name, 'hex', co.hex_code, 'size', s.name, 'qty', coalesce(i.quantity, 0)))
        from product_variants v
        join colors co on co.id = v.color_id
        join sizes s on s.id = v.size_id
        left join inventory i on i.variant_id = v.id
        where v.product_id = p.id), '[]'::json) as variants
    from products p
    left join product_categories c on c.id = p.category_id
    where ${includeInactive} or p.active
    order by p.sort_order, p.created_at`;

  return data.filter((p: any) => p.slug).map((p: any, i: number) => ({
    id: p.id, sku: p.sku, slug: p.slug, name: p.name, description: p.description || "", price: p.price, active: p.active,
    cost: p.cost ?? null, categoryId: p.category_id ?? null, sizeType: p.size_type ?? "letters",
    n: String(i + 1).padStart(2, "0"),
    sizeGuide: p.size_guide ? cleanSizeGuide(p.size_guide) : null,
    variants: (p.variants as any[])
      .map((v) => ({ id: v.id, color: v.color || "", hex: v.hex || "#777777", size: v.size || "", qty: Number(v.qty ?? 0), active: !!v.active }))
      .filter((v: Variant) => v.color && v.size),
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
    let error: any = null;
    try { await sql`select ww_create_order(${sql.json(header as any)}, ${sql.json(lines as any)})`; }
    catch (e) { error = e; }
    if (!error) break;
    if (error.code === "23505" && mp) {
      const [old] = await sql`select * from orders where order_code = ${order.id}`;
      if (!old || !orderMode(old?.payment) || old.customer.mail !== customer.mail || old.payment.id !== body.payment || old.status === "cancelado") throw fail(409, "No se puede reutilizar este intento.");
      return await startMp(old.order_code, old.customer.mail, old.totals.total, old.payment, key);
    }
    if (error.code === "23505" && attempt < 3) continue;
    if (String(error.message).includes("STOCK_INSUFICIENTE")) {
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
const STORE_URL = PUBLIC_URL + "/";

/** Configuración de Mercado Pago: la del panel (tabla mp_config) y, si falta, las variables de entorno. */
async function loadMp(): Promise<MpConfig> {
  const [data] = await sql`select * from mp_config where id = 1`;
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
  await sql`update orders set payment = ${sql.json({ ...payment, mp_id: result.id, mp_url: url.href, mp_status: "created" })} where order_code = ${code}`;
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
  const payment = { ...o.payment, mp_status: m.status, mp_detail: m.status_detail, ...extra };
  // El estado solo entra en el UPDATE cuando cambia: el disparador de stock se activa con esa columna.
  const toPaid = paid && ["pendiente", "confirmado"].includes(o.status);
  const data = await sql`
    update orders set payment = ${sql.json(payment)}, updated_at = now() ${toPaid ? sql`, status = 'pagado'` : sql``}
    where id = ${o.id} and status = ${o.status} returning id`;
  return { paid, saved: data.length > 0 };
}

async function mpOrderForAdmin(req: Request) {
  const body = await readJson(req);
  const [o] = await sql`select * from orders where order_code = ${str(body.id, 40)}`;
  const mode = orderMode(o?.payment);
  if (!o || !mode || !o.payment.mp_id) throw fail(400, "El pedido no tiene una orden de Mercado Pago registrada.");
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

/** Aviso de pago de Mercado Pago. */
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
  const [o] = await sql`select id, order_code, status, payment, totals from orders where order_code = ${str(m.external_reference, 40)}`;
  if (!o) return reply(200, "Unrelated order");
  if (orderMode(o.payment) !== mode || !o.payment.mp_id) return reply(503, "Order not linked yet");
  if (String(m.id).toLowerCase() !== id.toLowerCase() || m.id !== o.payment.mp_id || m.currency !== "ARS" || Number(m.total_amount) !== Number(o.totals.total)) return reply(409, "Order mismatch");
  const { saved } = await recordMp(o, m);
  return saved ? reply(200, "OK") : reply(503, "Concurrent update; retry");
}

/** Lo que el panel puede ver de la configuración: nunca las credenciales, solo si están y cómo terminan. */
function mpSummary(c: MpConfig) {
  const keys = (k: MpKeys) => ({ hasToken: !!k.token, tokenEnd: k.token ? k.token.slice(-4) : "", hasSecret: !!k.secret, account: k.account, fromEnv: k.fromEnv });
  return { mode: c.mode, active: activeMode(c), test: keys(c.test), live: keys(c.live), webhookUrl: `${PUBLIC_URL}/api/mp-webhook` };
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

  const { id: _id, ...changes } = row;
  await sql`insert into mp_config ${sql(row as any)} on conflict (id) do update set ${sql(changes as any)}`;
  return json({ ok: true, mp: mpSummary(await loadMp()), warnings });
}

/* ---------- administración ---------- */

/**
 * Pedidos con tarjeta que nunca se pagaron. El enlace de Mercado Pago vence a los 15 minutos; pasados 20,
 * se consulta a Mercado Pago y, si no hay pago, el pedido se cancela. Si resulta que sí se pagó, queda pagado.
 * No toca stock: un pedido sin pagar no lo descuenta. Se ejecuta al abrir el panel.
 */
async function expireMpOrders() {
  const cutoff = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const data = await sql`select * from orders where status = 'pendiente' and created_at < ${cutoff} order by created_at limit 50`;
  const stale = data.filter((o: any) => orderMode(o.payment));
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
      await sql`select ww_update_order_status(${o.order_code}, 'cancelado')`;
      await sql`update orders set payment = ${sql.json({ ...payment, mp_expired: true })} where id = ${o.id}`;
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
    sql`select id, spent_on::text as spent_on, category, description, amount from expenses order by spent_on desc, created_at desc limit 1000`,
    sql`select o.*, coalesce((select json_agg(i) from order_items i where i.order_id = o.id), '[]'::json) as order_items
        from orders o order by o.created_at desc limit 300`,
  ]);

  const variants = products.filter((p) => p.active).flatMap((p) =>
    colorsOf(p).flatMap((c) => productSizes(p).map((size) => {
      const v = variantOf(p, c.name, size);
      return { id: v?.id ?? null, key: vkey(p.slug, c.name, size), slug: p.slug, name: p.name, color: c.name, size, qty: v?.qty ?? 0 };
    })));

  const orders = ordersRes.map((o: any) => ({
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
    expenses: expensesRes.map((e: any) => ({ id: e.id, date: e.spent_on, category: e.category, description: e.description, amount: e.amount })),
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

  const [{ id: variantId }] = await sql`select ww_ensure_variant(${p.name}, ${color}, ${size}) as id`;
  await sql`select ww_set_stock(${variantId}, ${qty})`;
  return json({ ok: true, key: vkey(slug, color, size), qty });
}

async function adminOrderStatus(req: Request) {
  const body = await readJson(req);
  if (!STATUSES.includes(body.status)) throw fail(400, "Estado inválido.");
  const [existing] = await sql`select payment, status from orders where order_code = ${str(body.id, 40)}`;
  if (!existing) throw fail(404, "Pedido inexistente.");
  // Pedido de Mercado Pago: "pagado" lo marca solo la verificación con Mercado Pago, nunca el panel.
  // Se puede cancelar siempre (devuelve el stock; no devuelve el dinero) y, una vez pagado, marcar entregado.
  if (orderMode(existing.payment) && body.status !== "cancelado" && !(existing.status === "pagado" && body.status === "entregado")) {
    throw fail(400, existing.status === "pagado" ? "Un pedido pagado por Mercado Pago solo puede pasar a entregado o cancelado." : "Pedido de Mercado Pago sin pago acreditado: verificá el pago o cancelalo.");
  }
  try {
    const [row] = await sql`select ww_update_order_status(${str(body.id, 40)}, ${body.status}) as o`;
    return json({ ok: true, order: row.o });
  } catch (e: any) {
    if (e?.code === "P0001") throw fail(400, e.message);            // RAISE EXCEPTION de la función: mensaje para el panel
    throw e;
  }
}

const validPrice = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 100000000;
const validHex = (s: string) => /^#[0-9a-f]{6}$/i.test(s);
const OWN_OR_HTTPS = /^(https:\/\/|\/fotos\/[A-Za-z0-9_-]+\/)/i;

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

  await sql`select ww_add_model_categorized(${slug}, ${name}, ${color}, ${hex}, ${price}, ${str(b.description, 1000)}, ${sql.json(quantities)}, ${selectedCategory}::uuid)`;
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
    patch.size_guide = hasSizeGuide(guide) || guide.note ? sql.json(guide) : null;      // vacía: vuelve a usar la general
  }
  if (!Object.keys(patch).length) throw fail(400, "No hay cambios para guardar.");

  const data = await sql`update products set ${sql(patch as any)} where slug = ${slug} returning slug`;
  if (!data.length) throw fail(404, "Producto inexistente.");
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
  const [found] = await sql`select name from colors where lower(name) = lower(${color})`;
  const colorName = found?.name || color;
  if (!found) await sql`insert into colors (name, hex_code) values (${color}, ${hex})`;
  for (const size of sizesFor(p.sizeType)) {
    await sql`select ww_ensure_variant(${p.name}, ${colorName}, ${size})`;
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
    if (heroImage && !OWN_OR_HTTPS.test(heroImage)) throw fail(400, "La foto de portada debe ser una foto subida desde el panel o una dirección https.");
    rows.push({
      key: "content", updated_at: now,
      value: {
        promoTile: (() => {
          const x = c.promoTile;
          if (!x) return currentTile;
          const photos = Array.isArray(x.photos) ? x.photos.map((u: unknown) => str(u, 1000)).filter(Boolean) : (currentTile.photos || []);
          if (photos.some((u: string) => !OWN_OR_HTTPS.test(u))) throw fail(400, "Las fotos del banner deben ser fotos subidas desde el panel o direcciones https.");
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
  for (const r of rows) {
    await sql`insert into site_settings (key, value, updated_at) values (${r.key}, ${sql.json(r.value as any)}, now())
              on conflict (key) do update set value = excluded.value, updated_at = now()`;
  }
  return json({ ok: true, settings: await loadSettings() });
}

async function adminRegisterPurchase(req: Request) {
  const body = await readJson(req);
  const variantId = str(body.variant_id, 50), quantity = Math.floor(Number(body.quantity));
  if (!variantId) throw fail(400, "Falta seleccionar la variante.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999) throw fail(400, "Cantidad inválida.");
  if (!UUID_ANY.test(variantId)) throw fail(400, "Variante inválida.");
  const [row] = await sql`select ww_register_stock_purchase(${variantId}::uuid, ${quantity}) as r`;
  return json(row.r);
}

async function adminPurchases() {
  const data = await sql`select id, variant_id, quantity, created_at from stock_purchases order by created_at desc limit 300`;
  return json({ purchases: data });
}

/* ---------- gastos ---------- */

const EXPENSE_CATEGORIES = ["mercaderia", "publicidad", "envios", "packaging", "comisiones", "otros"];

async function adminAddExpense(req: Request) {
  const b = await readJson(req);
  const amount = Number(b.amount), date = str(b.date, 10), category = str(b.category, 20);
  if (!EXPENSE_CATEGORIES.includes(category)) throw fail(400, "Elegí una categoría.");
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000000000) throw fail(400, "El monto debe ser un número entero mayor a cero.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw fail(400, "Ingresá una fecha válida.");
  await sql`insert into expenses (spent_on, category, description, amount) values (${date}::date, ${category}, ${str(b.description, 200)}, ${amount})`;
  return json({ ok: true });
}

async function adminDeleteExpense(req: Request) {
  const b = await readJson(req);
  const id = str(b.id, 40);
  if (!UUID_ANY.test(id)) throw fail(400, "Gasto inválido.");
  const data = await sql`delete from expenses where id = ${id} returning id`;
  if (!data.length) throw fail(404, "Ese gasto ya no existe.");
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
  try {
    await sql`insert into visits (visitor, page, slug, referrer, device) values (
      ${visitor}, ${page},
      ${/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : null},
      ${/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(ref) ? ref : ""},
      ${/Mobi|Android|iPhone|iPod/i.test(ua) ? "celular" : /iPad|Tablet/i.test(ua) ? "tablet" : "computadora"})`;
  } catch (e) { console.error("visita:", e instanceof Error ? e.message : e); }
  return json({ ok: true });
}

async function adminVisits(req: Request) {
  const days = Math.floor(Number(new URL(req.url).searchParams.get("days")));
  const [row] = await sql`select ww_visit_stats(${[7, 30, 90].includes(days) ? days : 30}) as r`;
  return json(row.r);
}

/* ---------- rutas ---------- */

const PUBLIC_ROUTES: Record<string, (req: Request) => Promise<Response>> = {
  "GET bootstrap": bootstrap,
  "POST order": createOrder,
  "POST mp-webhook": mpWebhook,
  "POST visit": recordVisit,
  "POST login": login,
  "POST logout": logout,
  "GET session": session,
  "GET health": async () => { await sql`select 1`; return json({ ok: true }); },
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
  "GET admin/photos": adminPhotos,
  "POST admin/photo": adminUploadPhoto,
  "POST admin/photo-delete": adminDeletePhoto,
};

/* ---------- páginas ---------- */

// La tienda y el panel se leen una vez al arrancar; __PUBLIC_URL__ se reemplaza por la dirección pública.
const WEB = new URL("../web/", import.meta.url).pathname;
const page = async (name: string) => (await Deno.readTextFile(WEB + name)).replaceAll("__PUBLIC_URL__", PUBLIC_URL);
const PAGES: Record<string, string> = {
  "/": await page("index.html"), "/index.html": await page("index.html"),
  "/admin": await page("admin.html"), "/admin.html": await page("admin.html"),
};
const html = (body: string, path: string) =>
  new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin",
      ...(path.startsWith("/admin") ? { "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex" } : {}),
    },
  });

await migrate(new URL("../db/migrations", import.meta.url).pathname);

Deno.serve({ port: Number(Deno.env.get("PORT") || 8000), hostname: "0.0.0.0" }, async (req: Request) => {
  try {
    const path = new URL(req.url).pathname;
    if (!path.startsWith("/api/")) {
      if (req.method === "GET" && PAGES[path]) return html(PAGES[path], path);
      return new Response("No encontrado", { status: 404 });
    }
    const route = `${req.method} ${path.replace(/^\/api\//, "").replace(/\/+$/, "")}`;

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
