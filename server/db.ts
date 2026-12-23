/* Conexión a la base y aplicación de migraciones. */
import postgres from "postgres";

const url = Deno.env.get("DATABASE_URL");
if (!url) throw new Error("Falta DATABASE_URL.");

export const sql = postgres(url, { max: 10, onnotice: () => {} });

/** Aplica, en orden, los archivos de db/migrations que todavía no se aplicaron. */
export async function migrate(dir: string) {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await sql`select name from schema_migrations`).map((r) => r.name));
  const files: string[] = [];
  try { for await (const f of Deno.readDir(dir)) if (f.isFile && f.name.endsWith(".sql")) files.push(f.name); }
  catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; }
  for (const name of files.sort()) {
    if (done.has(name)) continue;
    const text = await Deno.readTextFile(`${dir}/${name}`);
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${name})`;
    });
    console.log("migración aplicada:", name);
  }
}
