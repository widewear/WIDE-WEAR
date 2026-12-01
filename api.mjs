/* WIDE WEAR — servidor de stock y pedidos (Netlify Function + Netlify Blobs).
   Rutas:
     GET  /api/stock                 público: qué variantes están disponibles (sin cantidades)
     POST /api/order                 público: registra un pedido, recalcula precios y descuenta stock
     GET  /api/admin/data            admin: stock con cantidades + pedidos
     POST /api/admin/stock           admin: fija la cantidad de una variante
     POST /api/admin/order-status    admin: cambia el estado de un pedido (cancelar repone stock)
   El panel admin se protege con la variable de entorno ADMIN_PASSWORD. */
import { getStore } from "@netlify/blobs";
import { createHash, timingSafeEqual } from "node:crypto";

export const config = { path: "/api/*" };

const PAYMENTS = { debito: "Débito", credito: "Crédito", efectivo: "Efectivo", transferencia: "Transferencia" };
const DELIVERIES = { retiro: "Retiro", envio: "Envío a domicilio" };
const STATUSES = ["pendiente", "confirmado", "pagado", "entregado", "cancelado"];

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const vkey = (slug, color, size) => `${slug}|${color}|${size}`;

const stockStore  = () => getStore({ name: "widewear-stock",  consistency: "strong" });
const orderStore  = () => getStore({ name: "widewear-orders", consistency: "strong" });

/* ---------- catálogo (misma fuente que la tienda: /catalog.json) ---------- */
async function loadCatalog(req) {
  const r = await fetch(new URL("/catalog.json", req.url), { cache: "no-store" });
  if (!r.ok) throw fail(500, "No se pudo leer el catálogo.");
  return r.json();
}
function variantsOf(catalog) {
  const out = [];
  for (const p of catalog.products) for (const c of p.colors) for (const s of c.sizes)
    out.push({ key: vkey(p.slug, c.name, s), slug: p.slug, name: p.name, color: c.name, size: s });
  return out;
}
const listPrice = (p, pricing) => (typeof p.price === "number" ? p.price : pricing.list);
const unitPrice = (p, catalog, payment) =>
  catalog.promoActive && catalog.pricing.promoMethods.includes(payment)
    ? Math.round((listPrice(p, catalog.pricing) * (1 - catalog.pricing.promoPercent / 100)) / 100) * 100
    : listPrice(p, catalog.pricing);

/* ---------- stock (un único documento, con control de concurrencia) ---------- */
async function readStock(store) {
  const e = await store.getWithMetadata("stock", { type: "json" });
  return e ? { qty: (e.data && e.data.qty) || {}, etag: e.etag } : { qty: {}, etag: null };
}
async function mutateStock(store, fn) {
  for (let i = 0; i < 6; i++) {
    const cur = await readStock(store);
    const next = { ...cur.qty };
    const out = fn(next);                       // puede lanzar fail(...) para rechazar
    const res = await store.setJSON("stock", { v: 1, qty: next },
      cur.etag ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (res && res.modified === false) { await sleep(40 * (i + 1)); continue; }
    return out;
  }
  throw fail(503, "Hay muchos pedidos al mismo tiempo. Probá de nuevo en unos segundos.");
}

/* ---------- admin ---------- */
const sha = s => createHash("sha256").update(String(s)).digest();
function checkAuth(req) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return json({ error: "Falta configurar ADMIN_PASSWORD en Netlify." }, 503);
  const given = req.headers.get("x-admin-password") || "";
  if (!timingSafeEqual(sha(given), sha(expected))) return json({ error: "Contraseña incorrecta." }, 401);
  return null;
}

/* ---------- utilidades ---------- */
async function readJson(req) {
  const text = await req.text();
  if (text.length > 20000) throw fail(413, "Pedido demasiado grande.");
  try { return JSON.parse(text || "{}"); } catch { throw fail(400, "Datos inválidos."); }
}
const str = (v, max) => String(v ?? "").trim().slice(0, max);
function newOrderId() {
  const d = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(2, 10).replace(/-/g, "");
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let r = ""; for (let i = 0; i < 4; i++) r += abc[Math.floor(Math.random() * abc.length)];
  return `WW-${d}-${r}`;
}

/* ---------- rutas ---------- */
async function publicStock(req) {
  const catalog = await loadCatalog(req);
  const { qty } = await readStock(stockStore());
  const available = {};
  for (const v of variantsOf(catalog)) available[v.key] = !(v.key in qty) || qty[v.key] > 0;
  return json({ available });
}

async function createOrder(req) {
  const body = await readJson(req);
  if (body.website) return json({ ok: true });                 // trampa para bots: campo oculto relleno
  const catalog = await loadCatalog(req);
  const max = catalog.pricing.maxPerLine || 10;

  const c = body.customer || {};
  const customer = { nombre: str(c.nombre, 80), tel: str(c.tel, 30), mail: str(c.mail, 120),
                     prov: str(c.prov, 60), loc: str(c.loc, 80), dir: str(c.dir, 120), cp: str(c.cp, 10) };
  if (customer.nombre.length < 3 || !customer.nombre.includes(" ")) throw fail(400, "Ingresá nombre y apellido.");
  if (customer.tel.replace(/\D/g, "").length < 8) throw fail(400, "Ingresá un teléfono válido.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(customer.mail)) throw fail(400, "Ingresá un correo válido.");
  if (!customer.prov || customer.loc.length < 2 || customer.dir.length < 4) throw fail(400, "Completá provincia, localidad y dirección.");
  if (!/^[A-Za-z0-9 ]{4,8}$/.test(customer.cp)) throw fail(400, "Ingresá un código postal válido.");
  if (!(body.payment in PAYMENTS)) throw fail(400, "Elegí un medio de pago.");
  if (!(body.delivery in DELIVERIES)) throw fail(400, "Elegí un método de entrega.");

  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 30) throw fail(400, "El carrito está vacío.");
  const merged = new Map();
  for (const it of body.items) {
    const p = catalog.products.find(x => x.slug === it.slug);
    const col = p && p.colors.find(x => x.name === it.color);
    const size = col && col.sizes.find(x => x === it.size);
    const q = Math.floor(Number(it.qty));
    if (!p || !col || !size || !(q >= 1)) throw fail(400, "Hay un producto inválido en el carrito.");
    const key = vkey(p.slug, col.name, size);
    const prev = merged.get(key);
    merged.set(key, { key, p, color: col.name, size, qty: Math.min(max, (prev ? prev.qty : 0) + q) });
  }
  const lines = [...merged.values()].map(l => {
    const lu = listPrice(l.p, catalog.pricing), u = unitPrice(l.p, catalog, body.payment);
    return { key: l.key, slug: l.p.slug, name: l.p.name, color: l.color, size: l.size, qty: l.qty,
             listUnit: lu, unit: u, subtotal: u * l.qty };
  });

  /* descuenta stock sólo de las variantes que tienen cantidad cargada */
  const held = await mutateStock(stockStore(), qty => {
    for (const l of lines) if (l.key in qty && qty[l.key] < l.qty)
      throw fail(409, `${l.name} ${l.color}, talle ${l.size}: ${qty[l.key] > 0 ? "quedan " + qty[l.key] : "sin stock"}.`);
    const taken = [];
    for (const l of lines) if (l.key in qty) { qty[l.key] -= l.qty; taken.push({ key: l.key, qty: l.qty }); }
    return taken;
  });

  const list = lines.reduce((a, l) => a + l.listUnit * l.qty, 0);
  const total = lines.reduce((a, l) => a + l.subtotal, 0);
  const order = {
    id: newOrderId(), createdAt: new Date().toISOString(), status: "pendiente",
    customer, delivery: { id: body.delivery, label: DELIVERIES[body.delivery] },
    payment: { id: body.payment, label: PAYMENTS[body.payment] },
    items: lines.map(({ key, ...rest }) => rest),
    totals: { list, discount: list - total, total }, stockHeld: held
  };
  try { await orderStore().setJSON(order.id, order); }
  catch (e) {                                                    // si no se pudo guardar, devuelve el stock
    if (held.length) await mutateStock(stockStore(), qty => { for (const h of held) if (h.key in qty) qty[h.key] += h.qty; });
    throw fail(500, "No pudimos registrar el pedido. Probá de nuevo.");
  }
  const { stockHeld, ...publicOrder } = order;
  return json({ ok: true, order: publicOrder });
}

async function adminData(req) {
  const catalog = await loadCatalog(req);
  const { qty } = await readStock(stockStore());
  const store = orderStore();
  const { blobs } = await store.list();
  const keys = blobs.map(b => b.key).sort().slice(-300);
  const orders = (await Promise.all(keys.map(k => store.get(k, { type: "json" })))).filter(Boolean)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const variants = variantsOf(catalog).map(v => ({ ...v, qty: v.key in qty ? qty[v.key] : null }));
  return json({ variants, orders });
}

async function adminSetStock(req) {
  const body = await readJson(req);
  const catalog = await loadCatalog(req);
  if (!variantsOf(catalog).some(v => v.key === body.key)) throw fail(400, "Variante inexistente.");
  let q = null;
  if (body.qty !== null && body.qty !== "" && body.qty !== undefined) {
    q = Math.floor(Number(body.qty));
    if (!(q >= 0 && q <= 9999)) throw fail(400, "La cantidad debe ser un número entre 0 y 9999.");
  }
  await mutateStock(stockStore(), qty => { if (q === null) delete qty[body.key]; else qty[body.key] = q; });
  return json({ ok: true, key: body.key, qty: q });
}

async function adminOrderStatus(req) {
  const body = await readJson(req);
  if (!STATUSES.includes(body.status)) throw fail(400, "Estado inválido.");
  const store = orderStore();
  const order = await store.get(String(body.id || ""), { type: "json" });
  if (!order) throw fail(404, "Pedido inexistente.");
  if (order.status === "cancelado") throw fail(409, "Un pedido cancelado no se puede reactivar.");
  if (body.status === "cancelado" && (order.stockHeld || []).length) {
    await mutateStock(stockStore(), qty => { for (const h of order.stockHeld) if (h.key in qty) qty[h.key] += h.qty; });
  }
  order.status = body.status; order.updatedAt = new Date().toISOString();
  await store.setJSON(order.id, order);
  return json({ ok: true, order });
}

export default async (req) => {
  const route = new URL(req.url).pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  try {
    if (req.method === "GET" && route === "stock") return await publicStock(req);
    if (req.method === "POST" && route === "order") return await createOrder(req);
    if (route.startsWith("admin/")) {
      const denied = checkAuth(req); if (denied) return denied;
      if (req.method === "GET" && route === "admin/data") return await adminData(req);
      if (req.method === "POST" && route === "admin/stock") return await adminSetStock(req);
      if (req.method === "POST" && route === "admin/order-status") return await adminOrderStatus(req);
    }
    return json({ error: "No encontrado." }, 404);
  } catch (e) {
    if (e && e.status) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Error del servidor." }, 500);
  }
};
