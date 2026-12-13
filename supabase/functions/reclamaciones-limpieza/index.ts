// Borrado automático de datos de Reclamaciones IA (aviso legal, «Conservación»).
// La lanza cada noche una tarea de pg_cron (ver la migración 20261213000000).
//
// Qué borra:
//  - Solicitudes SIN caso: estado «nueva», «analizada» o «sin_caso» y análisis hecho hace más de 3 meses
//    (si no hay análisis, cuenta desde que llegó la solicitud). Borra primero sus facturas
//    del almacén y, solo si eso sale bien, la fila.
//  - Consultas sin factura de hace más de 3 meses.
//  - Facturas sueltas del almacén (carpeta solicitudes/<id>/ sin solicitud) de hace más de 3 meses.
//
// Qué NO toca nunca:
//  - Cualquier solicitud con otro estado («con_caso», «pagada»). Para proteger un caso con
//    reclamación, se marca «con_caso» con el botón de los correos internos (página /marcar).
//
// Seguridad: solo actúa con la cabecera x-limpieza-token, que tiene que coincidir con el secreto
// reclamaciones_limpieza_token del Vault. Con {"simular": true} no borra nada y solo dice qué borraría.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const BUCKET = "reclamaciones-facturas";
const CARPETA = "solicitudes";
const ESTADOS_SIN_CASO = ["nueva", "analizada", "sin_caso"];
const MESES = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function iguales(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "method" });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const { data: token, error: errToken } = await sb.rpc("reclamaciones_limpieza_token");
  if (errToken || !token) { console.error("[limpieza] sin token en el Vault", errToken?.message); return json(500, { error: "config" }); }
  if (!iguales(req.headers.get("x-limpieza-token") ?? "", String(token))) return json(401, { error: "auth" });

  let simular = false;
  try { simular = (await req.json())?.simular === true; } catch { /* sin cuerpo */ }

  const limite = new Date();
  limite.setMonth(limite.getMonth() - MESES);
  const limiteIso = limite.toISOString();
  const res = { simular, limite: limiteIso, solicitudes: 0, archivos: 0, consultas: 0, sueltos: 0, errores: [] as string[] };

  // 1) Solicitudes sin caso, caducadas.
  const { data: sols, error: e1 } = await sb.from("reclamaciones_solicitudes")
    .select("id, archivos, estado, analisis_at, created_at")
    .in("estado", ESTADOS_SIN_CASO)
    .or(`analisis_at.lt.${limiteIso},and(analisis_at.is.null,created_at.lt.${limiteIso})`)
    .limit(500);
  if (e1) return json(500, { error: "solicitudes", detalle: e1.message });

  for (const s of sols ?? []) {
    if (!UUID.test(s.id) || !ESTADOS_SIN_CASO.includes(s.estado)) continue;
    const rutas = new Set<string>((s.archivos ?? []).filter((r: string) => typeof r === "string" && r.startsWith(`${CARPETA}/${s.id}/`)));
    const { data: lista } = await sb.storage.from(BUCKET).list(`${CARPETA}/${s.id}`, { limit: 100 });
    for (const o of lista ?? []) rutas.add(`${CARPETA}/${s.id}/${o.name}`);
    if (simular) { res.solicitudes++; res.archivos += rutas.size; continue; }
    if (rutas.size) {
      const { error } = await sb.storage.from(BUCKET).remove([...rutas]);
      if (error) { res.errores.push(`archivos ${s.id}: ${error.message}`); continue; } // no se borra la fila: se reintenta mañana
      res.archivos += rutas.size;
    }
    const { error } = await sb.from("reclamaciones_solicitudes").delete()
      .eq("id", s.id).in("estado", ESTADOS_SIN_CASO); // por si el estado cambió mientras tanto
    if (error) res.errores.push(`solicitud ${s.id}: ${error.message}`); else res.solicitudes++;
  }

  // 2) Consultas sin factura, caducadas.
  if (simular) {
    const { count } = await sb.from("reclamaciones_consultas").select("id", { count: "exact", head: true }).lt("created_at", limiteIso);
    res.consultas = count ?? 0;
  } else {
    const { data, error } = await sb.from("reclamaciones_consultas").delete().lt("created_at", limiteIso).select("id");
    if (error) res.errores.push(`consultas: ${error.message}`); else res.consultas = data?.length ?? 0;
  }

  // 3) Facturas sueltas (se subieron pero la solicitud no llegó a guardarse).
  const { data: carpetas } = await sb.storage.from(BUCKET).list(CARPETA, { limit: 1000 });
  for (const c of carpetas ?? []) {
    if (!UUID.test(c.name)) continue;
    const { count } = await sb.from("reclamaciones_solicitudes").select("id", { count: "exact", head: true }).eq("id", c.name);
    if (count) continue; // tiene solicitud: lo decide el paso 1
    const { data: objs } = await sb.storage.from(BUCKET).list(`${CARPETA}/${c.name}`, { limit: 100 });
    const viejos = (objs ?? []).filter((o) => o.created_at && o.created_at < limiteIso).map((o) => `${CARPETA}/${c.name}/${o.name}`);
    if (!viejos.length) continue;
    if (simular) { res.sueltos += viejos.length; continue; }
    const { error } = await sb.storage.from(BUCKET).remove(viejos);
    if (error) res.errores.push(`sueltos ${c.name}: ${error.message}`); else res.sueltos += viejos.length;
  }

  console.log("[limpieza]", JSON.stringify(res));
  if (!simular) {
    await sb.from("reclamaciones_agente_informes").insert({
      tipo: "limpieza",
      informe: `Borrado automático (> ${MESES} meses): ${res.solicitudes} solicitudes sin caso, ${res.archivos} facturas, ${res.consultas} consultas, ${res.sueltos} facturas sueltas.` +
        (res.errores.length ? ` Errores: ${res.errores.join(" | ")}` : ""),
    });
  }
  return json(200, res);
});
