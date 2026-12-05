import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {auth:{persistSession:false}});
const reply = (status:number, message:string) => new Response(JSON.stringify({message}), {status,headers:{"Content-Type":"application/json"}});
Deno.serve(async (req) => {
  if(req.method !== "POST") return reply(405,"Method not allowed");
  try {
    const secret = Deno.env.get("MP_WEBHOOK_SECRET"), token = Deno.env.get("MP_ACCESS_TOKEN");
    if(!secret || !token || Deno.env.get("MP_MODE") !== "test") return reply(503,"Test configuration missing");
    const id = new URL(req.url).searchParams.get("data.id");
    const rid = req.headers.get("x-request-id");
    console.log("MP webhook diagnostic", {
  hasSignature: !!req.headers.get("x-signature"),
  hasRequestId: !!rid,
  hasSecret: !!secret,
  orderId: id
});
    const parts = Object.fromEntries((req.headers.get("x-signature") || "").split(",").map(s=>s.trim().split("=",2)));
    if(!id || !rid || !/^\d+$/.test(parts.ts || "") || !/^[a-f0-9]{64}$/i.test(parts.v1 || "")) return reply(401,"Invalid signature");
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
    const sig = Uint8Array.from(parts.v1.match(/../g)!,s=>parseInt(s,16));
    if(!await crypto.subtle.verify("HMAC",key,sig,enc.encode(`id:${id.toLowerCase()};request-id:${rid};ts:${parts.ts};`))) return reply(401,"Invalid signature");
    const body = await req.json();
    if(body.type !== "order" || String(body.data?.id).toLowerCase() !== id.toLowerCase()) return reply(400,"Invalid event");
    const r = await fetch(`https://api.mercadopago.com/v1/orders/${encodeURIComponent(id)}`,{headers:{Authorization:`Bearer ${token}`}});
    if(!r.ok) return reply(502,"Order lookup failed");
    const m = await r.json();
    const {data:o,error} = await db.from("orders").select("id,order_code,status,payment,totals").eq("order_code",m.external_reference).maybeSingle();
    if(error) throw error;
    if(!o) return reply(200,"Unrelated order");
    if(o.payment?.mp_test !== true || !o.payment.mp_id) return reply(503,"Order not linked yet");
    if(String(m.id).toLowerCase() !== id.toLowerCase() || m.id !== o.payment.mp_id || m.currency !== "ARS" || Number(m.total_amount) !== Number(o.totals.total)) return reply(409,"Order mismatch");
    if(o.status === "cancelado") return reply(200,"Canceled local test order");
    const paid = m.status === "processed" && m.status_detail === "accredited" && Number(m.total_paid_amount) === Number(o.totals.total);
    const {data:updated,error:err} = await db.from("orders").update({payment:{...o.payment,mp_status:m.status,mp_detail:m.status_detail},updated_at:new Date().toISOString(),...(paid && ["pendiente","confirmado"].includes(o.status)?{status:"pagado"}:{})}).eq("id",o.id).eq("status",o.status).select("id");
    if(err) throw err;
    if(!updated?.length) return reply(503,"Concurrent update; retry");
    return reply(200,"OK");
  } catch(e) { console.error("Webhook processing failed", e instanceof Error ? e.message : "Database error"); return reply(500,"Processing failed"); }
});