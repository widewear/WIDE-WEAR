/* WIDE WEAR — entrada de los avisos de pago de Mercado Pago.

   Mercado Pago tiene configurada la dirección de esta función. Acá no se decide nada:
   el aviso se reenvía tal cual a ww-api (ruta mp-webhook), que valida la firma con las
   credenciales cargadas en el panel y actualiza el pedido. */
const TARGET = `${Deno.env.get("SUPABASE_URL")}/functions/v1/ww-api/mp-webhook`;

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response(JSON.stringify({ message: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json" } });
  try {
    const response = await fetch(TARGET + new URL(req.url).search, {
      method: "POST",
      headers: {
        "Content-Type": req.headers.get("content-type") || "application/json",
        "x-signature": req.headers.get("x-signature") || "",
        "x-request-id": req.headers.get("x-request-id") || "",
      },
      body: await req.text(),
    });
    return new Response(await response.text(), { status: response.status, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error("No se pudo reenviar el aviso:", e instanceof Error ? e.message : e);
    return new Response(JSON.stringify({ message: "Processing failed" }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
