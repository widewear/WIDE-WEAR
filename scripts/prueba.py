#!/usr/bin/env python3
"""Prueba de humo de una tienda en marcha.

  ADMIN_EMAIL=... ADMIN_PASSWORD=... scripts/prueba.py https://tienda.ejemplo.com [--completa]

Sin --completa solo lee. Con --completa además crea pedidos de prueba (quedan cancelados), sube y borra una
foto, y crea y borra un gasto y una categoría: usarla en una copia de prueba, no en la tienda real.
"""
import base64, http.cookiejar, json, os, sys, urllib.error, urllib.request, uuid

base = next((a for a in sys.argv[1:] if not a.startswith("--")), "").rstrip("/") or sys.exit(__doc__)
full = "--completa" in sys.argv
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
UA = "Mozilla/5.0 (X11; Linux x86_64) prueba-de-humo"
fails = 0


def call(path, body=None, raw=None, ctype="application/json", method=None):
    data = raw if raw is not None else (None if body is None else json.dumps(body).encode())
    req = urllib.request.Request(base + path, data=data, method=method, headers={"User-Agent": UA, **({"Content-Type": ctype} if data is not None else {})})
    try:
        with opener.open(req, timeout=30) as r:
            text = r.read()
            status = r.status
    except urllib.error.HTTPError as e:
        text, status = e.read(), e.code
    try:
        return status, json.loads(text)
    except Exception:
        return status, text


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok    " if ok else "FALLA ") + name + (f"  [{detail}]" if detail and not ok else ""))


def stock(key):
    return next(v["qty"] for v in call("/api/admin/data")[1]["variants"] if v["key"] == key)


s, d = call("/api/health"); check("servidor y base", s == 200 and d.get("ok"), d)
s, boot = call("/api/bootstrap"); check("catálogo de la tienda", s == 200 and isinstance(boot.get("products"), list), s)
for p in ("/", "/admin.html"):
    s, d = call(p); check("página " + p, s == 200 and b"<html" in d[:300].lower(), s)
s, d = call("/api/admin/data"); check("panel cerrado sin sesión", s == 401, s)
s, d = call("/api/login", {"email": os.environ.get("ADMIN_EMAIL", ""), "password": "incorrecta-" + uuid.uuid4().hex}); check("contraseña incorrecta rechazada", s == 401, s)
s, d = call("/api/login", {"email": os.environ.get("ADMIN_EMAIL", ""), "password": os.environ.get("ADMIN_PASSWORD", "")}); check("ingreso al panel", s == 200, d)
s, d = call("/api/session"); check("sesión activa", s == 200 and d.get("ok") is True, d)
s, data = call("/api/admin/data"); check("datos del panel", s == 200 and all(k in data for k in ("orders", "products", "variants", "settings", "mp", "expenses", "categories")), s)
if s == 200:
    print(f"      {len(data['products'])} modelos, {len(data['orders'])} pedidos, {sum(v['qty'] for v in data['variants'])} unidades en stock, Mercado Pago: {data['mp']['active']}")
s, d = call("/api/admin/visits?days=30"); check("resumen de visitas", s == 200 and "days" in d, s)
s, d = call("/api/admin/photos?folders=" + ",".join(p["slug"] for p in boot["products"])); check("lista de fotos", s == 200 and "photos" in d, d)

if full and data["mp"]["active"] == "live":
    sys.exit("Mercado Pago está en producción: la prueba completa no corre en una tienda real.")
if full:
    # foto: subir, ver por el proxy, borrar
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
    name = f"prueba-{uuid.uuid4().hex[:8]}.png"
    s, d = call(f"/api/admin/photo?folder=_site&name={name}", raw=png, ctype="image/png"); check("subir foto", s == 200, d)
    s, got = call(f"/fotos/_site/{name}"); check("foto servida", s == 200 and got == png, s)
    s, d = call("/api/admin/photo?folder=_site&name=../x.png", raw=png, ctype="image/png"); check("nombre de foto peligroso rechazado", s == 400, s)
    s, d = call(f"/api/admin/photo?folder=_site&name=x.html", raw=b"<script>", ctype="text/html"); check("archivo que no es foto rechazado", s == 400, s)
    s, d = call("/api/admin/photo-delete", {"folder": "_site", "name": name}); check("borrar foto", s == 200, d)

    # gasto y categoría
    s, d = call("/api/admin/expense", {"amount": 1234, "date": "2026-01-02", "category": "otros", "description": "PRUEBA (borrar)"}); check("registrar gasto", s == 200, d)
    exp = next((e for e in call("/api/admin/data")[1]["expenses"] if e["description"] == "PRUEBA (borrar)"), None)
    check("gasto con su fecha", bool(exp) and exp["date"] == "2026-01-02", exp)
    s, d = call("/api/admin/expense-delete", {"id": exp["id"]}) if exp else (0, ""); check("borrar gasto", s == 200, d)
    cat = "Prueba " + uuid.uuid4().hex[:6]
    s, d = call("/api/admin/category", {"name": cat, "sizeType": "numeric"}); check("crear categoría", s == 200, d)
    cid = next((c["id"] for c in call("/api/admin/data")[1]["categories"] if c["name"] == cat), None)
    s, d = call("/api/admin/category", {"id": cid, "remove": True}); check("borrar categoría", s == 200, d)
    s, d = call("/api/admin/settings", {"pricing": data["settings"]["pricing"]}); check("guardar precios", s == 200, d)
    one = data["products"][0]
    s, d = call("/api/admin/model-update", {"slug": one["slug"], "description": one["description"], "sizeGuide": one["sizeGuide"] or {}}); check("guardar modelo", s == 200, d)

    # pedido: el stock baja al pagar y vuelve al cancelar
    v = next((v for v in data["variants"] if v["qty"] > 0), None)
    if not v:
        check("hay stock para probar un pedido", False)
    else:
        order = {"payment": "efectivo", "delivery": "retiro", "items": [{"slug": v["slug"], "color": v["color"], "size": v["size"], "qty": 1}],
                 "customer": {"nombre": "PRUEBA Humo (borrar)", "tel": "1100000000", "mail": "prueba@example.com", "prov": "Buenos Aires", "loc": "Prueba"}}
        before = stock(v["key"])
        s, d = call("/api/order", order); check("crear pedido", s == 200 and d.get("order", {}).get("id"), d)
        code = d["order"]["id"]; codes = [code]
        check("el pedido sin pagar no descuenta stock", stock(v["key"]) == before)
        s, d = call("/api/admin/order-status", {"id": code, "status": "pagado"}); check("marcar pagado", s == 200, d)
        check("al pagar descuenta stock", stock(v["key"]) == before - 1)
        s, d = call("/api/admin/order-status", {"id": code, "status": "cancelado"}); check("cancelar", s == 200, d)
        check("al cancelar repone stock", stock(v["key"]) == before)
        s, d = call("/api/admin/order-status", {"id": code, "status": "pagado"}); check("un cancelado no se reabre", s == 400, d)
        bad = dict(order, items=[{"slug": v["slug"], "color": v["color"], "size": v["size"], "qty": 1}], payment="bitcoin")
        s, d = call("/api/order", bad); check("medio de pago inválido rechazado", s == 400, s)
        limited = False
        for _ in range(6):
            s, d = call("/api/order", order)
            if s == 200: codes.append(d["order"]["id"])
            else: limited = s == 409 and "varios pedidos" in d.get("error", ""); break
        check("límite de pedidos por conexión", limited and len(codes) == 5, f"{len(codes)} aceptados")
        for c in codes[1:]: call("/api/admin/order-status", {"id": c, "status": "cancelado"})
        check("stock intacto al terminar", stock(v["key"]) == before)
    s, d = call("/api/visit", {"v": str(uuid.uuid4()), "page": "inicio", "slug": "", "ref": "prueba.example.com"}); check("registrar visita", s == 200, d)

s, d = call("/api/logout", {}); check("cerrar sesión", s == 200, d)
s, d = call("/api/admin/data"); check("panel cerrado después de salir", s == 401, s)
print("\nTodo en orden." if not fails else f"\n{fails} fallas.")
sys.exit(1 if fails else 0)
