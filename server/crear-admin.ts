/* Crea un usuario del panel o le cambia la contraseña.  Uso: deno run -A crear-admin.ts correo@ejemplo.com
   La contraseña se lee de la entrada estándar (o de ADMIN_PASSWORD), nunca de los argumentos. */
import { sql } from "./db.ts";
import { hashPassword } from "./auth.ts";

const email = (Deno.args[0] || "").trim().toLowerCase();
if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) { console.error("Uso: crear-admin.ts correo@ejemplo.com"); Deno.exit(1); }
let password = Deno.env.get("ADMIN_PASSWORD") || "";
if (!password) {
  const buf = new Uint8Array(1024);
  const n = await Deno.stdin.read(buf);
  password = new TextDecoder().decode(buf.subarray(0, n ?? 0)).replace(/\r?\n$/, "");
}
if (password.length < 10) { console.error("La contraseña debe tener al menos 10 caracteres."); Deno.exit(1); }
const hash = await hashPassword(password);
const [old] = await sql`select id from admin_users where lower(email) = ${email}`;
if (old) {
  await sql`update admin_users set password_hash = ${hash} where id = ${old.id}`;
  await sql`delete from admin_sessions where user_id = ${old.id}`;
  console.log("Contraseña actualizada:", email);
} else {
  await sql`insert into admin_users (email, password_hash) values (${email}, ${hash})`;
  console.log("Usuario creado:", email);
}
await sql.end();
