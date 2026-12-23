/* Fotos de los modelos y del sitio: archivos en un volumen, servidos por el proxy en /fotos/. */
import { fail, json, readJson, str } from "./http.ts";

const DIR = Deno.env.get("PHOTOS_DIR") || "/data/fotos";
const IMAGE_EXT = /\.(avif|gif|jpe?g|png|webp)$/i;
const TYPES: Record<string, RegExp> = {
  "image/jpeg": /\.jpe?g$/i, "image/png": /\.png$/i, "image/webp": /\.webp$/i, "image/avif": /\.avif$/i, "image/gif": /\.gif$/i,
};
const MAX_BYTES = 15 * 1024 * 1024;
const FOLDER = /^(_site|[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

type Photo = { name: string; v: string };

export async function listPhotos(folder: string): Promise<Photo[]> {
  if (!FOLDER.test(folder)) return [];
  const out: Photo[] = [];
  try {
    for await (const f of Deno.readDir(`${DIR}/${folder}`)) {
      if (!f.isFile || !IMAGE_EXT.test(f.name)) continue;
      const info = await Deno.stat(`${DIR}/${folder}/${f.name}`);
      out.push({ name: f.name, v: String(Math.floor((info.mtime?.getTime() ?? 0) / 1000)) });
    }
  } catch (e) { if (!(e instanceof Deno.errors.NotFound)) console.error("fotos de", folder, e); }
  return out.sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true, sensitivity: "base" }));
}

export const photoUrl = (folder: string, p: Photo) => `/fotos/${encodeURIComponent(folder)}/${encodeURIComponent(p.name)}?v=${p.v}`;

/** Fotos de un modelo para la tienda: primero la de portada (AAfoto), después el resto por nombre. */
export async function photosOf(slug: string): Promise<string[]> {
  const rank = (name: string) => (/^AAfoto(?:-|\.|$)/i.test(name) ? 0 : /^foto(\.[^.]+)?$/i.test(name) ? 1 : 2);
  return (await listPhotos(slug)).sort((a, b) => rank(a.name) - rank(b.name)).map((p) => photoUrl(slug, p));
}

/** Nombres de las fotos de cada carpeta pedida: ?folders=musa,saint */
export async function adminPhotos(req: Request) {
  const folders = (new URL(req.url).searchParams.get("folders") || "").split(",").filter((f) => FOLDER.test(f)).slice(0, 500);
  const entries = await Promise.all(folders.map(async (f) => [f, await listPhotos(f)] as const));
  return json({ photos: Object.fromEntries(entries) });
}

/** Sube una foto: el cuerpo del pedido es el archivo. ?folder=musa&name=foto-02-….jpg */
export async function adminUploadPhoto(req: Request) {
  const q = new URL(req.url).searchParams;
  const folder = q.get("folder") || "", name = q.get("name") || "";
  const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!FOLDER.test(folder) || !NAME.test(name) || name.includes("..")) throw fail(400, "Nombre de foto inválido.");
  if (!TYPES[type] || !TYPES[type].test(name)) throw fail(400, "Formato no admitido: usá JPG, PNG, WEBP, AVIF o GIF.");
  if (Number(req.headers.get("content-length") || 0) > MAX_BYTES) throw fail(413, "La foto supera el límite de 15 MB.");
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) throw fail(400, "La foto está vacía.");
  if (bytes.length > MAX_BYTES) throw fail(413, "La foto supera el límite de 15 MB.");

  await Deno.mkdir(`${DIR}/${folder}`, { recursive: true });
  try { await Deno.writeFile(`${DIR}/${folder}/${name}`, bytes, { createNew: true, mode: 0o644 }); }
  catch (e) { if (e instanceof Deno.errors.AlreadyExists) throw fail(409, "Ya existe una foto con ese nombre."); throw e; }
  const [photo] = (await listPhotos(folder)).filter((p) => p.name === name);
  return json({ ok: true, name, url: photoUrl(folder, photo) });
}

export async function adminDeletePhoto(req: Request) {
  const b = await readJson(req);
  const folder = str(b.folder, 80), name = str(b.name, 130);
  if (!FOLDER.test(folder) || !NAME.test(name) || name.includes("..")) throw fail(400, "Nombre de foto inválido.");
  try { await Deno.remove(`${DIR}/${folder}/${name}`); }
  catch (e) { if (e instanceof Deno.errors.NotFound) throw fail(404, "Esa foto ya no existe."); throw e; }
  return json({ ok: true });
}
