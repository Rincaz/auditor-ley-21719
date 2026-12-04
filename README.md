# Auditor Ley 21.719

Página web que revisa otra página web y entrega un **porcentaje de cumplimiento** de la Ley N° 21.719 (protección de datos personales, Chile), con los hallazgos explicados en lenguaje simple y un **informe PDF descargable**. No indica cómo solucionar los problemas: ante hallazgos, deriva a **admi.cl** para asesoría.

## Requisitos

- Node.js 20 o superior. **Sin dependencias npm** (no hace falta `npm install`).
- Opcional: [Playwright](https://playwright.dev) para revisar sitios hechos con JavaScript o que bloquean clientes simples.

```bash
npm i playwright && npx playwright install chromium   # opcional
```

## Ejecutar

```bash
node scripts/init-env.js        # crea .env con una DATA_KEY nueva (una sola vez)
# edita .env y completa OPERATOR_NAME, OPERATOR_RUT, OPERATOR_ADDRESS, OPERATOR_EMAIL
node src/server.js              # lee .env solo; las variables del entorno tienen prioridad
```

Alternativa sin `.env`:

```bash
DATA_KEY="$(node scripts/genkey.js)" \
OPERATOR_NAME="Razón Social SpA" OPERATOR_RUT="76.123.456-7" \
OPERATOR_ADDRESS="Calle 123, Santiago" OPERATOR_EMAIL="privacidad@tudominio.cl" \
node src/server.js              # http://localhost:3000

node test/run.js                # 59 pruebas (incluye prueba E2E con Playwright)
# Con Playwright global: NODE_PATH=$(npm root -g) node test/run.js
```

> **Importante:** `OPERATOR_*` identifican al responsable en la política de privacidad (`/privacidad`), tal como exige la ley. Sin ellos el servidor lo advierte al iniciar y la propia herramienta pierde puntos en su autoauditoría.

## Variables de entorno

Se leen del entorno o de un archivo `.env` (ver `.env.example`; `.env` está en `.gitignore`). **Ojo:** `.env` guarda la clave junto al proyecto; en producción usa el gestor de secretos del hosting y no la dejes en la misma carpeta que `data/` si respaldas ambas juntas.

| Variable | Por defecto | Uso |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Dónde escucha el servidor |
| `OPERATOR_NAME`, `OPERATOR_RUT`, `OPERATOR_ADDRESS`, `OPERATOR_EMAIL` | vacío | Identidad y contacto del responsable (política de privacidad) |
| `CONTACT_NAME`, `CONTACT_URL`, `CONTACT_EMAIL` | `admi.cl`, `https://admi.cl`, vacío | Contacto de asesoría que se muestra ante hallazgos |
| `AUDIT_COOLDOWN_HOURS` | `5` | Espera mínima para volver a auditar el mismo sitio |
| `DATA_DIR` | `./data` | Carpeta del registro (`registry.json`, permisos 600) |
| `REGISTRY_RETENTION_DAYS` | `730` | Días de conservación del registro de sitios y de las consultas (nombre/correo) |
| `RENDER_JS` | `always` | `auto` solo renderiza si hace falta; `off` lo desactiva |
| `AUDIT_CRAWL_PAGES` | `12` | Páginas máximas por revisión (portada + landings, contacto, tienda…). `1` = solo la portada. Tope 30 |
| `AUDIT_CRAWL_RENDER` | `5` | De esas páginas, cuántas se cargan con el navegador real (las demás se leen como HTML) |
| `AUDIT_CRAWL_BUDGET_MS` | `40000` | Tiempo máximo del rastreo; al agotarse se entrega lo revisado |
| `RENDER_AUTOINSTALL` | `1` | `0` evita instalar Playwright/Chromium solo al iniciar |
| `SMS_PROVIDER` | `twilio`/`console` | `twilio`, `console` (imprime el código en el log, solo desarrollo) o `memory` (tests) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` o `TWILIO_MESSAGING_SERVICE_SID` | — | Credenciales para enviar SMS reales |
| `RENDER_NO_SANDBOX` | `0` | `1` si Chromium corre como root en un contenedor |
| `AUDIT_TIMEOUT_MS` / `AUDIT_MAX_BYTES` | `12000` / `2097152` | Límites por solicitud al sitio auditado |
| `AUDIT_RATE_PER_MIN` / `AUDIT_MAX_CONCURRENT` | `8` / `5` | Solicitudes por minuto por IP / auditorías simultáneas |
| `TRUST_PROXY` | `0` | `1` solo detrás de un proxy de confianza (usa `X-Forwarded-For`) |
| `DATA_KEY` | **obligatoria** | Clave AES-256 (64 hex) que cifra `data/`. Genérala con `node scripts/genkey.js` |
| `ALLOW_PLAINTEXT_DATA` | `0` | `1` permite arrancar sin clave (solo desarrollo) |
| `ADMIN_USER`, `ADMIN_PASSWORD_HASH` | vacío | Acceso a `/admin` (se completan con `node scripts/admin-password.js`) |
| `ADMIN_TOKEN` | vacío | Activa los endpoints de acceso/borrado de consultas (ver abajo). Sin él, responden 404 |
| `POLICY_DATE` | fecha de esta versión | Fecha mostrada en la política de privacidad |
| `AUDIT_VISITOR_DAILY` | `5` | Revisiones por día sin cuenta (por IP, solo en memoria) |
| `AUDIT_USER_DAILY` | `15` | Revisiones por día con cuenta. Los administradores no tienen tope |
| `AUDIT_ALLOW_PRIVATE` | `0` | **Solo pruebas.** Permite auditar `localhost`/redes privadas. Nunca en producción |

## Precisión: rastreo de varias páginas

La revisión no se limita a la portada. Tras cargarla, `src/crawl.js` elige otras páginas del mismo sitio:

- Enlaces de la portada y del `sitemap.xml` (o el indicado en `robots.txt`), priorizando contacto, cotización, suscripción, registro, tienda y landings; como máximo 2 páginas por sección para tener variedad.
- Cada página se lee como HTML y, según `RENDER_JS`, también con el navegador real (formularios, avisos y cookies creadas por JavaScript).
- Las direcciones que responden lo mismo que otra página (por ejemplo, la portada para cualquier ruta) no se cuentan dos veces.
- Se juntan formularios, herramientas de seguimiento y avisos de cookies de **todas** las páginas; cada hallazgo indica en qué páginas ocurre (`evidence`, «Dónde: …»), y el aviso de cookies se exige donde de verdad hay seguimiento.
- Políticas: se leen hasta 4 documentos (privacidad, cookies, términos); un texto solo cuenta como política si trata de datos personales; si no hay enlace se prueban rutas habituales (`/politica-de-privacidad`, `/privacy`…) y se informa que existe pero no está enlazada; las políticas armadas con JavaScript se vuelven a leer con el navegador.
- Formularios: el inicio de sesión y la recuperación de clave no exigen casilla; se detectan campos sin `<form>` y formularios incrustados de terceros (Typeform, HubSpot, Google Forms…), que se avisan como no revisables.
- Más herramientas de seguimiento (Pinterest, X, Snapchat, HubSpot, Mixpanel, Segment, Amplitude, Criteo, Taboola) y sus cookies.

Las cuentas con plantilla completa ven la tabla «Páginas revisadas»; visitantes y cuentas básicas no reciben ese detalle.

## Registro y espera de 5 horas

- Cada sitio (clave: dominio sin `www`, más el puerto si no es el estándar) queda registrado con: cantidad de revisiones, primera y última fecha, historial de puntajes (últimos 50) y su último resultado.
- Si se pide auditar un sitio revisado hace menos de 5 horas, **no se vuelve a visitar**: se muestra el último resultado, con la fecha en que podrá repetirse, y el contador no sube.
- Dos solicitudes simultáneas del mismo sitio no se duplican (la segunda recibe un aviso).
- El registro de sitios **no guarda datos de quien consulta** (ni IP). Se escribe de forma atómica y se purga solo según `REGISTRY_RETENTION_DAYS`.

## Datos de quien consulta (nombre y correo)

- Para auditar hay que ingresar **nombre y correo** y marcar una casilla de consentimiento (nunca premarcada). **No se piden RUT ni dirección.** Se valida en el navegador y de nuevo en el servidor (`src/admin.js      Contraseña con hash, sesiones y bloqueo de intentos del administrador
src/secure.js     Cifrado AES-256-GCM de los archivos de data/
src/requester.js`).
- Se guardan **cifrados (AES-256-GCM)** en `data/consultas.json` (permisos 600) junto con el sitio consultado y la fecha, durante `REGISTRY_RETENTION_DAYS` (24 meses por defecto); luego se purgan solos. No aparecen en logs ni en el PDF, y no se comparten.
- El correo **no se verifica** (no se envía ningún mensaje); es solo un dato de contacto declarado.
- Derechos de acceso y supresión, solo con `ADMIN_TOKEN` configurado (cabecera `Authorization: Bearer <token>`):

```bash
curl -X POST localhost:3000/api/admin/consultas/export -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" -d '{"email":"persona@correo.cl"}'
curl -X POST localhost:3000/api/admin/consultas/delete -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" -d '{"email":"persona@correo.cl"}'
```
- **Cifrado de `data/`:** `registry.json` y `consultas.json` se escriben cifrados con `DATA_KEY` (IV aleatorio por escritura, nombre de archivo autenticado). El servidor no arranca sin clave. Los archivos antiguos en texto plano se migran solos. Con una clave incorrecta o un archivo alterado el servidor se detiene sin sobrescribir nada. **Guarda la clave fuera de `data/` y respáldala: sin ella los datos no se recuperan.**
- `data/` contiene datos personales: respáldala y protégela como tal, y no la versiones (`.gitignore` ya la excluye).

## Cuentas y verificación por SMS (MFA)

- Botón **Iniciar sesión** (cabecera): sirve para usuarios y administradores; desde ahí también se **registra** una cuenta (nombre, correo, teléfono, contraseña y consentimiento).
- Al registrarse se envía un **código de 6 dígitos por SMS** al teléfono (formato E.164; móvil chileno `+569XXXXXXXX`). Vence a los 5 min, 5 intentos, un solo uso, reenvío cada 60 s. En cada inicio de sesión de usuario se vuelve a pedir un código.
- Los administradores entran con usuario y contraseña (sin SMS).
- Sin sesión, el **detalle de la revisión** y el botón **Descargar informe (PDF)** aparecen como *skeleton* bloqueados. El servidor no envía el detalle a anónimos (no es solo CSS); tras iniciar sesión se obtiene de `/api/audit/report`.
- `data/users.json` va cifrado (AES-256-GCM); contraseñas con scrypt y códigos con hash salado. Límites de envío: 6/h por IP y 4/h por teléfono.
- Sin credenciales de Twilio, el código se imprime en la consola del servidor (solo desarrollo).

### Recuperar la contraseña
«¿Olvidaste tu contraseña?» pide el correo y envía un código de 6 dígitos por SMS al celular registrado. La respuesta es la misma exista o no la cuenta (no revela qué correos están registrados). Con el código se elige una contraseña nueva; el código sirve una sola vez, y al cambiarla se cierran todas las sesiones abiertas de esa cuenta.

### Niveles de acceso
El nivel lo decide siempre el servidor; lo que no corresponde nunca sale en la respuesta:

| Nivel | Qué ve |
|---|---|
| Visitante | Solo el porcentaje (5 revisiones por día) |
| Cuenta básica (sin datos de empresa) | Qué criterios cumple y cuáles no, **sin explicaciones**, sin PDF ni correo (15 revisiones por día) |
| Cuenta con empresa | Detalle completo, informe PDF y envío por correo |
| Administrador | Todo, sin tope |

En **Mi empresa** se guardan el RUT (validado con su dígito verificador), el nombre de la empresa y un contacto (persona, correo, teléfono), con casilla de consentimiento. Se cifran con el resto de `data/` y se borran con la cuenta.

### Solicitud de contacto
Al terminar una revisión con puntos pendientes se pregunta: «¿Quieres que te contactemos para ayudarte a cumplir los requisitos?». Con consentimiento expreso, la solicitud queda en `data/contactos.json` (cifrado) y aparece en **/admin → Solicitudes de contacto**, con enlace para llamar, correo, empresa y sitio. El administrador la marca como pendiente, contactada o cerrada. Entra en el derecho de acceso y de supresión.

## Informe por correo

Los usuarios registrados ven el botón **Enviar informe por correo**: el PDF se genera en el servidor y se envía **solo al correo de la cuenta** (nunca a otra dirección). Máximo 5 envíos por hora y 30 s de espera entre envíos.

Con Gmail: activa la verificación en dos pasos, crea una *contraseña de aplicación* y completa `SMTP_USER` (tu Gmail) y `SMTP_PASS` en `.env`. Sin esos datos el envío se simula en desarrollo. El cliente SMTP es propio (sin dependencias) y usa TLS; ni el destinatario ni el contenido se guardan en los logs.

## Auditoría de JavaScript siempre activa
Además del HTML, el navegador real aporta lo que solo se ve al ejecutar la página: las **cookies que quedan guardadas** (incluidas las que crean los scripts; nunca se guarda su valor), los **pedidos de red** (seguimiento que se activa antes del permiso) y el **aviso de cookies visible**, aunque aparezca con retraso o dentro de un shadow DOM.

Con `RENDER_JS=always` cada revisión se renderiza con Chromium. Al iniciar, el servidor ejecuta internamente `npm install playwright` y `npx playwright install chromium` si faltan, y vigila el navegador cada 60 s para relanzarlo si se cae. Estado en `/api/health`.

## Panel de administrador (`/admin`)

Muestra cada sitio auditado, cuántas veces se revisó, el último porcentaje y **quién lo consultó** (nombre, correo y fecha). Además permite buscar por sitio, nombre o correo.

```bash
node scripts/admin-password.js   # pide usuario y contraseña (mín. 12 caracteres) y guarda solo el hash en .env
node src/server.js               # entra en http://localhost:3000/admin
```

- La contraseña **no se guarda**: solo su hash scrypt (`ADMIN_PASSWORD_HASH`). Sin `ADMIN_USER`/`ADMIN_PASSWORD_HASH` el panel no existe (404).
- Sesión sin cookies: un token aleatorio en `sessionStorage` que vence a los 30 min sin uso (máx. 8 h) y se invalida al cerrar sesión o reiniciar el servidor.
- 5 intentos fallidos por IP bloquean el acceso 15 min; el tiempo de respuesta no revela si el usuario existe; los logs no incluyen usuario, IP ni contraseñas.
- «Revisiones» son análisis reales; «Consultas» incluye las veces que alguien vio el resultado en caché durante la espera de 5 h. Las consultas anteriores a esta versión se asocian al sitio por su dominio.
- Úsalo siempre con HTTPS al publicarlo; sin HTTPS la contraseña viajaría sin cifrar.

## Cómo cumple la ley la propia herramienta

- Política de privacidad en `/privacidad` (`public/privacidad.html`) con responsable, finalidad, base legal, conservación, terceros y transferencias, los seis derechos, canal para ejercerlos, reclamo ante la Agencia y medidas de seguridad. Los valores configurables se escapan antes de insertarse.
- Aviso junto al buscador y enlace a la política en el pie de página.
- Sin cookies ni seguimiento; la IP solo vive en memoria 1 minuto para limitar abusos y no se escribe en logs.
- Retención definida con purga automática; CSP estricta, HSTS y demás cabeceras de seguridad.
- Las pruebas **auditan la propia herramienta** y exigen que cumpla los criterios aplicables (localmente solo no puede cumplir HTTPS; al publicarla con certificado lo cumple).

**Antes de publicar:** revisa el texto de `/privacidad` con un abogado (en especial el apartado de transferencia internacional, que depende de dónde esté alojado tu servidor) y ajústalo a tu caso real.

## Qué sitios se pueden analizar

Cualquier dirección pública http/https, incluyendo:

- Sitios con **certificado vencido o inválido**: se leen igual y se reporta como hallazgo.
- Sitios **hechos con JavaScript** o que **bloquean clientes simples** (403/429): se revisan con un navegador real si Playwright está instalado; si no, se advierte que el resultado puede ser incompleto.
- Redirecciones (máx. 5), con o sin `https://` escrito.

No se pueden analizar: páginas que exigen iniciar sesión, sitios que bloquean también al navegador, redes privadas/internas (por seguridad) ni puertos distintos de 80/443.

## Estructura

```
src/server.js     API (POST /api/audit), estáticos, política de privacidad, límites, cabeceras
src/audit.js      Orquesta la revisión, el registro, la espera y el contacto de asesoría
src/requester.js  Validación de nombre, correo y consentimiento
src/consultas.js  Registro de consultas (nombre/correo) con retención, exportación y borrado
src/registry.js   Registro persistente por sitio, espera, retención y purga
src/analyzer.js   Los 24 criterios, sus pesos, la fusión de páginas y el cálculo del porcentaje
src/crawl.js      Descubre otras páginas del sitio (enlaces y sitemap) y las prioriza
src/net.js        Cliente HTTP con protección SSRF (IP validada al conectar y en cada redirección)
src/render.js     Navegador real opcional, con validación de cada petición
src/html.js       Lector de HTML liviano
public/           Interfaz, política de privacidad y generador de PDF
test/run.js       59 pruebas: puntajes, registro, espera, contacto, TLS, navegador, SSRF, PDF, autoauditoría, formulario y E2E con Playwright
```

## Cómo se calcula el porcentaje

`suma(peso × crédito) / suma(pesos aplicables)`, con crédito 1 (cumple), entre 0 y 1 (parcial) o 0 (no cumple). Lo que no aplica o no se pudo comprobar se excluye y se informa la cobertura. Los pesos están en `src/analyzer.js`.

## Límites conocidos

- El rastreo revisa como máximo `AUDIT_CRAWL_PAGES` páginas: en sitios grandes se eligen las más probables de pedir datos o usar seguimiento, y el informe dice cuántas páginas más existen. No inicia sesión, no llena formularios ni ve zonas privadas.

- Revisión **automática y referencial**: solo ve lo público; no reemplaza asesoría legal (se indica en pantalla y en el PDF).
- La detección de cookies/seguimiento analiza el código visible; no puede confirmar con certeza qué se activa antes de aceptar.
- El navegador real valida cada petición contra la lista de bloqueo, pero conviene ejecutar el servicio en un contenedor sin acceso a redes internas como defensa adicional (el DNS del propio Chromium no puede ser fijado desde aquí).
- Los criterios son una interpretación técnica de la ley; valídalos con un especialista. La ley entra en vigencia el **1 de diciembre de 2026**.
