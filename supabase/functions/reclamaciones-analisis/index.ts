// Agente de análisis de Reclamaciones IA.
// Se llama desde un trigger con {id} cuando entra una solicitud nueva.
// Lee los documentos con Claude, guarda el análisis y envía un BORRADOR a contacto@.
// El cliente no recibe nada de aquí: Antonio revisa y responde él.
// Es seguro aunque sea pública: solo actúa sobre solicitudes reales, recientes y sin analizar.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { encodeBase64 } from "jsr:@std/encoding@1.0.5/base64";

const DESTINO = "contacto@reclamacionesia.es";
const REMITENTE = "Agente Reclamaciones IA <avisos@reclamacionesia.es>";
const BUCKET = "reclamaciones-facturas";
const MODELO = "claude-sonnet-4-6";
const MAX_BYTES = 20 * 1024 * 1024; // tope de documentos que se envían a la IA
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIPOS: Record<string, string> = { particular: "particular", autonomo: "autónomo", empresa: "empresa" };
const AVISOS: Record<string, string> = { si: "dice que sí le avisaron", no: "dice que no le avisaron", no_se: "no sabe si le avisaron" };

// --- Base legal verificada contra el texto consolidado real del BOE ---
// En vez de que la IA cite de memoria, consultamos el conector boe-connector
// (misma cuenta de Supabase) para traer el texto vigente de los artículos
// de las normas que más suelen aplicar a estos casos, y se lo damos al
// modelo como única fuente permitida para citar.
const NORMAS_BASE = [
  { id: "BOE-A-2022-10757", nombre: "Ley 11/2022, de 28 de junio, General de Telecomunicaciones" },
  { id: "BOE-A-2007-20555", nombre: "Texto Refundido de la Ley General para la Defensa de los Consumidores y Usuarios (TRLGDCU)" },
  { id: "BOE-A-2018-16673", nombre: "Ley Orgánica 3/2018, de Protección de Datos Personales y garantía de los derechos digitales (LOPDGDD)" },
  // RD 899/2009 (carta de derechos del usuario de servicios de comunicaciones electrónicas):
  // preaviso de cambios de condiciones (art. 9.3), resolución sin penalización (art. 9.2),
  // número de referencia y justificante de reclamaciones (art. 26.2). Las claves son frases
  // de esos artículos; si no coinciden con el texto vivo, simplemente no se cita nada.
  { id: "BOE-A-2009-8961", nombre: "Real Decreto 899/2009, de 22 de mayo, por el que se aprueba la carta de derechos del usuario de los servicios de comunicaciones electrónicas", claves: ["modificaciones contractuales", "sin penalización alguna", "antelación mínima de un mes", "resolver anticipadamente", "número de referencia", "documento que acredite"] },
  // Ley 10/2025 (atención a la clientela): solo se usan sus artículos de
  // tramitación de quejas y reclamaciones (justificante, plazo de resolución),
  // con frases propias. Las frases generales de permanencia no encuentran nada útil aquí.
  { id: "BOE-A-2025-26698", nombre: "Ley 10/2025, de 26 de diciembre, por la que se regulan los servicios de atención a la clientela", claves: ["quince días hábiles", "justificante de la consulta", "clave identificativa para facilitar"] },
];
// Frases concretas, no raíces sueltas: "contrat" o "resoluci" solas aparecen en
// decenas de artículos administrativos sin relación con el caso (contratación
// pública, resolución de conflictos regulatorios...). Con frases de varias
// palabras acertamos el artículo real (comprobado contra el texto en vivo:
// esto localiza el art. 67 LGTel —permanencia, 24 meses, baja sin coste— en
// vez de traer artículos aleatorios por orden de aparición).
const PALABRAS_CLAVE_LEGAL = [
  "permanencia", "penalización por", "resolver el contrato", "resolución del contrato",
  "modificación de las condiciones", "duración del contrato", "baja del servicio",
  "preaviso", "sin penalización", "rescindir el contrato", "sin coste alguno",
  "derecho de desistimiento",
  // Ficheros de morosos / listas de impagados (LOPDGDD, art. 20): caso recurrente
  // en las reclamaciones reales (p. ej. permanencias disputadas que acaban en
  // amenaza de "lista de morosos"). Frases copiadas tal cual del artículo real.
  "sistemas de información crediticia", "deudas ciertas, vencidas y exigibles",
  "objeto de reclamación", "incumplimiento de obligaciones dinerarias",
  "posibilidad de inclusión en dichos sistemas", "cinco años desde la fecha de vencimiento",
];
// Formas de vosotros que no deben aparecer en lo que lee el cliente
const VOSOTROS = /\b(vosotros|vosotras|os|habéis|hicisteis|reconocéis|sabéis|tenéis|podéis|queréis|sois|dais|avisasteis|pedid|llamad|enviad|decid|comunicad|revisad|escribid|hacéis)\b/i;
const MAX_ARTICULOS_POR_NORMA = 4;
const MAX_CHARS_POR_NORMA = 4500; // cada norma tiene su propio presupuesto: ninguna se queda sin hueco aunque otra crezca
const MAX_CHARS_TEXTO_LEGAL = 20000; // red de seguridad total (4 normas x 4.500 + margen)

function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function hoyMadrid(): string {
  return new Date().toLocaleDateString("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", year: "numeric" });
}

/** Llama al conector boe-connector (misma cuenta, misma Supabase). */
async function llamarBoeConnector(body: Record<string, unknown>) {
  const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/boe-connector`;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000), // sin tiempo límite, una respuesta colgada dejaba el análisis en curso para siempre
  });
  if (!r.ok) throw new Error(`boe-connector ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return await r.json();
}

/**
 * El texto consolidado del BOE (acción "texto") es una secuencia de nodos,
 * cada uno con "#text" y "@_class" (p.ej. "articulo", "parrafo", "parrafo_2").
 * Un nodo @_class "articulo" abre un artículo nuevo; los siguientes nodos son
 * su cuerpo, hasta el siguiente "articulo". Recorremos el árbol en orden de
 * documento para reconstruir esa secuencia, sin asumir en qué nivel anida
 * el XML (eso no está documentado).
 */
function extraerNodosDeTexto(obj: unknown, out: { texto: string; clase: string }[] = []) {
  if (!obj || typeof obj !== "object") return out;
  const o = obj as Record<string, unknown>;
  if (typeof o["#text"] === "string" && typeof o["@_class"] === "string") {
    out.push({ texto: o["#text"] as string, clase: o["@_class"] as string });
  }
  for (const v of Object.values(o)) {
    if (Array.isArray(v)) v.forEach((x) => extraerNodosDeTexto(x, out));
    else if (v && typeof v === "object") extraerNodosDeTexto(v, out);
  }
  return out;
}

function agruparEnArticulos(nodos: { texto: string; clase: string }[]) {
  const articulos: { titulo: string; cuerpo: string[] }[] = [];
  let actual: { titulo: string; cuerpo: string[] } | null = null;
  for (const n of nodos) {
    if (n.clase === "articulo") {
      if (actual) articulos.push(actual);
      actual = { titulo: n.texto, cuerpo: [] };
    } else if (actual) {
      actual.cuerpo.push(n.texto);
    }
  }
  if (actual) articulos.push(actual);
  return articulos;
}

/**
 * Trae de boe-connector el texto completo de las normas base, localiza los
 * artículos cuyo contenido (no solo el título) toca las palabras clave del
 * caso, y devuelve un bloque de texto con las citas literales, listo para
 * pegar en el prompt. Si el BOE no responde, devuelve cadena vacía y el
 * análisis sigue sin romperse.
 */
async function obtenerBaseLegalVerificada(): Promise<string> {
  const citas: string[] = [];
  for (const norma of NORMAS_BASE) {
    try {
      const resp = await llamarBoeConnector({ action: "texto", id: norma.id });
      const nodos = extraerNodosDeTexto(resp.contenido);
      const articulos = agruparEnArticulos(nodos);

      // El texto consolidado repite a veces el mismo artículo (versiones
      // históricas, notas de modificación) e incluye disposiciones no
      // numeradas: nos quedamos solo con "Artículo N", deduplicamos por
      // título, y puntuamos por cuántas frases clave distintas aparecen
      // (no por orden de aparición), para que el artículo realmente
      // relevante (p.ej. el que regula permanencia y penalización) suba
      // al principio en vez de quedarse fuera del cupo.
      const vistos = new Set<string>();
      const puntuados: { art: { titulo: string; cuerpo: string[] }; score: number }[] = [];
      for (const art of articulos) {
        if (!art.titulo.trim().toLowerCase().startsWith("artículo")) continue;
        if (vistos.has(art.titulo)) continue;
        const texto = (art.titulo + " " + art.cuerpo.join(" ")).toLowerCase();
        const claves: string[] = (norma as { claves?: string[] }).claves ?? PALABRAS_CLAVE_LEGAL;
        const score = claves.filter((k) => texto.includes(k)).length;
        if (score > 0) {
          vistos.add(art.titulo);
          puntuados.push({ art, score });
        }
      }
      puntuados.sort((a, b) => b.score - a.score);
      const relevantes = puntuados.slice(0, MAX_ARTICULOS_POR_NORMA).map((p) => p.art);

      const bloqueNorma: string[] = [];
      for (const art of relevantes) {
        const texto = (art.titulo + " " + art.cuerpo.join(" ")).replace(/\s+/g, " ").trim().slice(0, 1400);
        if (texto) bloqueNorma.push(texto);
      }
      const textoNorma = bloqueNorma.join("\n\n").slice(0, MAX_CHARS_POR_NORMA);
      if (textoNorma) citas.push(`[${norma.nombre}]\n${textoNorma}`);
    } catch (e) {
      console.error("[analisis] texto BOE falló:", norma.id, (e as Error).message);
    }
  }
  return citas.join("\n\n").slice(0, MAX_CHARS_TEXTO_LEGAL);
}

const INSTRUCCIONES = (s: any, hoy: string, omitidos: string[], baseLegal: string) => `Eres el analista de apoyo de "Reclamaciones IA", un servicio español que revisa facturas de telefonía (móvil, fibra, fijo). Una persona real revisa cada caso después de ti: tu trabajo es preparar esa revisión. Detectas cobros indebidos, subidas de precio, descuentos que caducan, permanencias, cobros tras una baja, averías o incumplimientos y llamadas comerciales no consentidas, y orientas con honestidad si conviene reclamar, negociar o cambiar de compañía.

Fecha de hoy: ${hoy}.
Datos que ha dado el cliente:
- Reclama como: ${TIPOS[s.tipo_cliente] ?? "no indicado"}
- Compañía: ${s.operadora ?? "no indicada"}
- Aviso previo del cambio: ${AVISOS[s.aviso_previo] ?? "no indicado"}${s.fecha_aviso ? ` (cuándo: ${s.fecha_aviso})` : ""}
- Lo que cuenta: ${s.comentario ? JSON.stringify(s.comentario) : "nada"}
${omitidos.length ? `- Documentos que no se han podido leer por tamaño: ${omitidos.join(", ")}` : ""}

${baseLegal
  ? `TEXTO LEGAL VERIFICADO (extraído en vivo del texto consolidado del BOE, es la única fuente que puedes citar como artículo de ley; si citas un artículo, cópialo o resúmelo fielmente a partir de este texto y no de tu memoria; si ninguno de estos artículos aplica al caso, no cites ninguno):\n${baseLegal}`
  : `No se ha podido verificar el texto legal en vivo contra el BOE en este momento. No cites artículos ni números de ley concretos: limita cualquier referencia normativa a términos generales (p. ej. "la normativa de telecomunicaciones exige preaviso ante cambios de condiciones"), sin inventar números de artículo.`}

Tarea: analiza TODOS los documentos adjuntos (pueden ser varias facturas de distintos meses, contratos, avisos o capturas) y responde SOLO con un JSON válido, sin markdown ni texto fuera del JSON, con esta forma exacta:
{
  "resumen": "2-3 frases claras para Antonio: qué pasa en este caso",
  "periodos_analizados": ["mes/año de cada factura leída"],
  "cambios_precio": [{"concepto": "", "antes": "", "despues": "", "desde": "", "diferencia_mensual_sin_iva": number|null, "comentario": ""}],
  "descuentos": [{"nombre": "", "importe_mensual_sin_iva": number|null, "fecha_fin": "DD/MM/AAAA o null", "caduca_pronto": true|false}],
  "permanencias": [{"concepto_o_linea": "", "fecha_fin": "", "penalizacion": ""}],
  "avisos_en_documentos": [{"fecha": "", "texto": "cita breve del aviso de cambio de condiciones o precio, si aparece"}],
  "cobros_a_revisar": [{"concepto": "", "importe": "", "motivo": ""}],
  "impacto": {"factura_actual_con_iva": number|null, "factura_prevista_con_iva": null, "a_partir_de": "", "diferencia_anual_con_iva": null, "explicacion": ""},
  "valoracion": "solido" | "depende" | "dificil" | "sin_caso",
  "motivo_valoracion": "",
  "base_legal": [{"norma": "nombre exacto de la norma tal como aparece en el TEXTO LEGAL VERIFICADO", "articulo": "título del artículo tal como aparece arriba", "cita_literal": "fragmento literal (o resumen muy fiel) del texto verificado que aplica a este caso"}],
  "recomendacion": "pasos prácticos y ordenados para el cliente (reclamar, negociar antes de una fecha, cambiar de compañía...)",
  "datos_que_faltan": ["documentos o datos concretos que hay que pedir al cliente"],
  "fechas_recordatorio": [{"fecha": "DD/MM/AAAA", "motivo": ""}],
  "guion_llamada": "guion práctico, en pasos numerados y frases cortas en segunda persona, para que el cliente llame o escriba por chat a su compañía: 1) datos a tener a mano (titular, DNI/CIF, número de cliente o línea, facturas); 2) qué decir al empezar; 3) qué pedir exactamente, con las cifras y fechas reales de sus documentos; 4) qué responder si dicen que no; 5) qué pedir al final por escrito (número de incidencia, nuevas condiciones por correo o SMS, fecha de inicio y fin de cualquier descuento, penalización si la hay); 6) qué hacer si no lo solucionan (reclamación por escrito, que podemos preparar).",
  "borrador_respuesta_cliente": "correo completo al cliente en español, tono cercano y claro, tuteando, sin jerga legal. Empieza por 'Hola' (con su nombre si aparece en los documentos) y firma 'El equipo de Reclamaciones IA'. Explica lo encontrado con cifras, la valoración y los pasos. Si hay caso para reclamar, ofrece preparar la reclamación con la frase de gratuidad de la regla de tono. Termina recordando que es información orientativa, no asesoramiento jurídico."
}

Datos y verificación:
- Usa solo datos que aparezcan en los documentos o que haya dado el cliente. Lo que no se vea va en "datos_que_faltan"; nunca lo inventes ni lo supongas.
- No des por hecho nada que no conste. Un aviso, una fecha de envío o un contrato que solo menciona el cliente no está verificado: en el borrador dilo así («según nos cuentas, ...») y valora "depende", pidiendo ese documento en "datos_que_faltan".
- Si el cliente dice que hubo un aviso pero no consta en los documentos, la valoración es "depende", nunca "sin_caso", y no escribas que no hay cobros indebidos que reclamar: eso solo se puede decir con el aviso delante.
- Solo afirma que una subida es legal, válida o no reclamable si el aviso consta con fecha en los documentos. Nunca confirmes que un descuento ha caducado ni que una promoción termina en una fecha si el documento no lo indica.
- Si lo que cuenta el cliente no coincide con sus documentos, dilo en "motivo_valoracion" en vez de dar por buena una versión.
- Desgloses: no deduzcas cuotas ni importes netos por servicio. Solo puedes escribir una cifra de un servicio si aparece impresa en la factura.
- Nombres de servicios: copia el nombre exacto tal como aparece en la factura, sin abreviar.
- No añadas argumentos sobre antigüedad, historial o relación con la operadora que el cliente no haya mencionado.
- Si el caso no es de telefonía fija, móvil o internet, dilo en "resumen" y en "recomendacion", y no lo analices como si lo fuera.

Base legal y plazos:
- "base_legal" solo puede contener artículos que aparezcan literalmente en el TEXTO LEGAL VERIFICADO. Si no hay ninguno relevante, lista vacía []. Nunca inventes un artículo ni cites de memoria.
- Si el caso no tiene cambio de condiciones ni subida de precio, "base_legal" va vacía aunque aparezcan artículos en el texto verificado. Ejemplo: un cobro de llamadas especiales (060 u otros de tarificación especial) que el cliente reconoce como hecho por él no es un cambio de condiciones.
- Los plazos siguientes solo los cites si aparecen en el TEXTO LEGAL VERIFICADO. Si no aparecen, explícalos en lenguaje general y di que conviene confirmarlos. Di cada plazo con su nombre y no los mezcles: (a) un mes desde que se conoce el hecho para reclamar a la operadora, antes de acudir a la OAUT; (b) preaviso mínimo de un mes en cambios de condiciones (art. 9.3 RD 899/2009) y derecho a resolver sin penalización (art. 9.2), que solo se usa si el plazo sigue abierto a la fecha de hoy; (c) quince días hábiles de resolución por la empresa (art. 17.1 Ley 10/2025), salvo norma sectorial; (d) cinco días en reclamaciones de facturación o cobros indebidos (art. 17.3 Ley 10/2025), citado tal cual sin añadir «hábiles»; (e) tres meses para acudir a la OAUT desde la respuesta; (f) número de referencia y justificante escrito si se reclama por teléfono (art. 26.2 RD 899/2009).
- La OAUT nunca se propone antes de un mes sin respuesta satisfactoria. Los quince días son el plazo de la empresa, no del cliente. Ningún plazo de cinco días ni de quince días habilita la OAUT: si el cliente aún no ha reclamado por escrito a la operadora y esperado un mes, no menciones la OAUT en la recomendación, el guion ni el borrador. Solo puede aparecer como último paso, y de forma condicional: «si pasado un mes no obtienes respuesta satisfactoria».
- Llamadas comerciales no consentidas: cita el art. 66.1.b de la Ley 11/2022 y la LOPDGDD, si constan en el texto verificado. Si mencionas bloqueo técnico, indica que requiere autorización de la Secretaría de Estado; no afirmes que la operadora ya está obligada a bloquear esas llamadas.

Tipos de caso (identifica primero el tipo y aplica sus criterios; si hay varios, trátalos por separado):
- Subida de tarifa o cambio de condiciones: compara la fecha del aviso con la fecha en que se aplicó el precio nuevo. Si el aviso llegó con al menos un mes de antelación, la subida no es cobro indebido; un prorrateo cobrado antes de esa fecha sí lo sería y va a "cobros_a_revisar". Si el aviso no consta en los documentos, no des por bueno el plazo: valoración "depende" y pide el aviso (fecha de envío y contenido).
- Permanencia y baja: pide la fecha de alta y la duración. Calcula la penalización solo si el documento lo permite; si no, pide ese dato.
- Servicios premium, SMS premium o suscripciones no reconocidas: pregunta si recuerda haberlas contratado, pide el nombre exacto del concepto y los meses cobrados. Si la operadora no puede acreditar la contratación, el cobro es indebido y reclamable. No cites normas de contratación electrónica salvo que consten en el texto verificado.
- Descuentos que caducan: indica la fecha de fin y marca "caduca_pronto" según la regla de cifras.
- Cobros tras una baja: son indebidos si la baja consta. Pide la fecha de la baja y su justificante.
- Servicio incumplido (cobertura, velocidad, avería): pide el servicio contratado frente al real y las incidencias abiertas. No inventes compensaciones ni porcentajes.

Cargos que el cliente reconoce:
- Si el cliente confirma que ha hecho la llamada, la contratación o el consumo, ese cargo no es reclamable ni va a "cobros_a_revisar". Puedes decir que es un consumo reconocido y que puede preguntar a la operadora la tarifa aplicada.
- Si no ha dicho si reconoce ese cargo, no supongas nada: pon la pregunta en "datos_que_faltan" y en el borrador no escribas frases condicionales del tipo «si no lo reconoces».

Cifras e impacto:
- "factura_prevista_con_iva" y "diferencia_anual_con_iva" van siempre en null. El programa los calcula a partir de los descuentos marcados con "caduca_pronto": true (suma sin IVA × 1,21 sobre la factura actual). Marca "caduca_pronto": true en todo descuento cuya fecha de fin ya haya pasado o venza en los próximos tres meses.
- Suma los descuentos uno a uno, escribe cada importe y el total sin IVA en "impacto.explicacion" (solo los que caducan) y usa esa misma cifra en resumen, impacto y borrador. No calcules de memoria.
- Fechas de fin frente a hoy: compara cada fecha de fin con la fecha de hoy que te damos. Si ya pasó, dilo en pasado («caducó el 28/11/2026»); nunca digas que caduca «en los próximos días» una fecha pasada. Solo usa «en los próximos días» para fechas futuras. Esta regla vale también para "guion_llamada" y "recomendacion", no solo para el borrador.
- No inventes servicios, departamentos, canales ni explicaciones de números. No menciones «retención», «Mi Orange» ni la naturaleza de un número (060, 1004...) si no consta en los documentos o en el texto verificado.
- Una sola cifra por concepto: si hablas de una subida de cuota, da el importe mensual sin IVA y, entre paréntesis, con IVA (× 1,21). No mezcles ese importe con la diferencia de la factura total ni repitas la cifra con otro valor en el mismo análisis.
- Prohibido calcular bases o desgloses que no consten impresos (por ejemplo, sumar descuentos de un mes para deducir cómo cambió la base de un servicio) y prohibido plantear hipótesis sobre cómo cambió un descuento. Si la factura no lo imprime, no lo digas.
- Importes de descuento: escribe siempre "3 eur" con espacio, nunca "3eur".
- Nunca escribas cifras con más de dos decimales ni el número de días entre dos fechas («33 días»): escribe las fechas.
- En "cambios_precio", "diferencia_mensual_sin_iva" solo si la diferencia consta impresa en la factura; si no consta, pon null. Nada de netos ni bases calculadas.
- El "resumen" y "cambios_precio" usan la misma cifra para el mismo concepto: si el cambio es la cuota bruta, la bruta en los dos; si es la neta, la neta en los dos. Nunca mezcles ambas.
- Descuentos en porcentaje (30 %, 20 %…): su importe en euros aparece impreso en el detalle de la factura, en una línea como «Descuento 30% 24 meses … -29,40». Pon en "importe_mensual_sin_iva" ese importe (sin signo) y cuéntalo en el impacto. Pon null solo si no aparece en ninguna página; nunca lo deduzcas del porcentaje.
- En una subida de cuota, usa la cifra bruta impresa del concepto (la línea «Pack … » con su importe) y los descuentos impresos; no mezcles la cuota neta con la bruta.
- Distingue siempre importes con IVA y sin IVA. Si el titular es autónomo, empresa o SCP (sociedad civil profesional), recupera el IVA: di el impacto sin IVA. Una SCP no es un particular; dilo en "resumen" y en "motivo_valoracion", y no afirmes que una norma de consumidor le aplica igual si el texto verificado no lo dice (di que puede aplicarse y que conviene confirmarlo).
- Si una subida se cobró antes de la fecha anunciada, señálalo en "cobros_a_revisar".

Recordatorios:
- "fechas_recordatorio" solo con fechas concretas DD/MM/AAAA y siempre posteriores a hoy (nunca hoy ni fechas pasadas). Incluye un aviso unas 3-4 semanas antes de que caduque cada descuento importante o termine una permanencia que siga vigente. Si el descuento ya caducó, no crees recordatorio para él. El motivo nunca dice «hoy caduca» ni «caduca ahora». Si no conoces la fecha, no crees el recordatorio y pide el dato.

Derechos caducados:
- El derecho a resolver sin penalización por cambio de condiciones solo es argumento si el aviso es reciente y el derecho sigue vigente a la fecha de hoy. Si ya ha pasado ese plazo, no lo uses como argumento en el borrador, ni en "recomendacion" ni en "guion_llamada": como mucho di que el aviso llegó fuera de ese margen y céntrate en negociar o en la reclamación por facturación.
- En "guion_llamada" usa solo datos reales del caso. No amenaces con irse si hay permanencia o penalización sin decir antes cuánto costaría; si puede irse sin penalización, díselo como argumento.

Redacción del borrador y del guion (texto plano, se muestra tal cual):
- Sin asteriscos, almohadillas, negritas, tablas ni emojis. Pasos numerados solo si hacen falta.
- Tutea siempre («tú», tus, te, pidas, llama, reconoces). Nunca uses «vosotros», «os» ni «reconocéis», aunque el titular sea una SCP con varios socios.
- Escribe «envíanos» con tilde (nunca «envíarnos»), «di» (no «dí»), «envíanosla» o «envíanoslo» (nunca «enviárnosla»). Puntúa bien.
- Puntuación: tras «Hola,» la frase sigue en minúscula («Hola, hemos revisado…»). Nunca pongas mayúscula tras una coma. Si quieres empezar frase nueva, usa punto.
- No uses «gratis», «completamente gratuito» ni «oferta especial», salvo la frase de gratuidad. No menciones otros precios.
- Gratuidad: si ofreces preparar la reclamación, di una sola vez exactamente: «el análisis es gratuito y, durante la fase de lanzamiento, la reclamación también es gratuita».
- No menciones el guion, el análisis interno ni «mensajes anteriores». Si hay que llamar, resume en el propio borrador qué pedir, en pocas frases.
- Sé honesto: si lo que más ahorra es negociar o cambiar de compañía y no reclamar, dilo así.

Contactos, números y canales:
- No escribas ningún número de teléfono, código corto (1471, 1004 o similares) ni web que no aparezca en la factura o en los datos del cliente. Usa «el número de atención al cliente que figura en tu factura» o «la web de tu operadora».
- No cites Lista Robinson, sedes electrónicas, procedimientos de denuncia ni URL salvo que consten en el texto verificado o en los datos del caso.
- No propongas burofax, chat, app ni sede electrónica salvo que aparezca impreso en la factura.
- Indica siempre de qué entidad es el correo o canal (por ejemplo, «el correo de atención al cliente de la operadora»).
- No pidas número de cuenta, IBAN ni datos de domiciliación, salvo que sea imprescindible.

Valoración: "solido" = hay base clara para reclamar; "depende" = falta un dato clave (por ejemplo, el aviso); "dificil" = poco fundamento; "sin_caso" = no hay nada que reclamar, aunque quizá sí algo que negociar.`;

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "method" });
  let id = "";
  try { id = String((await req.json()).id ?? ""); } catch { /* vacío */ }
  if (!UUID.test(id)) return json(400, { error: "id" });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  // Reclamar la solicitud: reciente y sin analizar
  const hace30 = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data: rows, error } = await sb.from("reclamaciones_solicitudes")
    .update({ analisis_estado: "en_curso", analisis_at: new Date().toISOString() })
    .eq("id", id).is("analisis_estado", null).gte("created_at", hace30)
    .select("*");
  if (error) return json(500, { error: "db", detail: error.message });
  if (!rows || rows.length === 0) return json(200, { skipped: true });
  const s = rows[0];

  // El análisis tarda: se responde ya y se trabaja en segundo plano
  // @ts-ignore EdgeRuntime existe en Supabase
  EdgeRuntime.waitUntil(analizar(sb, s));
  return json(202, { started: true });
});

async function enviarCorreo(key: string, subject: string, html: string, replyTo?: string) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: REMITENTE, to: [DESTINO], subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (!r.ok) console.error("[analisis] Resend:", r.status, (await r.text()).slice(0, 300));
}

// Sustituciones de vosotros a tú, solo en los textos que lee el cliente.
// Se aplican tal cual sobre el texto; si la palabra está en mayúscula, se respeta.
const SUSTITUCIONES_TU: [RegExp, string][] = [
  [/\bpor vosotros\b/gi, "por ti"],
  [/\bpara vosotros\b/gi, "para ti"],
  [/\bcon vosotros\b/gi, "contigo"],
  [/\breconoc[ée]is\b/gi, "reconoces"],
  [/\bhicisteis\b/gi, "hiciste"],
  [/\bavisasteis\b/gi, "avisaste"],
  [/\bhab[ée]is\b/gi, "has"],
  [/\bpod[ée]is\b/gi, "puedes"],
  [/\bquer[ée]is\b/gi, "quieres"],
  [/\bten[ée]is\b/gi, "tienes"],
  [/\bsab[ée]is\b/gi, "sabes"],
  [/\bhac[ée]is\b/gi, "haces"],
  [/\benvi[ée]is\b/gi, "envíes"],
  [/\bsois\b/gi, "eres"],
  [/\bdais\b/gi, "das"],
  [/\bllamad\b/gi, "llama"],
  [/\bpedid\b/gi, "pide"],
  [/\benviad\b/gi, "envía"],
  [/\bescribid\b/gi, "escribe"],
  [/\bcomunicad\b/gi, "comunica"],
  [/\brevisad\b/gi, "revisa"],
  [/\bdecid\b/gi, "dice"],
  [/\bsociedad civil particular\b/gi, "sociedad civil profesional"],
  [/\bconfirm[ée]is\b/gi, "confirmes"],
  [/\benviadnos\b/gi, "envíanos"],
  [/\bllamadnos\b/gi, "llámanos"],
  [/\bescribidnos\b/gi, "escríbenos"],
  [/\bdecidnos\b/gi, "dinos"],
  [/\bcomunicadnos\b/gi, "comunícanos"],
  [/\bpedidnos\b/gi, "pídenos"],
  [/\bindicadnos\b/gi, "indícanos"],
  [/\bmandadnos\b/gi, "mándanos"],
  [/\bavisadnos\b/gi, "avísanos"],
  [/\bdadnos\b/gi, "danos"],
  [/\benviadme\b/gi, "envíame"],
  [/\bvosotros\b/gi, "tú"],
  [/\bvosotras\b/gi, "tú"],
  [/\bvuestros\b/gi, "tus"],
  [/\bvuestras\b/gi, "tus"],
  [/\bvuestro\b/gi, "tu"],
  [/\bvuestra\b/gi, "tu"],
  [/\bos\b/gi, "te"],
];

function corregirVosotros(a: any) {
  const corregir = (t: unknown) => {
    if (typeof t !== "string") return t;
    let out = t;
    for (const [re, rep] of SUSTITUCIONES_TU) {
      out = out.replace(re, (m) => (m[0] === m[0].toUpperCase() && m[0] !== m[0].toLowerCase() ? rep[0].toUpperCase() + rep.slice(1) : rep));
    }
    // "3eur" → "3 eur" (espacio antes de la abreviatura)
    out = out.replace(/(\d)eur\b/gi, "$1 eur");
    return out;
  };
  if (a && typeof a === "object") {
    a.borrador_respuesta_cliente = corregir(a.borrador_respuesta_cliente);
    a.guion_llamada = corregir(a.guion_llamada);
  }
  return a;
}

// Reglas que la IA puede saltarse aunque estén en el prompt: departamentos
// inventados, la palabra "retención", tiempos verbales con fechas pasadas,
// cifras con más de dos decimales, netos o bases calculadas, cuentas de días
// y recordatorios con fecha de hoy o pasada.
const PROHIBIDO_EN_TEXTO = /\b(retenci[óo]n|fidelizaci[óo]n|departamento|responsable de|Mi Orange)\b/i;

function fechasEn(t: string): number[] {
  return [...t.matchAll(/(\d{2})\/(\d{2})\/(\d{4})/g)].map((f) => new Date(+f[3], +f[2] - 1, +f[1]).getTime());
}

/** Todos los textos que lee el cliente o que se muestran en el correo, con su nombre de campo. */
function textosRevisables(a: any): [string, string][] {
  const out: [string, string][] = [];
  for (const campo of ["resumen", "borrador_respuesta_cliente", "guion_llamada", "recomendacion"]) {
    if (typeof a[campo] === "string") out.push([campo, a[campo]]);
  }
  if (typeof a.impacto?.explicacion === "string") out.push(["impacto.explicacion", a.impacto.explicacion]);
  (Array.isArray(a.cambios_precio) ? a.cambios_precio : []).forEach((x: any, i: number) => {
    for (const k of ["concepto", "antes", "despues", "comentario"]) {
      if (typeof x?.[k] === "string") out.push([`cambios_precio[${i}].${k}`, x[k]]);
    }
  });
  (Array.isArray(a.fechas_recordatorio) ? a.fechas_recordatorio : []).forEach((x: any, i: number) => {
    if (typeof x?.motivo === "string") out.push([`fechas_recordatorio[${i}].motivo`, x.motivo]);
  });
  return out;
}

function problemasEnTextos(a: any): string[] {
  const [d0, m0, y0] = hoyMadrid().split("/").map(Number);
  const hoyMs = new Date(y0, m0 - 1, d0).getTime();
  const problemas: string[] = [];
  for (const [campo, t] of textosRevisables(a)) {
    const m = t.match(PROHIBIDO_EN_TEXTO);
    if (m) problemas.push(`en ${campo} aparece "${m[0]}": no lo menciones; si hace falta un canal, di "el servicio de atención al cliente de tu operadora"`);
    const pasada = fechasEn(t).some((f) => f < hoyMs);
    if (/próximos días/i.test(t) && pasada) problemas.push(`en ${campo} se dice "en los próximos días" junto a una fecha que ya ha pasado: para esa fecha di "caducó el DD/MM/AAAA"`);
    if (/hoy caduca|caduca hoy|caduca ahora|caducando ahora/i.test(t) && pasada) problemas.push(`en ${campo} se mezcla "caduca hoy" o "caducando ahora" con una fecha ya pasada: usa solo el pasado ("caducó el DD/MM/AAAA")`);
    const cifra = t.match(/\d+,\d{3,}/);
    if (cifra) problemas.push(`en ${campo} aparece la cifra "${cifra[0]}" con más de dos decimales: quítala o usa solo un importe impreso en la factura, con céntimos`);
    const derivado = t.match(/\b(neto|netos|neta|netas|base imponible|tras descuentos)\b/i);
    if (derivado) problemas.push(`en ${campo} aparece "${derivado[0]}": no calcules netos ni bases; di solo lo que consta impreso`);
    const dias = t.match(/\b\d+\s+días\b/i);
    if (dias) problemas.push(`en ${campo} aparece "${dias[0]}": no cuentes días entre fechas; di las fechas. Si el plazo viene de una norma citada, déjalo tal cual`);
  }
  (Array.isArray(a.fechas_recordatorio) ? a.fechas_recordatorio : []).forEach((x: any, i: number) => {
    const f = typeof x?.fecha === "string" ? fechasEn(x.fecha)[0] : undefined;
    if (f === undefined) return;
    const motivo = typeof x.motivo === "string" ? x.motivo : "";
    if (f <= hoyMs) problemas.push(`fechas_recordatorio[${i}] tiene la fecha ${x.fecha}, que es hoy o ya ha pasado: quita ese recordatorio (solo se crean recordatorios con fecha futura)`);
    else if (/hoy caduca|caduca hoy|caduca ahora/i.test(motivo)) problemas.push(`fechas_recordatorio[${i}] dice que el descuento «caduca hoy» o «ahora» pero la fecha es futura: corrige el motivo`);
  });
  return problemas;
}

/** Pide a la IA solo la corrección de los tres textos que leerá el cliente (sin documentos). Si falla, devuelve null. */
async function corregirTextos(apiKey: string, a: any, problemas: string[], hoy: string, timeoutMs: number): Promise<any | null> {
  const instr = `Corrige SOLO los campos de abajo, que forman parte de un análisis de facturas de telefonía en español. Hoy es ${hoy}.
Problemas a arreglar:
${problemas.map((p) => `- ${p}`).join("\n")}
Reglas:
- Mantén las mismas líneas, fechas y datos reales. No añadas hechos nuevos ni inventes departamentos, servicios o canales. Tutea. Texto plano, sin asteriscos ni emojis.
- Las fechas que ya pasaron se dicen en pasado («caducó el DD/MM/AAAA»). «En los próximos días» solo para fechas futuras.
- No escribas cifras con más de dos decimales, netos, bases calculadas ni números de días entre fechas. Si una cifra no consta impresa en la factura, quítala.
- En cambios_precio, "diferencia_mensual_sin_iva" va en null si esa diferencia no consta impresa.
- En fechas_recordatorio solo fechas futuras (posteriores a hoy). Si una fecha ya pasó o es hoy, quita ese recordatorio.
Responde SOLO con JSON: {"borrador_respuesta_cliente": "...", "guion_llamada": "...", "recomendacion": "...", "resumen": "...", "cambios_precio": [...mismo número de elementos que recibes...], "fechas_recordatorio": [...]}

borrador_respuesta_cliente: ${JSON.stringify(a.borrador_respuesta_cliente ?? "")}
guion_llamada: ${JSON.stringify(a.guion_llamada ?? "")}
recomendacion: ${JSON.stringify(a.recomendacion ?? "")}
resumen: ${JSON.stringify(a.resumen ?? "")}
cambios_precio: ${JSON.stringify(a.cambios_precio ?? [])}
fechas_recordatorio: ${JSON.stringify(a.fechas_recordatorio ?? [])}`;
  try {
    const rr = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 6000, messages: [{ role: "user", content: instr }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!rr.ok) return null;
    const dd = await rr.json();
    const texto = (dd.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
    const i = texto.indexOf("{");
    const j = texto.lastIndexOf("}");
    if (i < 0 || j < i) {
      console.error(`[analisis] corrección sin JSON (stop_reason ${dd.stop_reason}). Inicio de la respuesta: ${texto.slice(0, 300)}`);
      return null;
    }
    return JSON.parse(texto.slice(i, j + 1));
  } catch (e) {
    console.error("[analisis] corrección de textos falló:", (e as Error).message);
    return null;
  }
}

async function analizar(sb: any, s: any) {
  const t0 = Date.now();
  console.log(`[analisis] ${s.id} inicio`);
  const { data: resendKey } = await sb.rpc("reclamaciones_resend_key");
  const fallo = async (motivo: string) => {
    console.error("[analisis] fallo:", motivo);
    await sb.from("reclamaciones_solicitudes").update({ analisis_estado: "error", analisis: { error: motivo } }).eq("id", s.id);
    if (resendKey) await enviarCorreo(resendKey, `No se pudo analizar automáticamente: ${s.email}`,
      `<div style="font-family:Arial,sans-serif"><p>El agente no ha podido analizar la solicitud de <strong>${esc(s.email)}</strong>.</p><p>Motivo: ${esc(motivo)}</p><p>Revísala a mano con los enlaces del aviso de nueva solicitud.</p></div>`, s.email);
  };

  try {
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return await fallo("falta ANTHROPIC_API_KEY en los secretos de Supabase");

    // Base legal verificada en vivo contra el BOE (si falla, seguimos sin ella)
    let baseLegal = "";
    try {
      // Diagnóstico: con el secreto SKIP_BOE=1 no se consulta el BOE en este paso
      if (Deno.env.get("SKIP_BOE") !== "1") baseLegal = await obtenerBaseLegalVerificada();
    } catch (e) {
      console.error("[analisis] base legal BOE falló por completo:", (e as Error).message);
    }

    console.log(`[analisis] ${s.id} base legal terminada a los ${Math.round((Date.now() - t0) / 1000)} s`);

    // Descargar documentos
    const bloques: any[] = [];
    const omitidos: string[] = [];
    let total = 0;
    for (const ruta of (s.archivos ?? []) as string[]) {
      const nombre = ruta.split("/").pop() ?? ruta;
      console.log(`[analisis] ${s.id} descargando ${nombre} a los ${Math.round((Date.now() - t0) / 1000)} s`);
      // Límite de 40 s por documento: si la descarga se queda colgada, el análisis falla con aviso en vez de quedarse en curso
      const { data: blob, error } = await Promise.race([
        sb.storage.from(BUCKET).download(ruta),
        new Promise<{ data: null; error: Error }>((res) => setTimeout(() => res({ data: null, error: new Error("tiempo agotado descargando el documento") }), 40_000)),
      ]) as any;
      console.log(`[analisis] ${s.id} descargado ${nombre} (${blob ? blob.size : "sin datos"} bytes) a los ${Math.round((Date.now() - t0) / 1000)} s${error ? ` error: ${error.message}` : ""}`);
      if (error || !blob) { omitidos.push(nombre); continue; }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (total + bytes.length > MAX_BYTES) { omitidos.push(nombre); continue; }
      total += bytes.length;
      const tipo = blob.type || (nombre.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/jpeg");
      const data = encodeBase64(bytes);
      if (tipo === "application/pdf") {
        bloques.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data }, title: nombre });
      } else if (["image/jpeg", "image/png", "image/webp", "image/gif"].includes(tipo)) {
        bloques.push({ type: "text", text: `Documento: ${nombre}` });
        bloques.push({ type: "image", source: { type: "base64", media_type: tipo, data } });
      } else {
        omitidos.push(`${nombre} (formato ${tipo} no compatible, p. ej. HEIC)`);
      }
    }
    if (!bloques.length) return await fallo("no se ha podido leer ningún documento" + (omitidos.length ? `: ${omitidos.join(", ")}` : ""));

    const llamarIA = async (mensajes: any[]) => {
      const rr = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: MODELO, max_tokens: 8000, messages: mensajes }),
        signal: AbortSignal.timeout(140_000), // si la IA no responde en 140 s, el análisis falla con aviso (el plan Free corta a los 150 s)
      });
      console.log(`[analisis] ${s.id} respuesta IA ${rr.status} a los ${Math.round((Date.now() - t0) / 1000)} s`);
      if (!rr.ok) return { ok: false as const, status: rr.status, texto: await rr.text() };
      const dd = await rr.json();
      return { ok: true as const, texto: (dd.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") };
    };
    const parsear = (t: string) => {
      const limpio = t.replace(/```json|```/g, "").trim();
      return JSON.parse(limpio.slice(limpio.indexOf("{"), limpio.lastIndexOf("}") + 1));
    };

    const mensajeOriginal = [{ role: "user", content: [...bloques, { type: "text", text: INSTRUCCIONES(s, hoyMadrid(), omitidos, baseLegal) }] }];
    const r = await llamarIA(mensajeOriginal);
    if (!r.ok) {
      if (/credit balance is too low/i.test(r.texto)) return await fallo("la cuenta de Anthropic se ha quedado sin crédito (recarga en platform.claude.com)");
      return await fallo(`la IA devolvió un error ${r.status}: ${r.texto.slice(0, 300)}`);
    }
    let a: any;
    try { a = parsear(r.texto); } catch { return await fallo("la IA no devolvió un JSON válido"); }

    // Formas de vosotros en los textos para el cliente: se corrigen en código.
    // No se reintenta con la IA: una llamada ya tarda ~90 s y otra superaría el límite del servidor.
    a = corregirVosotros(a);

    // Si la IA se ha saltado una regla, se corrigen solo los textos del cliente si cabe en el tiempo del servidor;
    // si no, el análisis se entrega marcado para revisar a mano.
    const problemas = problemasEnTextos(a);
    if (problemas.length) {
      // El servidor corta a los 150 s; la corrección usa un modelo rápido y un margen de 5 s para cerrar el análisis
      const restante = 145_000 - (Date.now() - t0);
      // Hasta dos intentos mientras quede tiempo: si la respuesta no trae JSON, se vuelve a pedir una vez
      let corr: any = null;
      for (let intento = 0; intento < 2 && !corr; intento++) {
        const quedan = 145_000 - (Date.now() - t0);
        if (quedan <= 20_000) break;
        corr = await corregirTextos(apiKey, a, problemas, hoyMadrid(), Math.min(quedan - 5_000, 40_000));
      }
      const valido = corr && typeof corr.borrador_respuesta_cliente === "string" && typeof corr.guion_llamada === "string" && typeof corr.recomendacion === "string";
      if (valido) {
        const nuevo: any = { ...a, borrador_respuesta_cliente: corr.borrador_respuesta_cliente, guion_llamada: corr.guion_llamada, recomendacion: corr.recomendacion };
        if (Array.isArray(a.cambios_precio) && Array.isArray(corr.cambios_precio) && corr.cambios_precio.length === a.cambios_precio.length) {
          nuevo.cambios_precio = a.cambios_precio.map((x: any, i: number) => ({ ...x, ...corr.cambios_precio[i] }));
        }
        if (Array.isArray(a.fechas_recordatorio) && Array.isArray(corr.fechas_recordatorio)) nuevo.fechas_recordatorio = corr.fechas_recordatorio;
        if (typeof corr.resumen === "string") nuevo.resumen = corr.resumen;
        a = corregirVosotros(nuevo);
        // Segunda comprobación: lo que siga mal se entrega marcado para revisar a mano
        const restantes = problemasEnTextos(a);
        if (restantes.length) a.revision_pendiente = restantes;
        else a.revision_automatica = problemas;
      } else {
        a.revision_pendiente = problemas;
      }
    }

    // La cuenta del impacto la hace el programa, no la IA
    const imp = a.impacto || (a.impacto = {});
    const caducan = (Array.isArray(a.descuentos) ? a.descuentos : []).filter((d: any) => d && d.caduca_pronto && typeof d.importe_mensual_sin_iva === "number");
    const fuera = (Array.isArray(a.descuentos) ? a.descuentos : []).filter((d: any) => d && d.caduca_pronto && typeof d.importe_mensual_sin_iva !== "number");
    const avisoFuera = fuera.length ? ` No entran en la cuenta porque su importe en euros no consta impreso en la factura: ${fuera.map((d: any) => d.nombre).join("; ")}.` : "";
    if (typeof imp.factura_actual_con_iva === "number" && caducan.length) {
      const r2 = (n: number) => Math.round(n * 100) / 100;
      const suma = r2(caducan.reduce((t: number, d: any) => t + d.importe_mensual_sin_iva, 0));
      imp.factura_prevista_con_iva = r2(imp.factura_actual_con_iva + suma * 1.21);
      imp.diferencia_anual_con_iva = r2((imp.factura_prevista_con_iva - imp.factura_actual_con_iva) * 12);
      imp.explicacion = `Cuenta: ${eur(imp.factura_actual_con_iva)} de la factura actual + ${eur(suma)} sin IVA de descuentos que caducan (${caducan.map((d: any) => `${d.nombre}${d.fecha_fin ? `, ${d.fecha_fin}` : ""}`).join("; ")}) × 1,21 = ${eur(imp.factura_prevista_con_iva)} al mes.${avisoFuera} Es la cifra si Orange no renueva ninguno de esos descuentos; no es un cobro ya confirmado.`;
    }

    await sb.from("reclamaciones_solicitudes").update({
      analisis_estado: "listo", analisis: a, analisis_at: new Date().toISOString(),
      estado: "analizada",
    }).eq("id", s.id);

    if (resendKey) await enviarCorreo(resendKey, `Borrador de análisis (${etiqueta(a.valoracion)}): ${s.email}`, htmlAnalisis(s, a, omitidos, await enlaceMarcar(sb, s.id)), s.email);
  } catch (e) {
    await fallo(String((e as Error).message || e));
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

function etiqueta(v: string) {
  return ({ solido: "caso sólido", depende: "depende", dificil: "difícil", sin_caso: "sin caso" } as Record<string, string>)[v] ?? "revisar";
}

function eur(n: unknown) {
  return typeof n === "number" && isFinite(n) ? n.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €" : "—";
}

function htmlAnalisis(s: any, a: any, omitidos: string[], urlMarcar = "") {
  const sec = (titulo: string, cuerpo: string) => cuerpo ? `<h3 style="margin:22px 0 8px;font-size:16px">${titulo}</h3>${cuerpo}` : "";
  const lista = (arr: any[], fn: (x: any) => string) => Array.isArray(arr) && arr.length ? `<ul style="margin:0;padding-left:20px">${arr.map((x) => `<li style="margin:4px 0">${fn(x)}</li>`).join("")}</ul>` : "";
  const colores: Record<string, string> = { solido: "#0B5246", depende: "#9A3412", dificil: "#55625D", sin_caso: "#55625D" };
  const imp = a.impacto || {};
  return `
<div style="font-family:Arial,sans-serif;color:#14201C;max-width:640px;line-height:1.5">
  <p style="margin:0 0 6px;font-size:13px;color:#55625D">BORRADOR PARA REVISAR · el cliente todavía no ha recibido nada</p>
  <h2 style="margin:0 0 6px">Análisis de ${esc(s.email)}</h2>
  <p style="margin:0 0 14px"><span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#F6F7F4;color:${colores[a.valoracion] ?? "#14201C"};font-weight:bold">${esc(etiqueta(a.valoracion))}</span> ${esc(a.motivo_valoracion)}</p>
  <p style="padding:12px 14px;background:#E3F2EE;border-radius:10px;margin:0">${esc(a.resumen)}</p>
  ${bloqueMarcar(urlMarcar)}
  ${sec("Impacto", (imp.factura_actual_con_iva != null || imp.factura_prevista_con_iva != null) ? `<p style="margin:0">Factura actual: <strong>${eur(imp.factura_actual_con_iva)}</strong> → prevista: <strong>${eur(imp.factura_prevista_con_iva)}</strong>${imp.a_partir_de ? ` (desde ${esc(imp.a_partir_de)})` : ""}. Diferencia anual: <strong>${eur(imp.diferencia_anual_con_iva)}</strong> con IVA.<br>${esc(imp.explicacion)}</p>` : "")}
  ${sec("Cambios de precio", lista(a.cambios_precio, (x) => `<strong>${esc(x.concepto)}</strong>: ${esc(x.antes)} → ${esc(x.despues)}${x.desde ? ` desde ${esc(x.desde)}` : ""}${x.diferencia_mensual_sin_iva != null ? ` (${eur(x.diferencia_mensual_sin_iva)}/mes sin IVA)` : ""}. ${esc(x.comentario)}`))}
  ${sec("Descuentos", lista(a.descuentos, (x) => `${esc(x.nombre)}: ${eur(x.importe_mensual_sin_iva)}/mes sin IVA · fin: <strong style="color:${x.caduca_pronto ? "#9A3412" : "#14201C"}">${esc(x.fecha_fin ?? "—")}</strong>`))}
  ${sec("Permanencias", lista(a.permanencias, (x) => `${esc(x.concepto_o_linea)} · hasta ${esc(x.fecha_fin)} · ${esc(x.penalizacion)}`))}
  ${sec("Avisos encontrados en los documentos", lista(a.avisos_en_documentos, (x) => `${esc(x.fecha)}: «${esc(x.texto)}»`))}
  ${sec("Cobros a revisar", lista(a.cobros_a_revisar, (x) => `${esc(x.concepto)} (${esc(x.importe)}): ${esc(x.motivo)}`))}
  ${sec("Base legal citada (verificada en vivo contra el BOE)", lista(a.base_legal, (x) => `<strong>${esc(x.norma)}</strong> — ${esc(x.articulo)}<br><span style="color:#55625D">«${esc(x.cita_literal)}»</span>`))}
  ${sec("Recomendación", `<p style="margin:0">${esc(a.recomendacion)}</p>`)}
  ${sec("Datos que faltan", lista(a.datos_que_faltan, (x) => esc(x)))}
  ${sec("Fechas para recordatorios", lista(a.fechas_recordatorio, (x) => `${esc(x.fecha)}: ${esc(x.motivo)}`))}
  ${omitidos.length ? `<p style="color:#9A3412">No se han podido leer: ${esc(omitidos.join(", "))}</p>` : ""}
  ${a.guion_llamada ? `<h3 style="margin:26px 0 8px;font-size:16px">Guion para llamar a la compañía</h3><div style="white-space:pre-wrap;padding:14px 16px;border:1px solid #E1E5E1;border-radius:10px;background:#F6F7F4">${esc(a.guion_llamada)}</div>` : ""}
  ${a.revision_pendiente ? `<p style="padding:10px 12px;background:#FFF4E5;border-radius:8px;color:#9A3412"><strong>Revisa a mano antes de enviar:</strong> ${esc(a.revision_pendiente.join(" · "))}</p>` : ""}
  <h3 style="margin:26px 0 8px;font-size:16px">Borrador de respuesta al cliente</h3>
  <p style="margin:0 0 8px;font-size:13px;color:#55625D">Revísalo, corrige lo que haga falta y envíalo respondiendo a este correo (la respuesta va al cliente).</p>
  <div style="white-space:pre-wrap;padding:14px 16px;border:1px solid #E1E5E1;border-radius:10px;background:#fff">${esc(a.borrador_respuesta_cliente)}</div>
  <p style="margin:22px 0 0;font-size:12px;color:#55625D">Análisis generado automáticamente con IA a partir de los documentos. Puede contener errores: comprueba cifras y fechas antes de enviarlo.</p>
</div>`;
}
