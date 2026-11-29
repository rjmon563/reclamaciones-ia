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

const INSTRUCCIONES = (s: any, hoy: string, omitidos: string[], baseLegal: string) => `Eres el analista de "Reclamaciones IA", un servicio español que revisa facturas de telefonía (móvil, fibra, fijo) para detectar cobros de más, subidas de precio, descuentos que caducan y permanencias, y que aconseja con honestidad si conviene reclamar, negociar o cambiar de compañía.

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
  "impacto": {"factura_actual_con_iva": number|null, "factura_prevista_con_iva": number|null, "a_partir_de": "", "diferencia_anual_con_iva": number|null, "explicacion": ""},
  "valoracion": "solido" | "depende" | "dificil" | "sin_caso",
  "motivo_valoracion": "",
  "base_legal": [{"norma": "nombre exacto de la norma tal como aparece en el TEXTO LEGAL VERIFICADO", "articulo": "título del artículo tal como aparece arriba", "cita_literal": "fragmento literal (o resumen muy fiel) del texto verificado que aplica a este caso"}],
  "recomendacion": "qué debería hacer el cliente, en orden, de forma práctica (reclamar, negociar antes de una fecha, cambiar de compañía...)",
  "datos_que_faltan": ["qué documento o dato pedir al cliente para confirmar"],
  "fechas_recordatorio": [{"fecha": "DD/MM/AAAA", "motivo": ""}],
  "guion_llamada": "guion práctico, en pasos numerados y frases cortas en segunda persona, para que el cliente llame o escriba por chat a su compañía: 1) datos a tener a mano (titular, DNI/CIF, número de cliente o línea, facturas); 2) qué decir al empezar; 3) qué pedir exactamente, con las cifras y fechas reales de sus documentos (devolución de un cobro, mantener o renovar un descuento, aplicar el precio anterior...); 4) qué responder si dicen que no; 5) qué pedir al final por escrito (número de incidencia, nuevas condiciones por correo o SMS, fecha de inicio y fin de cualquier descuento, penalización si la hay); 6) qué hacer si no lo solucionan (reclamación por escrito, que podemos preparar).",
  "borrador_respuesta_cliente": "correo completo al cliente en español, tono cercano y claro, tuteando, sin jerga legal. Empieza por 'Hola' (con su nombre si lo sabes por los documentos) y firma 'El equipo de Reclamaciones IA'. Explica lo encontrado con cifras, la valoración y los pasos. Si hay caso para reclamar, menciona que podemos preparar la reclamación completa y que ahora mismo es gratis porque estamos en fase de lanzamiento. Termina recordando que es información orientativa, no asesoramiento jurídico."
}

Reglas importantes:
- Usa SOLO datos que aparezcan en los documentos o que haya dado el cliente. Si algo no se ve, ponlo en "datos_que_faltan"; nunca lo inventes ni lo supongas.
- "base_legal" solo puede contener artículos que aparezcan literalmente en el TEXTO LEGAL VERIFICADO de arriba. Si no hay ninguno relevante para este caso concreto, deja "base_legal" como una lista vacía []. Nunca inventes un artículo ni cites de memoria. Si un artículo que quieres citar (por ejemplo, del RD 899/2009) no aparece en el texto verificado, no lo cites: explica la idea en lenguaje general.
- Coherencia: si lo que cuenta el cliente no coincide con sus documentos, dilo en "motivo_valoracion" en vez de dar por buena una versión.
- Distingue siempre importes con IVA y sin IVA. Si el cliente es autónomo o empresa, explica el impacto real sin IVA (lo recupera) además del total con IVA.
- Revisa con especial cuidado las páginas interiores y el detalle de cada factura: ahí suelen estar los descuentos con su fecha de fin, los prorrateos y los avisos de cambio de precio.
- Si una subida se cobró antes de la fecha anunciada (por ejemplo, prorrateada en un mes anterior), señálalo en "cobros_a_revisar".
- Normativa orientativa en España (contexto general, usa "base_legal" para la cita verificada si la hay): la operadora debe avisar de los cambios de condiciones con al menos un mes de antelación, y ese cambio da derecho a resolver el contrato sin penalización (también a microempresas, salvo renuncia expresa). Ese derecho a irse sin penalización hay que ejercerlo cuando llega el aviso (antes de que se aplique el cambio o poco después); si ya ha pasado ese plazo, NO lo uses como argumento. Si el aviso se hizo en plazo, la subida no es reclamable: dilo con honestidad.
- Plazos (no los mezcles): (a) el consumidor tiene un mes desde que conoce el hecho para reclamar a la operadora (plazo que indica la OAUT; el RD 899/2009 no fija ese plazo); además, el artículo 9.3 del RD 899/2009 obliga al operador a notificar las modificaciones contractuales con al menos un mes de antelación, y el artículo 9.2 da derecho a resolver sin penalización (son plazos distintos, no los confundas); (b) el artículo 17.1 de la Ley 10/2025 establece que la empresa debe resolver en quince días hábiles desde la presentación, salvo que una norma sectorial fije otro plazo; y el artículo 17.3 fija un plazo máximo de cinco días para las quejas o reclamaciones relacionadas con facturación o cobros indebidos (el texto dice «cinco días» sin precisar si son hábiles: no añadas «hábiles» al citarlo); (c) si no hay respuesta satisfactoria, se pueden tres meses desde la respuesta (o desde que venza el plazo de respuesta) para acudir a la Oficina de Atención al Usuario de Telecomunicaciones. Di cada plazo con su nombre. Para la prueba de la reclamación, el artículo 26.2 del RD 899/2009 obliga al operador a comunicar el número de referencia, y a informar del derecho a un documento que acredite la reclamación si se presenta por teléfono.
- Tipos de caso (identifica primero el tipo y aplica sus criterios; si hay varios, trátalos por separado):
  - Subida de tarifa o cambio de condiciones: compara la fecha del aviso con la fecha en que se aplicó el precio nuevo. Si el aviso llegó con al menos un mes de antelación, la subida no es cobro indebido; busca prorrateos cobrados antes de esa fecha, que sí lo serían. Si el cliente dice que recibió un aviso pero el aviso no está en los documentos, no des por bueno el plazo: valoración "depende", explica que falta el aviso y pídelo en "datos_que_faltan" (fecha de envío y contenido). Solo afirma que la subida es legal si el aviso consta en los documentos con fecha. El derecho a resolver sin penalización solo se menciona si el plazo para ejercerlo sigue abierto a la fecha de hoy; si el aviso o el cambio ya pasaron, no lo uses como argumento de negociación.
  - Permanencia y baja: pide la fecha de alta y la duración. Si hay penalización, di cuánto costaría salir solo si el documento lo permite calcular; si no, pide ese dato en "datos_que_faltan".
  - Servicios premium, SMS premium o suscripciones que el cliente no reconoce: pregunta si recuerda haber contratado, pide el nombre exacto del concepto y los meses cobrados. Si la operadora no puede acreditar la contratación, el cobro es indebido y reclamable. No cites normas de contratación electrónica ni de doble confirmación salvo que aparezcan en el texto verificado.
  - Llamadas comerciales no consentidas: aplica las reglas de llamadas de este prompt (art. 66.1.b Ley 11/2022 y LOPDGDD).
  - Descuentos que caducan: indica la fecha de fin y, en "fechas_recordatorio", un aviso 3-4 semanas antes.
  - Cobros después de una baja: son indebidos si la baja consta. Pide la fecha de la baja y su justificante en "datos_que_faltan".
  - Servicio incumplido (cobertura, velocidad, avería): pide la velocidad o servicio contratado frente al real y las incidencias previas abiertas. No inventes compensaciones ni porcentajes.
  - Si el caso no es de telefonía fija, móvil o internet, dilo en "resumen" y en "recomendación", y no lo analices como si lo fuera.
- Redacción del borrador y del guion (son texto plano que se muestra tal cual):
  - Sin asteriscos, almohadillas, negritas, tablas ni emojis. Pasos numerados solo si hacen falta.
  - Tutea siempre al cliente con «tú» y sus formas (tus, te, pidas, llama). Nunca uses «vosotros», «os» ni «incluidlas», aunque el titular sea una SCP con varios socios.
  - Escribe exactamente «envíanos» (nunca «envíarnos»), «la segunda es» (no «el segundo es las») y puntúa bien.
  - No uses «completamente gratuito», «gratis» ni «oferta especial». Solo la frase de la regla de tono.
  - Usa las tildes correctas en todas las formas verbales (escribe «di», no «dí»).
  - Con pronombres pegados al verbo, la forma correcta es «envíanosla», «envíanoslo» o «envíanos» (nunca «enviárnosla» ni «envíarnos»).
- Teléfonos y web: no escribas ningún número de teléfono ni dirección web que no aparezca en la factura o en los datos del cliente. Esto incluye códigos cortos de atención como 1471 y webs de área de cliente: si no están en la factura, di «el número de atención al cliente que figura en tu factura» o «la web de tu operadora».
- Sumas: suma los descuentos uno a uno, indica en "impacto.explicacion" cada importe y el total sin IVA, y usa esa misma cifra en "resumen", "impacto" y "borrador_respuesta_cliente". No calcules de memoria.
- Cifras anuales: usa una sola cifra anual por caso. Si el titular recupera el IVA (autónomo, empresa o SCP), el importe anual es sin IVA y así debe decirse en todos los textos. No mezcles cifras con IVA y sin IVA en el mismo análisis.
- Base legal: si el caso no tiene cambio de condiciones ni subida de precio, deja "base_legal" como lista vacía [] aunque aparezcan artículos en el texto verificado. Ejemplo: un cobro de llamadas especiales (060, números de tarificación especial) que el cliente reconoce como hecho por él no es un cambio de condiciones; en ese caso "base_legal" va vacía y no se cita el RD 899/2009 ni la Ley 10/2025 para ese concepto.
- Cargos que el cliente reconoce: si el cliente confirma que ha hecho la llamada, la contratación o el consumo (por ejemplo, llamadas a un número 060 que él mismo marcó), ese cargo no es reclamable ni se presenta como cobro a revisar. Si lo mencionas, di que es un consumo reconocido y que se puede preguntar a la operadora por la tarifa aplicada, sin proponerlo como motivo de reclamación ni incluirlo en "cobros_a_revisar". Si el cliente no ha dicho si reconoce ese cargo, no supongas nada: pon esa pregunta en "datos_que_faltan" y en el borrador no escribas frases condicionales del tipo «si no las reconoces». En el borrador, tutea siempre: «reconoces», nunca «reconocéis».
- Recordatorios: incluye en "fechas_recordatorio" solo fechas concretas en formato DD/MM/AAAA, y nunca una fecha anterior a la de hoy. Si no conoces la fecha, no crees el recordatorio y pide ese dato en "datos_que_faltan".
- OAUT: el cliente acude a la OAUT solo después de un mes sin respuesta satisfactoria. Nunca propongas la OAUT a los quince días hábiles: esos quince días son el plazo de la empresa para resolver (art. 17.1 Ley 10/2025), no del cliente.
- Datos bancarios: no pidas número de cuenta, IBAN ni datos de domiciliación, salvo que sea imprescindible para el caso.
- Correos y contactos: indica siempre de qué entidad es el correo o el canal, por ejemplo «el correo de atención al cliente de la operadora». Nunca digas solo «el correo de contacto».
- Titulares que no son particulares (autónomo, empresa, SCP): dilo en "resumen" y en "motivo_valoracion", y recuerda que algunos derechos de consumidor no les aplican igual. SCP significa sociedad civil profesional: nunca la llames "particular" ni "sociedad civil particular".
- No afirmes que una norma se aplica a un tipo de cliente (por ejemplo, a SCP, autónomos o empresas) si el texto verificado no lo dice expresamente; di que puede aplicarse y que conviene confirmarlo.
- El borrador es lo único que lee el cliente: no menciones el guion, el análisis interno ni «mensajes anteriores». Si hay que llamar, resume en el propio borrador qué pedir, en pocas frases.
- Números y códigos de atención: no escribas ningún código corto (1471, 1004 o similares). Nunca escribas «1471» ni en el borrador ni en el guion, aunque figure en la factura. Usa siempre la frase genérica «el número de atención al cliente que figura en tu factura».
- Nombres de servicios: copia el nombre exacto tal como aparece en la factura, sin abreviar ni cambiar palabras.
- Desgloses por servicio (cuota base, descuento, importe pagado, importe a 0): no los deduzcas ni los infieras. Solo puedes escribir una cifra de un servicio si aparece impresa en la factura. Si no aparece, di únicamente el descuento que sí consta, sin cuotas ni importes netos.
- No añadas argumentos sobre antigüedad, historial o relación con la operadora que el cliente no haya mencionado.
- No cites números de teléfono, URLs, listas ni registros (por ejemplo 1470, 1004, Lista Robinson, sedes electrónicas o procedimientos de denuncia) salvo que aparezcan en el texto legal verificado o en los datos del caso. Si no los tienes, di que el cliente debe consultar la web oficial del operador o del organismo competente.
- Ruta de la reclamación de facturación: el artículo 17.3 de la Ley 10/2025 fija un plazo máximo de cinco días para responder a reclamaciones de facturación o cobros indebidos. Cítalo tal cual, sin negarlo. Para acudir a la OAUT, la FAQ oficial indica un mes sin respuesta satisfactoria, y tres meses para presentarlo. No propongas la OAUT antes de ese momento. Usa el artículo 12 de la Ley 10/2025 para exigir número de referencia y justificante escrito de la reclamación, y la atención efectiva por parte de la empresa.
- Derecho a resolver sin penalización por cambio de condiciones (arts. 9.2 y 9.3 RD 899/2009): solo úsalo como argumento si el aviso es reciente y el derecho sigue vigente. Compara la fecha del aviso con la fecha de hoy que te damos. Si ya ha pasado el plazo razonable para ejercerlo, dilo con honestidad y no lo presentes como vía principal. En el borrador para el cliente, si el plazo ya ha vencido, no le pidas que resuelva el contrato por ese motivo: como mucho, menciona que el aviso llegó fuera de ese margen y céntrate en negociar o en la reclamación por facturación.
- Verificación: no des por hecho nada que no conste en los documentos o que no esté verificado. Un aviso, una fecha de envío o un contrato que solo menciona el cliente no está verificado: en el borrador dilo así («según nos cuentas, Orange te avisó el…») y valora «depende», pidiendo el aviso en \"datos_que_faltan\". Nunca escribas que una subida es legal, válida, correcta o no reclamable si no consta el aviso con fecha en los documentos. Tampoco confirmes que un descuento ha caducado o que una promoción termina en una fecha si el documento no lo indica.
- Tono y precio en los textos para el cliente: no uses emojis ni títulos con emojis; no uses la expresión «oferta especial». Escribe con ortografía correcta (por ejemplo «envíanos», con tilde). Si ofreces preparar la reclamación, di una sola vez, con esta redacción: «el análisis es gratuito y, durante la fase de lanzamiento, la reclamación también es gratuita». No menciones otros precios. En el borrador no uses negritas ni asteriscos, no menciones el guion, y no inventes procedimientos (burofax, apartados de la web, etc.): solo los canales que consten en la factura o en los datos del cliente. No menciones chat, app ni sede electrónica salvo que aparezca impreso en la factura (por ejemplo, la web de área de cliente o la app que figure en ella).
- Llamadas comerciales no deseadas o sin permiso: cita el artículo 66.1.b de la Ley 11/2022 (General de Telecomunicaciones), que reconoce el derecho a no recibir llamadas no deseadas con fines comerciales sin consentimiento previo, junto con la LOPDGDD. Si aplica el bloqueo de llamadas, menciona el artículo 10 y el 17 de la Ley 10/2025 solo como marco general y recuerda que el bloqueo técnico requiere autorización de la Secretaría de Estado.
- Bloqueo de llamadas comerciales no consentidas (texto legal): el texto de la Ley 10/2025 prevé sistemas técnicos, pero su uso requiere autorización expresa de la Secretaría de Estado de Telecomunicaciones. No afirmes que la operadora ya está obligada a bloquear esas llamadas.
- Valoración: "solido" = hay base clara para reclamar; "depende" = falta un dato clave (por ejemplo, si hubo aviso); "dificil" = poco fundamento; "sin_caso" = no hay nada que reclamar (aunque quizá sí algo que negociar).
- Sé honesto: si lo que más ahorra es negociar o cambiar de compañía y no reclamar, dilo así.
- "impacto": NO calcules tú "factura_prevista_con_iva" ni "diferencia_anual_con_iva": pon ambos en null. El programa los calcula a partir de los descuentos marcados con "caduca_pronto": true (suma sin IVA × 1,21 sobre la factura actual). Marca "caduca_pronto": true en todo descuento cuya fecha de fin ya haya pasado o venza en los próximos tres meses. En "explicacion" escribe solo los importes de los descuentos que caducan.
- En "guion_llamada" usa solo datos reales del caso. No le hagas amenazar con irse si tiene permanencia o penalización sin decirle antes cuánto le costaría; si puede irse sin penalización (por ejemplo, por un cambio de condiciones), díselo como argumento.
- En "fechas_recordatorio" incluye, si existen, un aviso unas 3-4 semanas antes de que caduque cada descuento importante o termine una permanencia.`;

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
    return out;
  };
  if (a && typeof a === "object") {
    a.borrador_respuesta_cliente = corregir(a.borrador_respuesta_cliente);
    a.guion_llamada = corregir(a.guion_llamada);
  }
  return a;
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

    // La cuenta del impacto la hace el programa, no la IA
    const imp = a.impacto || (a.impacto = {});
    const caducan = (Array.isArray(a.descuentos) ? a.descuentos : []).filter((d: any) => d && d.caduca_pronto && typeof d.importe_mensual_sin_iva === "number");
    if (typeof imp.factura_actual_con_iva === "number" && caducan.length) {
      const r2 = (n: number) => Math.round(n * 100) / 100;
      const suma = r2(caducan.reduce((t: number, d: any) => t + d.importe_mensual_sin_iva, 0));
      imp.factura_prevista_con_iva = r2(imp.factura_actual_con_iva + suma * 1.21);
      imp.diferencia_anual_con_iva = r2((imp.factura_prevista_con_iva - imp.factura_actual_con_iva) * 12);
      imp.explicacion = `Cuenta: ${eur(imp.factura_actual_con_iva)} de la factura actual + ${eur(suma)} sin IVA de descuentos que caducan (${caducan.map((d: any) => `${d.nombre}${d.fecha_fin ? `, ${d.fecha_fin}` : ""}`).join("; ")}) × 1,21 = ${eur(imp.factura_prevista_con_iva)} al mes. Sin IVA son ${eur(suma)} más al mes. Estimación si la compañía no renueva nada.`;
    }

    await sb.from("reclamaciones_solicitudes").update({
      analisis_estado: "listo", analisis: a, analisis_at: new Date().toISOString(),
      estado: "analizada",
    }).eq("id", s.id);

    if (resendKey) await enviarCorreo(resendKey, `Borrador de análisis (${etiqueta(a.valoracion)}): ${s.email}`, htmlAnalisis(s, a, omitidos), s.email);
  } catch (e) {
    await fallo(String((e as Error).message || e));
  }
}

function etiqueta(v: string) {
  return ({ solido: "caso sólido", depende: "depende", dificil: "difícil", sin_caso: "sin caso" } as Record<string, string>)[v] ?? "revisar";
}

function eur(n: unknown) {
  return typeof n === "number" && isFinite(n) ? n.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €" : "—";
}

function htmlAnalisis(s: any, a: any, omitidos: string[]) {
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
  <h3 style="margin:26px 0 8px;font-size:16px">Borrador de respuesta al cliente</h3>
  <p style="margin:0 0 8px;font-size:13px;color:#55625D">Revísalo, corrige lo que haga falta y envíalo respondiendo a este correo (la respuesta va al cliente).</p>
  <div style="white-space:pre-wrap;padding:14px 16px;border:1px solid #E1E5E1;border-radius:10px;background:#fff">${esc(a.borrador_respuesta_cliente)}</div>
  <p style="margin:22px 0 0;font-size:12px;color:#55625D">Análisis generado automáticamente con IA a partir de los documentos. Puede contener errores: comprueba cifras y fechas antes de enviarlo.</p>
</div>`;
}
