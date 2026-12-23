/* Respuestas, validaciones y límite de uso compartidos por todas las rutas. */
import { sql } from "./db.ts";

export const APP_SECRET = Deno.env.get("APP_SECRET") || "";
if (APP_SECRET.length < 32) throw new Error("APP_SECRET debe tener al menos 32 caracteres.");

/** Dirección pública de la tienda, sin barra final. Ej.: https://tienda.com */
export const PUBLIC_URL = (Deno.env.get("PUBLIC_URL") || "").replace(/\/+$/, "");

/** Error con mensaje pensado para mostrarle a la persona. Cualquier otro error se responde como 500 genérico. */
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const fail = (status: number, message: string) => new HttpError(status, message);

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });

export const str = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);

export async function readJson(req: Request) {
  try { return (await req.json()) ?? {}; }
  catch { throw fail(400, "Pedido mal formado."); }
}

/** IP de quien hace el pedido. El proxy (Caddy) escribe X-Forwarded-For y descarta el que mande el visitante. */
export const clientIp = (req: Request) => (req.headers.get("x-forwarded-for") || "").split(",").pop()!.trim();

/**
 * Huella de quien hace el pedido: el IP mezclado con la fecha y una clave del servidor. No se guarda
 * el IP, y la huella cambia cada día.
 */
export async function callerKey(req: Request) {
  const ip = clientIp(req);
  if (!ip) return null;
  const day = new Date().toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ip}|${day}|${APP_SECRET}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** true si todavía hay lugar para un intento más. Ante una falla del contador deja pasar: mejor eso que frenar ventas. */
export async function allowed(key: string | null, bucket: string, limit: number, seconds: number) {
  if (!key) return true;
  try {
    const [row] = await sql`select ww_rate_hit(${bucket}, ${key}, ${limit}, ${seconds}) as ok`;
    return row.ok !== false;
  } catch (e) {
    console.error("límite de uso:", e instanceof Error ? e.message : e);
    return true;
  }
}
