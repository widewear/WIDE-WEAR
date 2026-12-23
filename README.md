# WIDE WEAR

Tienda online de WIDE WEAR. Sitio estático en GitHub Pages con backend en Supabase.

- **Tienda:** https://widewear.github.io/WIDE-WEAR/
- **Panel:** https://widewear.github.io/WIDE-WEAR/admin.html

## Cómo está armado

| Parte | Dónde |
|---|---|
| Tienda (catálogo, carrito, checkout) | `index.html` |
| Panel de administración | `admin.html` |
| API (Edge Function `ww-api`) | `supabase/functions/ww-api/index.ts` |
| Avisos de pago de Mercado Pago (Edge Function `bright-function`) | `supabase/functions/bright-function/mp-webhook.ts` |
| Funciones de la base de datos | `supabase/schema/functions.sql` |
| Cambios aplicados a la base | `supabase/migrations/` |

No hay paso de build: lo que está en `main` es lo que se publica.

La tienda pide todo en un solo llamado (`ww-api/bootstrap`): modelos, stock, fotos, precios y textos.
El pedido se registra en `ww-api/order`, que recalcula los precios y verifica que haya stock.

**Stock:** un pedido no descuenta stock al crearse. Se descuenta cuando pasa a Pagado y se repone si después se cancela (disparador `ww_stock_status_trigger` en la tabla `orders`). Si al pagar ya no hay stock, el pedido queda pagado con `stock_conflict` y el panel lo marca como «Pagado sin stock»: hay que conseguir la prenda o devolver el pago.

**Límites:** desde una misma conexión se aceptan hasta 5 pedidos cada 10 minutos y 12 por día, y 90 páginas vistas cada 10 minutos. La tabla `rate_hits` guarda una huella del IP que cambia cada día, no el IP.

## El panel

| Pestaña | Para qué |
|---|---|
| **Modelos y stock** | Alta de modelos, precio, costo de proveedor, descripción, guía de talles propia, colores, fotos, stock por talle, ocultar un modelo. |
| **Pedidos** | Estado de cada pedido. Cancelar devuelve el stock. En los pedidos de Mercado Pago: verificar el pago y devolverlo. |
| **Finanzas** | Ventas cobradas, costo de lo vendido, gastos y ganancia; historial de ventas; registro de gastos. |
| **Visitas** | Visitantes por día, recorrido hasta la compra, productos más vistos, origen y dispositivo. |
| **Contenido** | Promoción y descuento, barra superior, notas de entrega, textos de envíos, pagos, cambios y devoluciones, correo, datos de transferencia, foto de portada y guía de talles general. |
| **Mercado Pago** | Modo (apagado, prueba o producción) y credenciales. |

Los textos de marca (portada, «Nosotros», redes) están en el objeto `CONFIG` de `index.html`.
Un texto vacío en Contenido no se muestra en la tienda.

Entran al panel los usuarios de Supabase que tengan una fila en `admin_users`. El registro público está cerrado.

## Mercado Pago

El modo y las credenciales se cargan en la pestaña **Mercado Pago**. Se guardan en la tabla `mp_config`, que solo lee `ww-api`; el panel nunca las vuelve a recibir. Si la tabla no tiene credenciales de prueba, se usan los secretos de Supabase `MP_ACCESS_TOKEN` y `MP_WEBHOOK_SECRET`.

- **Prueba:** crédito y débito van a Mercado Pago solo si la tienda se abre con `?mp_test=1`.
- **Producción:** todo pago con crédito o débito va a Mercado Pago.
- El pedido se crea con código `MP-<uuid>`. El enlace de pago vence a los 15 minutos; si a los 20 no hay pago, el pedido se cancela solo la próxima vez que se abre el panel, previa consulta a Mercado Pago.
- `bright-function` recibe el aviso de pago y lo reenvía a `ww-api/mp-webhook`, que valida la firma y marca el pedido como pagado. En el panel, «Verificar pago» hace la misma consulta a mano.
- Un pedido de Mercado Pago se puede cancelar siempre y pasar a entregado una vez pagado. «Pagado» lo marca solo Mercado Pago, nunca el panel.
- Si se cancela con el pago acreditado, el panel lo marca como «Pago retenido en Mercado Pago» y ofrece «Devolver pago» (reembolso total).

## Finanzas

Ganancia = ventas cobradas (pedidos en Pagado o Entregado) − costo de proveedor de lo vendido − gastos.

- El **costo de proveedor** de cada prenda se carga en el modelo (`products.cost`) y nunca se envía a la tienda. Se usa el costo actual, también para ventas viejas.
- Los **gastos** (mercadería, publicidad, envíos, packaging, comisiones, otros) viven en la tabla `expenses`.
- Las compras de mercadería se muestran aparte y no se restan de la ganancia, porque su costo ya cuenta al vender cada prenda. Registrar una compra no suma stock.
- Los pedidos de prueba de Mercado Pago no se cuentan.

## Visitas

La tienda avisa cada página vista a `ww-api/visit`, que la guarda en la tabla `visits`. No usa cookies ni guarda IP: el visitante es un código al azar que el navegador renueva cada día. Se cuenta desde el 5/12/2026.

Abrir la tienda con `?notrack=1` hace que ese navegador no se cuente; `?notrack=0` lo revierte.

## Base de datos

| Tabla | Contenido |
|---|---|
| `products`, `product_variants`, `colors`, `sizes`, `inventory` | Catálogo y stock |
| `orders`, `order_items`, `stock_movements` | Pedidos y movimientos de stock |
| `site_settings` | Precios, promoción, textos y guía de talles general |
| `mp_config` | Modo y credenciales de Mercado Pago |
| `expenses` | Gastos |
| `visits` | Páginas vistas |
| `rate_hits` | Contador de intentos por conexión, para el límite de pedidos y visitas |
| `admin_users` | Quién puede entrar al panel |

Las fotos están en el bucket público `product-photos`.

`mp_config`, `expenses`, `visits` y `rate_hits` solo se leen con la clave de servicio, desde `ww-api`. Una tabla o función nueva necesita su permiso explícito para `service_role` y hay que quitárselo a `anon` y `authenticated`; las migraciones de `supabase/migrations/` muestran cómo.

## Publicar

- **Tienda y panel:** un push a `main`. GitHub Pages tarda cerca de un minuto.
- **API:** con la API de Supabase (`POST /v1/projects/<ref>/functions/deploy?slug=ww-api`) o con `supabase functions deploy ww-api`. Necesita un token de acceso de Supabase, que nunca debe subirse al repositorio (`.env` está ignorado).
- **Base:** cada cambio va en un archivo de `supabase/migrations/`, con la forma de revertirlo. Antes de aplicarlo, hacer una copia de las tablas.

Después de desplegar la API, comprobar que `ww-api/bootstrap` responde: si falla, la tienda no carga.

Si se cambia el backend desde el panel de Supabase, hay que copiar el código a este repositorio: un despliegue desde acá reemplaza lo que esté en línea.

## Versión en contenedor (en preparación)

Todo el sitio en un `docker compose`, sin Supabase ni GitHub Pages: proxy con HTTPS (Caddy), aplicación (Deno), PostgreSQL y copias diarias. La tienda real sigue en Supabase hasta el corte.

| Parte | Dónde |
|---|---|
| Servicios | `docker-compose.yml`, `Caddyfile`, `Dockerfile` |
| API, login del panel y fotos | `server/` |
| Tienda y panel sin Supabase | `web/` (copias de `index.html` y `admin.html`) |
| Esquema de la base | `db/init/001_schema.sql`; cambios posteriores en `db/migrations/` |
| Migración, copias, usuarios y prueba | `scripts/` |

Arranque:

1. Copiar `.env.example` a `.env` y completar dirección, contraseña de la base y clave del servidor.
2. `docker compose up -d --build`
3. `scripts/crear-admin.sh correo@ejemplo.com` crea el usuario del panel.
4. `scripts/prueba.py https://la-tienda` comprueba que todo responde.

Migrar desde Supabase: `scripts/migrar-desde-supabase.py` baja tablas y fotos, carga los datos en una base vacía y copia las fotos. Los usuarios del panel se crean de nuevo.

Copias: el servicio `backup` guarda la base cada día en `BACKUP_DIR` (14 días) y las fotos (dos copias). `scripts/restaurar.sh` reemplaza la base por una copia.

Diferencias con la versión en Supabase: el panel entra con una cookie de sesión propia, las fotos viven en un volumen y se sirven en `/fotos/`, y el aviso de pago de Mercado Pago llega a `/api/mp-webhook`.

## Historial de mejoras

**4 de diciembre de 2026**

- Se cerró una función de la base que cualquier visitante podía ejecutar para cambiar precios, y se cerró el registro público de usuarios.
- El backend quedó guardado en el repositorio y se eliminaron los archivos de Netlify sin uso.
- API nueva (`ww-api`): la tienda arranca con un llamado en vez de siete y los errores internos ya no se muestran.
- Precios, promoción y textos pasaron a la base y se editan desde el panel.
- Panel ampliado: precio, descripción, fotos, colores, ocultar modelos y pestaña Contenido.
- Vista previa al compartir, favicon, logos más livianos y fotos que se achican al subirlas.
- El checkout no pide dirección cuando es retiro y la confirmación del pedido sobrevive a una recarga.
- Descripciones y fotos de los cinco modelos, y guía de talles por modelo.

**5 de diciembre de 2026**

- Mercado Pago en modo prueba, con su código en el repositorio.
- Pestaña Mercado Pago para el modo y las credenciales; devolución de pagos desde el panel.
- Pestaña Finanzas: ganancia, costo por prenda, gastos e historial de ventas.
- Pestaña Visitas y registro de páginas vistas.

**7 de diciembre de 2026**

- Límite de pedidos y de visitas por conexión, después de una prueba de carga que mostró que no había ninguno.
- Los pedidos con tarjeta que no se pagan se cancelan solos.
- El panel avisa cuando un pedido quedó pagado sin stock.
- Se guardó en el repositorio el backend desplegado (banner de portada y nuevo manejo del stock).

## Pendiente

- Cargar el costo de proveedor de cada modelo, los gastos, los textos de envíos y cambios, el punto de retiro y la foto de portada.
- Como el stock se descuenta al pagar, dos personas pueden pagar la última prenda: revisar los pedidos «Pagado sin stock».
- Correo de confirmación del pedido.
- Retirar `catalog.json` y la función `rapid-handler`, de la versión anterior. Siguen en línea para las páginas que hayan quedado en caché; `rapid-handler` lee `catalog.json`, así que se borran juntos.
