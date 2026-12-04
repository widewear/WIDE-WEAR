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
