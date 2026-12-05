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
El pedido se registra en `ww-api/order`, que recalcula los precios y descuenta el stock en el servidor.

## Qué se edita desde el panel

- **Modelos y stock:** alta de modelos, precio, descripción, guía de talles propia, colores, fotos, stock por talle, ocultar un modelo.
- **Pedidos:** estado de cada pedido. Cancelar devuelve el stock.
- **Contenido:** promoción y descuento, barra superior, notas de entrega, textos de envíos, pagos, cambios y devoluciones, correo, datos de transferencia, foto de portada y guía de talles general.

Los textos de marca (portada, «Nosotros», redes) están en el objeto `CONFIG` de `index.html`.

## Publicar la API

La función se despliega con la API de Supabase (`POST /v1/projects/<ref>/functions/deploy?slug=ww-api`) o con `supabase functions deploy ww-api`.
Necesita un token de acceso de Supabase, que nunca debe subirse al repositorio (`.env` está ignorado).

## Pendiente de retirar

`catalog.json` y la función `rapid-handler` pertenecen a la versión anterior. Siguen en línea para las páginas que hayan quedado en caché; se pueden borrar cuando ya nadie las use.

## Mercado Pago

El modo (apagado, prueba o producción) y las credenciales se cargan en el panel, pestaña **Mercado Pago**. Se guardan en la tabla `mp_config`, que solo lee `ww-api`; el panel nunca las vuelve a recibir. Si la tabla no tiene credenciales de prueba, se usan los secretos de Supabase `MP_ACCESS_TOKEN` y `MP_WEBHOOK_SECRET`.

- **Prueba:** crédito y débito van a Mercado Pago solo si la tienda se abre con `?mp_test=1`.
- **Producción:** todo pago con crédito o débito va a Mercado Pago.
- El pedido se crea con código `MP-<uuid>` y descuenta stock antes de pagar. Si el pago no llega, hay que cancelarlo para reponer el stock.
- `bright-function` recibe el aviso de pago y lo reenvía a `ww-api/mp-webhook`, que valida la firma y marca el pedido como pagado. En el panel, "Verificar pago" hace la misma consulta a mano.
- Un pedido de Mercado Pago se puede cancelar siempre y pasar a entregado una vez pagado. Si se cancela con el pago acreditado, el panel lo marca como "Pago retenido en Mercado Pago" y ofrece "Devolver pago" (reembolso total).

## Finanzas y visitas

- **Finanzas** (pestaña del panel): ventas cobradas, costo de lo vendido, gastos y ganancia, con tablas por mes, modelo y medio de pago, e historial de ventas. Ganancia = ventas (pedidos en Pagado o Entregado) − costo de proveedor de lo vendido − gastos. No cuenta los pedidos de prueba de Mercado Pago.
- El **costo de proveedor** de cada prenda se carga en el modelo (`products.cost`) y nunca se envía a la tienda. Se usa el costo actual, también para ventas viejas.
- Los **gastos** (mercadería, publicidad, envíos, packaging, comisiones, otros) se cargan en Finanzas y viven en la tabla `expenses`. Las compras de mercadería se muestran aparte y no se restan de la ganancia, porque su costo ya cuenta al vender cada prenda.
- **Visitas** (pestaña del panel): la tienda avisa cada página vista a `ww-api/visit`, que la guarda en la tabla `visits`. No usa cookies ni guarda IP: el visitante es un código al azar que el navegador renueva cada día. Abrir la tienda con `?notrack=1` hace que ese navegador no se cuente.

Si se cambia el backend desde el panel de Supabase, hay que copiar el código a este repositorio: un despliegue desde acá reemplaza lo que esté en línea.
