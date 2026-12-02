# ESTADO_ACTUAL — reclamacionesia.es (última actualización: 30 nov 2026)

## Técnico (web + backend) — estable, no tocar sin motivo

- **Web pública:** `index.html` + `aviso-legal.html`, publicados en Vercel (proyecto `reclamaciones-ia`) en https://reclamacionesia.es (DNS en OVHcloud).
- **30 nov:** commit `2e17b10` en `main` (desplegado en producción): tuteo coherente («avises», «haces con mis facturas»), contorno de foco visible en verde (#0F6B5C) y bloque de precio sin el 9 € («Gratis ahora mismo»).
- Los visitantes solo pueden **enviar** su caso (factura + datos); no pueden leer solicitudes ni facturas de nadie más.
- **Datos:** proyecto Supabase de **Legajo** (no uno propio), tabla `reclamaciones_solicitudes`, bucket privado `reclamaciones-facturas`.
- **Flujo al entrar una solicitud:**
  1. Trigger `reclamaciones_aviso_tras_insertar` → función `reclamaciones-aviso` → correo interno con Resend a contacto@reclamacionesia.es (datos del caso + enlaces a facturas, válidos 7 días). Clave de Resend en Supabase Vault (`reclamaciones_resend_api_key`), nunca en el código.
  2. Trigger `reclamaciones_avisar_nueva()` → función `reclamaciones-analisis` → lee los documentos con Claude (`claude-sonnet-4-6`, clave `ANTHROPIC_API_KEY` en secretos de Supabase), guarda el resultado en `analisis_estado` / `analisis` / `analisis_at`, y envía a contacto@ un **borrador** de análisis + propuesta de respuesta.
  3. **El cliente no recibe nada automático de ese análisis — Antonio revisa y responde él mismo.** Esto es la regla de "respaldo humano visible" aplicada técnicamente.
- **Pendiente de despliegue:** `reclamaciones-aviso` con el asunto nuevo (`Nueva solicitud: nombre · compañía · tipo`), commit `1bb52a7`. Código listo; el despliegue manual en Supabase lo decide Antonio.
- Correos: `avisos@reclamacionesia.es` (confirmaciones automáticas al cliente, Resend, desde el 7/11), `contacto@reclamacionesia.es` (aviso interno + respuestas a clientes, Zimbra/OVH, desde el 13/11).
- **Base legal verificada contra el BOE (ya implementado, no pendiente):** `reclamaciones-analisis` y `reclamaciones-consulta` llaman a `boe-connector` (desplegada en el proyecto Supabase de Legajo, no vive en este repo), que trae en vivo el texto consolidado de Ley 11/2022 General de Telecomunicaciones (BOE-A-2022-10757), TRLGDCU (BOE-A-2007-20555) y LOPDGDD (BOE-A-2018-16673). El agente solo cita un artículo si aparece en ese texto verificado; si el BOE no responde, no inventa artículos ni leyes.
- Si el análisis automático falla (sin crédito, documento ilegible...), llega un correo "No se pudo analizar automáticamente" en vez del borrador.
- **29 nov:** `CLAUDE.md` y `ESTADO_ACTUAL.md` dejan de publicarse (`.vercelignore` excluye `*.md`). Open Graph, `og-image.png`, favicon, `robots.txt`, `sitemap.xml`, datos estructurados (Service + FAQ) y cabeceras de seguridad en `vercel.json`. La guía gratis se descarga sin dar datos; el correo solo se guarda si se marca la casilla opcional de avisos. Aviso legal: base legal separada (servicio = art. 6.1.b, avisos = consentimiento) y conservación de 12 meses.
- **30 nov:** dominio verificado en Google Search Console (propiedad de tipo Dominio) con un registro TXT `google-site-verification=…` en la zona DNS de OVH (subdominio `@`). **No borrar ese registro**: si desaparece, se pierde el acceso. Sitemap `https://reclamacionesia.es/sitemap.xml` enviado y leído («Correcto»); indexación de la portada solicitada.
- **1 dic (rama `mejoras/cabecera-movil-textos`):** cabecera fija en una sola fila en móvil (antes ocupaba 168 px; textos cortos «Consulta» / «Analizar» por debajo de 560 px), casillas de consentimiento unificadas en vosotros («uséis», «aviséis») y bloque de precio sin la etiqueta repetida «Gratis durante el lanzamiento» ni el «no pagas nada».
- **2 dic:** enlaces cortos con origen (redirecciones en `vercel.json`, 307): `/ig` (Instagram bio), `/tt` (TikTok bio), `/fb` (página de Facebook), `/grupos` (comentarios en grupos de Facebook), `/x` (bio de X), `/wa` (WhatsApp), `/guia` (lleva a la guía). Añaden `utm_source`/`utm_medium` para que Metricool separe cada red en vez de juntarlo todo como «Directo». Usar siempre estos enlaces al compartir la web.
- **2 dic (SEO):** auditoría con PageSpeed móvil 100/100/100/92. Título nuevo «Revisión gratis de tu factura de móvil y fibra | Reclamaciones IA» y descripción con respaldo humano; enlace de cookies «Más información sobre las cookies»; `/index.html` redirige (308) a `/`; datos estructurados con ficha de marca (Organization + redes). Siguiente paso de SEO con más impacto: páginas de guía por problema y por operadora (la landing sola no compite con las guías de ADSLZone, Kompara, etc.).
- **2 dic (guías SEO, rama `guias/subida-tarifa-sin-aviso`):** índice `/guias` y cinco guías, una por cada caso de «Qué revisamos»: `/subida-tarifa-sin-aviso`, `/cobros-indebidos`, `/cobros-despues-de-la-baja`, `/penalizacion-permanencia` y `/descuentos-que-caducan`. Archivos en `guias/` con estilos comunes en `guias/guia.css`; URLs limpias con rewrites en `vercel.json` (las rutas `.html` redirigen). Base legal verificada en el BOE: Ley 11/2022 arts. 65, 67 y 78; TRLGDCU arts. 62 y 66 quáter; RD 899/2009 art. 7 (sigue vigente: el RD 1026/2026, en vigor el 1 de enero de 2027, solo deroga sus arts. 3.a, 4, 28 y 29); RDL 19/2018 arts. 48 y 49 (devolución de recibos en 8 semanas). Plazos de la Oficina de Atención al Usuario según usuariosteleco.digital.gob.es. Todas enlazadas desde «Qué revisamos», el menú y el pie de la portada, y en el sitemap. Siguiente paso: guías por operadora (Movistar, Vodafone, Orange…).
- **2 dic (guías, plazos):** en las cuatro guías con reclamación, el paso de la Oficina de Atención al Usuario dice que depende del Ministerio para la Transformación Digital y de la Función Pública (no de la «Secretaría de Estado de Telecomunicaciones y para la Sociedad de la Información», nombre de 2007), con seis meses para resolver, anulación de facturas y devolución, y recursos (reposición en un mes o contencioso-administrativo en dos). Añadido el plazo de un mes desde que se detecta el problema para reclamar a la operadora (Orden ITC/1030/2007, BOE-A-2007-8274), con la Orden en fuentes y en los datos estructurados.
- **2 dic (portada):** H1 «¿Tu factura de móvil o fibra ha subido sin avisar?», fuera el «Pronto también luz y gas» de la FAQ, y dos preguntas nuevas (HTML y JSON-LD): «¿Tengo que explicar o redactar mi caso?» y «¿Qué ley me protege si me suben la tarifa sin avisar?» (Ley 11/2022 art. 67.8, con enlace a la guía). Descartado a propósito: ocultar la IA en la portada o en la FAQ de privacidad (el aviso legal nombra a Anthropic como encargado; el RGPD exige informarlo) y citar la Ley 10/2025, que regula la atención a la clientela, no las subidas de tarifa.
- Seguridad: bucket `reclamaciones-facturas` privado; anónimos solo pueden subir (10 MB, PDF/imagen); las tres tablas solo admiten INSERT anónimo y tienen límite de envíos.

## Contenido y redes — en marcha activa

Todo se lleva en el proyecto de claude.ai "Reclamaciones IA" (no en este repo):
- `guiones-serie-facturas-tarifas.md` — serie de 12 vídeos. Vídeo 12 programado en Metricool; sin confirmar por Antonio.
- `captacion-redes-quejas.md` — captación orgánica respondiendo como Antonio (nunca como marca) en grupos de Facebook y en X.
- `temas-contenido-pendientes.md` — banco de temas (atención al cliente con casos reales, suplantación, robo de móvil con seguro atascado).
- `analisis-competencia-telefonia.md` — conclusión: nadie está especializado solo en telefonía con este modelo; hueco libre.
- `guia-estrategia-visibilidad.md` — acciones concretas (bio, nombrar operadores, gancho de guía gratuita, mostrar precio).
- Checklist «Lo que pides por escrito cada vez que llamas»: PNG 1080×1350 programado en Metricool para el jueves 3 dic, 20:00.
- Infografía de Reclamaciones IA: versión 1080×1350 entregada; pendiente de revisión visual y de exportarla en 4:5 para el feed.
- Bio de Instagram y TikTok: «reclamacionesia.es»; Facebook con el enlace completo. Perfil personal de Antonio Chacón: pendiente de decidir si se añade el enlace.
- Cuenta de X: configurada con nombre Antonio Chacón, bio y web.

Los vídeos y material gráfico que viven en este repo están en `media/` y `social/` (URLs públicas para Metricool).

## Qué NO tocar / ya resuelto

- Avisos legales y ejemplos anonimizados: ya implementados en la web, no proponer añadirlos.
- Modelo de cobro: por ahora (lanzamiento) todo es gratis. En textos, web y materiales no mencionar precio; decir «ahora mismo, es gratis». El cobro previsto (análisis gratis, 9 € solo si hay caso y se tramita) no se cambia ni se anuncia sin que Antonio lo pida explícitamente.
- Enfoque actual: solo telefonía e internet (móvil/fibra). Suministros es fase futura.