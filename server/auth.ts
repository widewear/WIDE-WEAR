/* Ingreso al panel: contraseña con hash argon2id y sesión en una cookie que el navegador no puede leer. */
import { argon2id, argon2Verify } from "hash-wasm";
import { sql } from "./db.ts";
import { allowed, callerKey, fail, HttpError, json, PUBLIC_URL, readJson, str } from "./http.ts";

const COOKIE = "ww_session";
const DAYS = 14;
const SECURE = PUBLIC_URL.startsWith("https://");

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

export const hashPassword = (password: string) =>
  argon2id({ password, salt: crypto.getRandomValues(new Uint8Array(16)), parallelism: 1, iterations: 3, memorySize: 19456, hashLength: 32, outputType: "encoded" });

// Hash de una contraseña cualquiera: se verifica contra él cuando el correo no existe, para que la
// respuesta tarde lo mismo y no revele qué correos tienen cuenta.
const DUMMY = await hashPassword(crypto.randomUUID());

const cookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${SECURE ? "; Secure" : ""}`;

function tokenOf(req: Request) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(req.headers.get("cookie") || "");
  return m ? m[1] : null;
}

export async function login(req: Request) {
  const b = await readJson(req);
  const email = str(b.email, 120).toLowerCase(), password = String(b.password ?? "").slice(0, 200);
  if (!email || !password) throw fail(400, "Ingresá correo y contraseña.");
  if (!(await allowed(await callerKey(req), "login", 10, 600))) throw fail(429, "Demasiados intentos. Esperá unos minutos.");

  const [user] = await sql`select id, email, password_hash from admin_users where lower(email) = ${email}`;
  const ok = await argon2Verify({ password, hash: user?.password_hash || DUMMY }).catch(() => false);
  if (!user || !ok) throw fail(401, "Correo o contraseña incorrectos.");

  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await sql`delete from admin_sessions where expires_at < now()`;
  await sql`insert into admin_sessions (token_hash, user_id, expires_at) values (${await sha256(token)}, ${user.id}, now() + make_interval(days => ${DAYS}))`;
  return json({ ok: true, email: user.email }, 200, { "Set-Cookie": cookie(token, DAYS * 86400) });
}

export async function logout(req: Request) {
  const token = tokenOf(req);
  if (token) await sql`delete from admin_sessions where token_hash = ${await sha256(token)}`;
  return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });
}

export async function requireAdmin(req: Request) {
  const token = tokenOf(req);
  if (!token) throw fail(401, "Sesión no iniciada.");
  const [user] = await sql`
    select u.id, u.email from admin_sessions s join admin_users u on u.id = s.user_id
    where s.token_hash = ${await sha256(token)} and s.expires_at > now()`;
  if (!user) throw fail(401, "Sesión inválida o vencida.");
  // Un pedido que cambia datos tiene que salir de la propia página del panel, no de otro sitio.
  if (req.method !== "GET") {
    const origin = req.headers.get("origin");
    if (origin && PUBLIC_URL && origin !== PUBLIC_URL) throw fail(403, "Origen no permitido.");
  }
  return user;
}

/** Dice si hay una sesión abierta. Responde 200 también cuando no la hay, para no ensuciar la consola del navegador. */
export async function session(req: Request) {
  try { return json({ ok: true, email: (await requireAdmin(req)).email }); }
  catch (e) { if (e instanceof HttpError && e.status === 401) return json({ ok: false }); throw e; }
}
