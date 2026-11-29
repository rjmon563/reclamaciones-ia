# ESTADO_ACTUAL — reclamacionesia.es (última actualización: 29 nov 2026)

## Técnico (web + backend) — estable, no tocar sin motivo

- **Web pública:** `index.html` (landing de validación) + `aviso-legal.html`, publicados en Vercel (proyecto `reclamaciones-ia`) en https://reclamacionesia.es (DNS en OVHcloud).
- Los visitantes solo pueden **enviar** su caso (factura + datos); no pueden leer solicitudes ni facturas de nadie más.
- **Datos:** guardados en el proyecto Supabase de **Legajo** (no uno propio), tabla `reclamaciones_solicitudes`, bucket privado `reclamaciones-facturas`.
- **Flujo al entrar una solicitud:**
  1. Trigger `reclamaciones_aviso_tras_insertar` → función `supabase/functions/reclamaciones-aviso` → email con Resend a reclamacionesia@gmail.com (datos del caso + enlaces a facturas, válidos 7 días). Clave de Resend en Supabase Vault (`reclamaciones_resend_api_key`), nunca en el código.
  2. Trigger `reclamaciones_avisar_nueva()` → función `reclamaciones-analisis` → descarga los documentos, los lee con Claude (`claude-sonnet-4-6`, clave `ANTHROPIC_API_KEY` en secretos de Supabase), guarda el resultado en `analisis_estado` / `analisis` / `analisis_at`, y envía a contacto@ un **borrador** de análisis + propuesta de respuesta.
  3. **El cliente no recibe nada automático de ese análisis — Antonio revisa y responde él mismo.** Esto es la regla de "respaldo humano visible" aplicada técnicamente.
- Correos: `avisos@reclamacionesia.es` (confirmaciones automáticas al cliente, Resend, desde el 7/11), `contacto@reclamacionesia.es` (aviso interno + respuestas a clientes, Zimbra/OVH, desde el 13/11).
- **Base legal verificada contra el BOE (ya implementado, no pendiente):** tanto `reclamaciones-analisis` como `reclamaciones-consulta` llaman a una función aparte, `boe-connector` (desplegada en el mismo proyecto Supabase de Legajo, no vive en este repo), que trae en vivo el texto consolidado real de tres normas: Ley 11/2022 General de Telecomunicaciones (BOE-A-2022-10757), el TRLGDCU (BOE-A-2007-20555) y la LOPDGDD (BOE-A-2018-16673). El agente solo puede citar un artículo si aparece en ese texto verificado; si el BOE no responde, no inventa ningún artículo ni número de ley, y se limita a hablar en términos generales. No es una base de datos local tipo RAG, es una consulta en vivo a cada caso.
- Si el análisis automático falla (sin crédito, documento ilegible...), llega un correo "No se pudo analizar automáticamente" en vez del borrador.
- Últimos cambios en la web: botón "Haz tu consulta" visible en menú móvil, consulta rápida sin necesidad de subir factura, enlaces a redes sociales en el footer.
- **29 nov (rama `mejoras/seo-legal-seguridad`):** `CLAUDE.md` y `ESTADO_ACTUAL.md` dejan de publicarse (estaban accesibles en la web; ahora `.vercelignore` excluye `*.md`). Añadidos Open Graph + `og-image.png`, favicon, `robots.txt`, `sitemap.xml`, datos estructurados (Service + FAQ) y cabeceras de seguridad en `vercel.json` (CSP, X-Frame-Options, etc.). La guía gratis se descarga sin dar datos: el correo solo se guarda en `reclamaciones_leads_guia` si se marca la casilla opcional de avisos. Aviso legal: base legal separada (servicio = art. 6.1.b, avisos = consentimiento) y conservación concreta (12 meses).
- Seguridad comprobada: bucket `reclamaciones-facturas` privado, anónimos solo pueden subir (10 MB, PDF/imagen); las tres tablas solo admiten INSERT anónimo y tienen límite de envíos.

## Contenido y redes — en marcha activa

Todo esto se lleva y se actualiza en el proyecto de claude.ai "Reclamaciones IA" (no en este repo), en los documentos:
- `guiones-serie-facturas-tarifas.md` — estado de la serie de 12 vídeos (a 28 nov: toda la serie de 10 guiones grabada, montada y programada en Metricool; falta grabar el guion 12).
- `captacion-redes-quejas.md` — captación orgánica respondiendo como Antonio (nunca como marca) en grupos de Facebook y en X a quejas reales de usuarios de telefonía.
- `temas-contenido-pendientes.md` — banco de temas para futuros guiones.
- `analisis-competencia-telefonia.md` — quién más hace algo parecido (conclusión: nadie está especializado solo en telefonía con este modelo; hueco libre).
- `guia-estrategia-visibilidad.md` — acciones concretas sacadas de ese análisis (bio, nombrar operadores, gancho de guía gratuita, mostrar precio, etc.).
- Infografía de Reclamaciones IA (29 nov): creada en formato vertical 1080×1350 con el texto de presentación; el paso 3 dice «Ahora mismo, es gratis». Pendiente: revisión visual y exportarla en 4:5 para programar en el feed (Metricool).
- Bio de Instagram y TikTok: «reclamacionesia.es» (límite de caracteres); Facebook con el enlace completo. Perfil personal de Antonio Chacón: pendiente de decidir si se añade el enlace.

Los vídeos y material gráfico que sí viven en este repo están en `media/` y `social/` (se suben aquí solo para tener una URL pública que Metricool pueda usar al programar).

## Qué NO tocar / ya resuelto

- Avisos legales y ejemplos anonimizados: ya implementados en la web, no proponer añadirlos de nuevo.
- Modelo de cobro: por ahora (lanzamiento) todo es gratis. En textos, web y materiales no mencionar precio; decir «ahora mismo, es gratis». El cobro previsto (análisis gratis, 9€ solo si hay caso y se tramita la reclamación) no se cambia ni se anuncia sin que Antonio lo pida explícitamente.
- Enfoque actual: solo telefonía e internet (móvil/fibra). Suministros (luz, gas, agua) es fase futura, no tocar todavía.
