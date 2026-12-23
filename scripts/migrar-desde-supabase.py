#!/usr/bin/env python3
"""Pasa una tienda de Supabase al contenedor.

  1. bajar   Descarga tablas y fotos de Supabase a una carpeta.
             SUPABASE_TOKEN=... scripts/migrar-desde-supabase.py bajar <ref-del-proyecto> <carpeta>
  2. sql     Escribe el SQL que carga esas tablas en la base del contenedor.
             scripts/migrar-desde-supabase.py sql <carpeta> | docker compose exec -T db psql -U tienda -d tienda -v ON_ERROR_STOP=1
  3. fotos   Copia las fotos al volumen de la aplicación.
             scripts/migrar-desde-supabase.py fotos <carpeta>

La carpeta contiene datos personales de clientes y credenciales de Mercado Pago: no subirla a ningún repositorio.
Los usuarios del panel no se migran: se crean de nuevo con scripts/crear-admin.sh.
"""
import json, os, subprocess, sys, time, urllib.error, urllib.parse, urllib.request

# En orden de dependencias. admin_users y rate_hits no se migran.
TABLES = ["product_categories", "colors", "sizes", "products", "product_variants", "inventory", "product_photos",
          "orders", "order_items", "stock_movements", "stock_purchases", "purchases", "purchase_items",
          "sales", "sale_items", "site_settings", "mp_config", "expenses", "visits"]
BUCKET = "product-photos"


def query(ref, token, text):
    body = json.dumps({"query": text}).encode()
    for attempt in range(5):
        req = urllib.request.Request(f"https://api.supabase.com/v1/projects/{ref}/database/query/read-only", data=body,
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                              "User-Agent": "migracion-tienda"})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                sys.exit("Supabase rechazó el token.")
            time.sleep(4)
        except OSError:
            time.sleep(4)
    sys.exit("Supabase no respondió.")


def bajar(ref, folder):
    token = os.environ.get("SUPABASE_TOKEN") or sys.exit("Falta SUPABASE_TOKEN.")
    os.makedirs(os.path.join(folder, "fotos"), exist_ok=True)
    for t in TABLES:
        rows = query(ref, token, f'select * from public."{t}"')
        json.dump(rows, open(os.path.join(folder, t + ".json"), "w"))
        print(f"{t}: {len(rows)} filas")
    objects = query(ref, token, f"select name, (metadata->>'size')::bigint as size from storage.objects where bucket_id = '{BUCKET}' order by name")
    json.dump(objects, open(os.path.join(folder, "storage_objetos.json"), "w"))
    missing = 0
    for o in objects:
        if o["name"].endswith(".emptyFolderPlaceholder"):
            continue
        dst = os.path.join(folder, "fotos", o["name"])
        if os.path.exists(dst) and os.path.getsize(dst) == o["size"]:
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        url = f"https://{ref}.supabase.co/storage/v1/object/public/{BUCKET}/" + urllib.parse.quote(o["name"])
        try:
            with urllib.request.urlopen(url, timeout=180) as r:
                open(dst, "wb").write(r.read())
        except Exception as e:
            missing += 1
            print(f"FALTA {o['name']}: {e}", file=sys.stderr)
    print(f"fotos: {len(objects) - missing} de {len(objects)}")
    if missing:
        sys.exit(1)


def sql(folder):
    out = ["begin;",
           "do $$ begin if exists (select 1 from orders) or exists (select 1 from products) then "
           "raise exception 'La base ya tiene datos: la migración solo se carga en una base vacía.'; end if; end $$;"]
    for t in TABLES:
        path = os.path.join(folder, t + ".json")
        if not os.path.exists(path):
            continue
        text = open(path).read()
        # Las fotos pasan de la dirección de Supabase a /fotos/ en el mismo sitio.
        text = __import__("re").sub(r"https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/" + BUCKET + "/", "/fotos/", text)
        tag = "$migracion$"
        assert tag not in text
        out.append(f"insert into {t} select * from jsonb_populate_recordset(null::{t}, {tag}{text}{tag}::jsonb);")
    out.append("commit;")
    out.append("select 'pedidos' as tabla, count(*) from orders union all select 'modelos', count(*) from products "
               "union all select 'unidades en stock', coalesce(sum(quantity), 0) from inventory union all select 'visitas', count(*) from visits;")
    sys.stdout.write("\n".join(out) + "\n")


def fotos(folder):
    src = os.path.join(folder, "fotos")
    if not os.path.isdir(src) or not os.listdir(src):
        sys.exit(f"No hay fotos en {src}.")
    tar = subprocess.Popen(["tar", "-C", src, "--exclude=.emptyFolderPlaceholder", "-c", "."], stdout=subprocess.PIPE)
    subprocess.run(["docker", "compose", "exec", "-T", "-u", "root", "app", "sh", "-c",
                    "tar -C /data/fotos -x && chown -R deno:deno /data/fotos && find /data/fotos -type f | wc -l"],
                   stdin=tar.stdout, check=True)


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == "bajar": bajar(a[1], a[2])
    elif len(a) == 2 and a[0] == "sql": sql(a[1])
    elif len(a) == 2 and a[0] == "fotos": fotos(a[1])
    else: sys.exit(__doc__)
