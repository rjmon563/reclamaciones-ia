// Marca (o desmarca) una solicitud como «caso en trámite» para que el borrado automático
// (reclamaciones-limpieza) no la toque. La usa la página /marcar de la web, a la que se llega
// desde el enlace de los correos internos de contacto@ (aviso de solicitud y borrador de análisis).
//
// Seguridad: cada enlace lleva una firma HMAC-SHA256 del id de la solicitud, hecha con la clave
// reclamaciones_marcar_clave del Vault. Sin esa firma no se puede leer ni cambiar nada, y la
// respuesta nunca incluye datos personales: solo el estado.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const ORIGEN = "https://reclamacionesia.es";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIN_CASO = ["nueva", "analizada", "sin_caso"];
const EN_TRAMITE = "con_caso"; // valor ya admitido por la tabla (check reclamaciones_solicitudes_estado_check)

const CORS = {
  "Access-Control-Allow-Origin": ORIGEN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
  "Vary": "Origin",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function firmar(clave: string, id: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(clave), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const f = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(id.toLowerCase()));
  return [...new Uint8Array(f)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function iguales(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { error: "method" });

  let id = "", t = "", accion = "";
  try { const b = await req.json(); id = String(b.id ?? ""); t = String(b.t ?? ""); accion = String(b.accion ?? "ver"); } catch { /* vacío */ }
  if (!UUID.test(id) || !/^[0-9a-f]{64}$/.test(t) || !["ver", "marcar", "desmarcar"].includes(accion)) return json(400, { error: "datos" });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: clave } = await sb.rpc("reclamaciones_marcar_clave");
  if (!clave) return json(500, { error: "config" });
  if (!iguales(t, await firmar(String(clave), id))) return json(401, { error: "enlace" });

  const { data: s, error } = await sb.from("reclamaciones_solicitudes").select("estado").eq("id", id).maybeSingle();
  if (error) return json(500, { error: "db" });
  if (!s) return json(404, { error: "no_existe" }); // ya borrada o nunca existió

  if (accion === "marcar" && s.estado !== EN_TRAMITE) {
    const { data, error: e } = await sb.from("reclamaciones_solicitudes").update({ estado: EN_TRAMITE })
      .eq("id", id).in("estado", SIN_CASO).select("estado");
    if (e) return json(500, { error: "db" });
    if (!data?.length) return json(409, { error: "estado", estado: s.estado });
    return json(200, { estado: EN_TRAMITE });
  }
  if (accion === "desmarcar" && s.estado === EN_TRAMITE) {
    const { error: e } = await sb.from("reclamaciones_solicitudes").update({ estado: "analizada" }).eq("id", id).eq("estado", EN_TRAMITE);
    if (e) return json(500, { error: "db" });
    return json(200, { estado: "analizada" });
  }
  return json(200, { estado: s.estado });
});
