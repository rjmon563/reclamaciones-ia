// Aviso por correo de cada solicitud nueva de Reclamaciones IA.
// Se llama desde un trigger de la base de datos con {id}.
// Es seguro aunque sea pública: solo actúa sobre solicitudes reales, recientes
// y aún no avisadas, y envía un único correo por solicitud.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const DESTINO = "contacto@reclamacionesia.es";           // aviso interno para Antonio
const REMITENTE = "Reclamaciones IA <avisos@reclamacionesia.es>";
const RESPONDER_A = "contacto@reclamacionesia.es";
const BUCKET = "reclamaciones-facturas";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TIPOS: Record<string, string> = { particular: "Particular", autonomo: "Autónomo", empresa: "Empresa" };
const AVISOS: Record<string, string> = { si: "Sí", no: "No", no_se: "No lo sabe" };

function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// Aviso push al móvil por Telegram (además del correo a contacto@).
// Necesita el secreto TELEGRAM_BOT_TOKEN en Supabase; el chat de destino va fijo abajo.
// Si faltan o Telegram falla, no se frena nada: el correo sigue saliendo igual.
const TELEGRAM_CHAT_ANTONIO = "1026969754";

async function avisarTelegram(texto: string) {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  // El chat de Antonio va fijo: no es secreto y así no depende de cómo se copie en Supabase.
  const chat = TELEGRAM_CHAT_ANTONIO;
  const chatEnv = Deno.env.get("TELEGRAM_CHAT_ID");
  if (chatEnv && chatEnv.trim() !== chat) console.warn("[aviso] TELEGRAM_CHAT_ID en Supabase no coincide (termina en", chatEnv.trim().slice(-3), "); se usa el fijo");
  if (!token) { console.warn("[aviso] Telegram sin configurar"); return; }
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: texto, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) console.error("[aviso] Telegram:", r.status, (await r.text()).slice(0, 300));
  } catch (e) {
    console.error("[aviso] Telegram falló:", (e as Error).message);
  }
}

// Enlace firmado para marcar la solicitud como «caso en trámite» (ver reclamaciones-marcar).
// Si falta la clave, devuelve "" y el correo sale igual, sin el botón.
async function enlaceMarcar(sb: any, id: string): Promise<string> {
  try {
    const { data: clave } = await sb.rpc("reclamaciones_marcar_clave");
    if (!clave) return "";
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(clave)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const f = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(id.toLowerCase()));
    const t = [...new Uint8Array(f)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `https://reclamacionesia.es/marcar?id=${id}&t=${t}`;
  } catch {
    return "";
  }
}

function bloqueMarcar(url: string): string {
  if (!url) return "";
  return `<div style="margin:18px 0 0;padding:12px 14px;border:1px solid #0F6B5C;border-radius:10px;background:#E3F2EE">
    <p style="margin:0 0 8px;font-size:14px"><strong>¿Hay caso y vas a tramitar la reclamación?</strong> Márcalo para que no se borre a los 3 meses.</p>
    <a href="${url}" style="display:inline-block;padding:8px 16px;border-radius:999px;background:#0F6B5C;color:#fff;text-decoration:none;font-weight:bold;font-size:14px">Marcar como caso en trámite</a>
  </div>`;
}

function horaMadrid(d: Date): string {
  return d.toLocaleString("es-ES", { timeZone: "Europe/Madrid", weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "method" });
  let id = "";
  try { id = String((await req.json()).id ?? ""); } catch { /* vacío */ }
  if (!UUID.test(id)) return json(400, { error: "id" });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  // Reclamar la solicitud: solo si es reciente y no se ha avisado ya
  const hace15 = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const { data: rows, error } = await sb
    .from("reclamaciones_solicitudes")
    .update({ notificado_at: new Date().toISOString() })
    .eq("id", id).is("notificado_at", null).gte("created_at", hace15)
    .select("*");
  if (error) return json(500, { error: "db", detail: error.message });
  if (!rows || rows.length === 0) return json(200, { skipped: true });
  const s = rows[0];

  const liberar = () => sb.from("reclamaciones_solicitudes").update({ notificado_at: null }).eq("id", id);

  // Enlaces temporales (7 días) a las facturas
  const enlaces: string[] = [];
  for (const ruta of (s.archivos ?? []) as string[]) {
    const { data } = await sb.storage.from(BUCKET).createSignedUrl(ruta, 60 * 60 * 24 * 7);
    const nombre = ruta.split("/").pop() ?? ruta;
    enlaces.push(data?.signedUrl
      ? `<li><a href="${esc(data.signedUrl)}">${esc(nombre)}</a></li>`
      : `<li>${esc(nombre)} (no se pudo generar el enlace)</li>`);
  }

  const urlMarcar = await enlaceMarcar(sb, s.id);

  const { data: key, error: kErr } = await sb.rpc("reclamaciones_resend_key");
  if (kErr || !key) { await liberar(); return json(500, { error: "key" }); }

  const fila = (k: string, v: unknown) => v ? `<tr><td style="padding:4px 12px 4px 0;color:#55625D">${k}</td><td style="padding:4px 0"><strong>${esc(v)}</strong></td></tr>` : "";
  const html = `
  <div style="font-family:Arial,sans-serif;color:#14201C;max-width:560px">
    <h2 style="margin:0 0 12px">Nueva solicitud de análisis</h2>
    <table style="border-collapse:collapse;font-size:15px">
      ${fila("Correo", s.email)}
      ${fila("Nombre", s.nombre)}
      ${fila("Tipo", TIPOS[s.tipo_cliente] ?? s.tipo_cliente)}
      ${fila("Compañía", s.operadora)}
      ${fila("¿Le avisaron?", AVISOS[s.aviso_previo] ?? s.aviso_previo)}
      ${fila("Fecha del aviso", s.fecha_aviso)}
      ${fila("Recordatorios", s.acepta_recordatorios ? "Sí, quiere que le avisemos" : "No")}
      ${fila("Documentos", `${(s.archivos ?? []).length}`)}
      ${fila("Recibida", new Date(s.created_at).toLocaleString("es-ES", { timeZone: "Europe/Madrid" }))}
    </table>
    ${s.comentario ? `<p style="margin:16px 0 4px;color:#55625D">Qué ha pasado:</p><blockquote style="margin:0;padding:8px 12px;background:#F6F7F4;border-radius:8px">${esc(s.comentario)}</blockquote>` : ""}
    <p style="margin:16px 0 4px;color:#55625D">Facturas (enlaces válidos 7 días):</p>
    <ul style="margin:0;padding-left:20px">${enlaces.join("")}</ul>
    ${bloqueMarcar(urlMarcar)}
    <p style="margin:20px 0 0;font-size:13px;color:#55625D">Recuerda: prometimos respuesta en menos de 24 horas. Para contestar al cliente, responde a este correo.</p>
  </div>`;

  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: REMITENTE,
      to: [DESTINO],
      reply_to: s.email,
      subject: `Nueva solicitud: ${s.nombre ?? s.email} · ${s.operadora ?? "telefonía"} · ${TIPOS[s.tipo_cliente] ?? ""}`,
      html,
    }),
  });
  const res = await r.json().catch(() => ({}));

  // Push al móvil: sale aunque el correo haya fallado, para no perder la solicitud
  const recibida = new Date(s.created_at);
  const limite = new Date(recibida.getTime() + 24 * 60 * 60 * 1000);
  await avisarTelegram([
    "🔔 Nueva solicitud en la web",
    `${s.nombre ?? "Sin nombre"} · ${s.operadora ?? "telefonía"} · ${TIPOS[s.tipo_cliente] ?? s.tipo_cliente ?? ""}`,
    `Documentos: ${(s.archivos ?? []).length}`,
    `Recibida: ${horaMadrid(recibida)}`,
    `⏰ Contestar antes de: ${horaMadrid(limite)}`,
    r.ok ? "El detalle y las facturas están en contacto@." : "⚠️ El correo a contacto@ ha fallado: mira la tabla de solicitudes en Supabase.",
    ...(urlMarcar ? ["", `Si hay caso, márcalo para que no se borre: ${urlMarcar}`] : []),
  ].join("\n"));

  if (!r.ok) { await liberar(); return json(502, { error: "resend", detail: res }); }

  // Confirmación al cliente (si falla, no anula el aviso interno)
  const saludo = s.nombre ? `Hola, ${esc(s.nombre)}:` : "Hola:";
  const n = (s.archivos ?? []).length;
  const htmlCliente = `
  <div style="font-family:Arial,sans-serif;color:#14201C;max-width:560px;line-height:1.5">
    <p>${saludo}</p>
    <p>Hemos recibido tu consulta y ${n === 1 ? "el documento que nos has enviado" : `los ${n} documentos que nos has enviado`}${s.operadora ? ` sobre <strong>${esc(s.operadora)}</strong>` : ""}.</p>
    <p>Los revisamos y <strong>te respondemos en menos de 24 horas</strong> con el resultado: qué ha cambiado en tu factura, cuánto pagas de más y si merece la pena reclamar. También miraremos si tienes descuentos o permanencias a punto de caducar.</p>
    ${s.acepta_recordatorios ? `<p>Como nos lo has pedido, te avisaremos con tiempo antes de que caduquen tus descuentos o permanencias. Si en algún momento no quieres recibir estos avisos, respóndenos a este correo.</p>` : ""}
    <p>Si quieres añadir algo o enviarnos otro documento, simplemente responde a este correo.</p>
    <p>Un saludo,<br><strong>Reclamaciones IA</strong></p>
    <p style="font-size:12px;color:#55625D;margin-top:24px">Información orientativa, no asesoramiento jurídico. Usamos tus documentos solo para analizar tu caso y puedes pedir que los borremos cuando quieras.</p>
  </div>`;
  const rc = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: REMITENTE,
      to: [s.email],
      reply_to: RESPONDER_A,
      subject: "Hemos recibido tu consulta · Reclamaciones IA",
      html: htmlCliente,
    }),
  });
  const resC = await rc.json().catch(() => ({}));
  return json(200, { sent: true, resend_id: res.id, cliente: rc.ok ? resC.id : { error: resC } });
});
