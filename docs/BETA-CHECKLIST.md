# Checklist para la beta cerrada

Pasos en orden para dejar Mr. Go Assistance lista para la beta. Se separan dos cosas:

- **Lo hace el dueño:** configuración de producción, base de datos, claves y cuentas de terceros.
- **Pruebas reales:** un guion para verificar cada flujo con cuentas de verdad antes de invitar clientes.

Ningún valor secreto va en este documento. Las variables se describen por nombre y función; los valores van en el panel del hosting, nunca en el repo.

Todas las variables fueron verificadas contra el código (`apps/server/src` y `apps/web/src`). El archivo de referencia completo es `apps/server/.env.example`.

---

## Parte 1: lo hace el dueño

### 1.1 Variables del servidor (`apps/server`)

Obligatorias en producción:

| Variable | Para qué sirve | Dónde se lee |
|---|---|---|
| `DATABASE_URL` | Conexión de la app a Postgres. En producción, el pooler transaccional de Supabase (puerto 6543, `pgbouncer=true`). | `prisma/schema.prisma` |
| `DIRECT_URL` | Conexión directa (puerto 5432), solo para migraciones. | `prisma/schema.prisma` |
| `NEXTAUTH_SECRET` | Firma de sesiones JWT. Si falta o es débil, el server no arranca. | `lib/secrets.ts` |
| `ENCRYPTION_KEY` | Cifrado en reposo de secretos (TOTP, API keys). Si no está, se deriva de `NEXTAUTH_SECRET`. Definirla por separado es mejor. | `lib/secrets.ts`, `lib/crypto.ts` |
| `API_PUBLIC_URL` | Dominio público del API con HTTPS. Lo usan MercadoPago (avisos de pago), Telegram (webhook) y el tracking de campañas por email (pixel y redirecciones). Sin ella, los emails salen sin medición. | `routes/mercadopago.ts`, `routes/telegram.ts`, `services/campaigns/tracking.ts` |
| `FRONTEND_URL` | URL pública del panel. Se usa en los links de invitación de equipo y en CORS. | `index.ts`, `routes/team.ts` |
| `FRONTEND_URLS` | Orígenes extra permitidos por CORS, separados por coma. Opcional. | `index.ts:130` |
| `TRUST_PROXY_HOPS` | Cantidad de proxies delante del server. En Cloud Run o detrás de un balanceador, `1`. Sin esto, el rate limit ve la IP del proxy y no la del cliente. Default `0`. | `index.ts:120` |
| `REDIS_URL` | Estado compartido, colas BullMQ y rate limit distribuido. Obligatorio con 2 o más instancias. | `lib/redis.ts`, `lib/queue.ts` |
| `RESEND_API_KEY` | Envío de mails: invitaciones de equipo, campañas por email y avisos. Sin ella, los mails no salen. | `services/email.ts` |
| `EMAIL_FROM` | Remitente de los mails. Default `Mr. Go Assistance <noreply@localb.app>`. | `services/email.ts` |
| `PLATFORM_ADMIN_EMAILS` | Emails con acceso al panel Super Admin (`/plataforma`). Lista separada por coma. | `middleware/platformAdmin.ts` |

Para WhatsApp, voz y Meta:

| Variable | Para qué sirve | Dónde se lee |
|---|---|---|
| `TWILIO_ACCOUNT_SID` | Cuenta de Twilio para WhatsApp y llamadas de voz. | `services/whatsapp/client.ts`, `services/voice/client.ts` |
| `TWILIO_AUTH_TOKEN` | Token de Twilio. Valida la firma de los webhooks entrantes. | `routes/voice.ts`, `services/whatsapp/client.ts` |
| `TWILIO_PHONE_NUMBER` | Número de Twilio desde el que salen los mensajes y llamadas. | `lib/businessPhone.ts`, `services/channels/deliver.ts` |
| `META_APP_SECRET` | Valida la firma de los webhooks de Meta (WhatsApp, Instagram, Messenger). Sin él, la conexión de Meta solo funciona con `ALLOW_UNVERIFIED_META_CONNECT`, que es solo para desarrollo. | `services/meta/client.ts` |
| `META_VERIFY_TOKEN` | Token de verificación del webhook de Meta. Tiene que coincidir con el configurado en la app de Meta. | `routes/meta.ts` |

Para IA:

| Variable | Para qué sirve | Dónde se lee |
|---|---|---|
| `ANTHROPIC_API_KEY` | Clave de Anthropic como respaldo global. Cada negocio puede cargar la suya desde el panel (ver 1.4). | `services/ai/catalog.ts`, `services/ai/factory.ts` |
| `AI_FAILOVER` | Failover entre proveedores de IA. Default: activado. `false` lo desactiva. | `services/ai/engine.ts` |

Otras:

| Variable | Para qué sirve | Dónde se lee |
|---|---|---|
| `SENTRY_DSN` | Reporte de errores. Opcional, pero recomendable en beta. | `lib/sentry.ts` |
| `JWT_EXPIRES_IN` | Duración de la sesión. Default `14d`. | `routes/auth.ts` |
| `PUBLIC_BOOKING_REQUIRE_OTP` | `true` exige código por WhatsApp para confirmar reservas públicas. Solo tiene efecto si el negocio puede enviar. | `lib/otp.ts` |
| `NODE_ENV` | `production` en el deploy. | varios |

**No están en variables de entorno:**
- **MercadoPago:** cada negocio carga su access token y su webhook secret desde el panel (`routes/mercadopago.ts`). No hay variable global.
- **Claves de IA por negocio:** se cargan desde el panel (ver 1.4).

**Solo desarrollo (no setear en producción):** `ALLOW_UNVERIFIED_META_CONNECT`, `DEV_LOG_INVITE_LINKS`, `SKIP_WEBHOOK_SIGNATURE_VALIDATION`, `QUEUES_DISABLED`, `TENANT_RL_FORCE`.

### 1.2 Infraestructura y réplicas

1. **Una instancia mínimo:** con `RUN_WORKERS` y `RUN_SCHEDULER` sin setear (default: activados). El scheduler despacha las campañas programadas cada minuto (`services/scheduler.ts`).
2. **Si son 2 o más instancias:**
   - `REDIS_URL` es obligatorio. Sin Redis, cada instancia tiene su propio estado y el rate limit no se comparte.
   - Solo **una** instancia debe correr el scheduler y los workers, o las dos pueden correrlos: el lock de Redis evita el doble envío. Igual, dejar `RUN_WORKERS=false` y `RUN_SCHEDULER=false` en las que solo atienden tráfico reduce la carga.
3. **`TRUST_PROXY_HOPS=1`** si hay un proxy delante. Verificalo: un rate limit que bloquea a todos a la vez suele ser esto.
4. Pooler de Supabase (`DATABASE_URL` puerto 6543) con `connection_limit` bajo por instancia.

### 1.3 Base de datos

1. **Revocar permisos anónimos** en Supabase: correr `docs/migraciones/revocar-permisos-anon.sql` en el SQL editor.
2. **Migraciones:** `npx prisma migrate deploy` contra `DIRECT_URL`. Si la base ya existía, marcar la base inicial como aplicada según `docs/CONFIGURACION-PRODUCCION.md`.
3. **Índices:** `docs/migraciones/indices-faltantes-schema.sql` tiene 25 `CREATE INDEX`. Aplicarlos **de a uno**: copiar una sentencia, correrla, verificar que terminó bien y pasar a la siguiente. No correr el archivo entero de una vez, porque un índice que falla corta el resto sin aviso claro.

### 1.4 Claves de IA desde el panel

1. Entrar al panel del negocio y abrir la sección **Motor de IA**.
2. Cargar la API key del proveedor que se va a usar. Se guarda cifrada y no se muestra de vuelta.
3. Para borrarla, usar **Quitar key**.
4. Definir el tope mensual de gasto (el aviso sale al 80 % y el corte al 100 %).

### 1.5 Cuentas de terceros

- **Meta:** crear la app, configurar el webhook con `META_VERIFY_TOKEN` y la URL `https://<API_PUBLIC_URL>/api/meta/webhook`, y cargar `META_APP_SECRET`.
- **Twilio:** número de WhatsApp aprobado, webhook de voz apuntando a `/api/voice/incoming`.
- **MercadoPago:** cada negocio carga su access token y su webhook secret desde la sección de pagos del panel. El aviso de pago va a `/api/mercadopago/webhook/<negocioId>`, con `API_PUBLIC_URL` definida.
- **Resend:** dominio verificado para el remitente de `EMAIL_FROM`.

---

## Parte 2: guion de pruebas reales

Hacer cada prueba con una cuenta real de prueba, en producción o staging con las mismas variables. Anotar el resultado de cada paso.

### 2.1 Pago con MercadoPago

**Pasos**
1. En el panel, generar un link de pago por un monto chico.
2. Pagar desde el link con una tarjeta de prueba de MercadoPago.
3. Esperar el aviso.

**Resultado esperado**
- La orden o transacción pasa a pagada en el panel.
- En el log del servidor aparece el aviso verificado contra la API.
- El aviso se registra una sola vez aunque MercadoPago lo reenvíe.

**Si falla**
- Sin aviso: revisar que `API_PUBLIC_URL` sea pública y HTTPS, y que la URL del webhook del negocio coincida.
- Aviso con 401: el webhook secret cargado en el panel no coincide con el de MercadoPago.
- Aviso con 429: los límites del webhook se alcanzaron (ver `docs/CODEQL-RATE-LIMIT.md`, sección del webhook de MercadoPago).

### 2.2 Mail de invitación de equipo

**Pasos**
1. En la sección de equipo del panel, invitar a un email propio.
2. Abrir el mail y aceptar desde el link.

**Resultado esperado**
- El mail llega al inbox, con el remitente de `EMAIL_FROM`.
- El link lleva a `FRONTEND_URL` y el token es de un solo uso.
- Al aceptar, la cuenta queda con el rol invitado.

**Si falla**
- No llega: revisar `RESEND_API_KEY` y que el dominio del remitente esté verificado en Resend. Sin la key, el mail se omite y solo queda un warning `RESEND_API_KEY no configurada` en el log.
- El link apunta a localhost: `FRONTEND_URL` no está definida en producción.
- Para probar sin mail: `DEV_LOG_INVITE_LINKS=1` en un entorno de prueba. Nunca en producción, porque deja el link en el log.

### 2.3 WhatsApp

**Pasos**
1. Desde el número de prueba, escribir al número del negocio.
2. Esperar la respuesta del bot.
3. Responder desde el inbox del panel y verificar que llega al celular.

**Resultado esperado**
- El bot responde en menos de 30 segundos.
- La respuesta humana llega al celular de prueba.

**Si falla**
- Sin respuesta: revisar la firma del webhook (`TWILIO_AUTH_TOKEN`) y que el número esté conectado al negocio.
- Respuesta humana no llega: revisar `TWILIO_PHONE_NUMBER` y las ventanas de 24 horas de WhatsApp.

### 2.4 Llamada de voz

**Pasos**
1. Llamar al número de voz del negocio.
2. Hablar una consulta simple y cortar.

**Resultado esperado**
- Atiende el asistente con el saludo.
- La conversación aparece en el inbox, con la transcripción.

**Si falla**
- No atiende: revisar que el webhook de voz apunte a `/api/voice/incoming` y que `TWILIO_AUTH_TOKEN` sea el correcto. Con una firma inválida el server responde 403 y la llamada no sigue.

### 2.5 Campaña

**Pasos**
1. Crear una campaña por email con un destinatario propio.
2. Enviarla ahora o programarla para dentro de dos minutos.

**Resultado esperado**
- La barra de avance aparece mientras se envía.
- El mail llega, y en el pixel de apertura se cuenta la apertura (las aperturas son aproximadas).
- Al terminar, la campaña queda en **enviada** con el conteo final.

**Si falla**
- No llega el mail: revisar `RESEND_API_KEY`.
- La campaña programada no se envía: revisar que `RUN_SCHEDULER` no esté en `false` en todas las instancias.
- No aparecen aperturas: revisar `API_PUBLIC_URL`. Sin ella el email sale sin pixel.

---

## Parte 3: antes de invitar clientes

- [ ] Todas las variables de la Parte 1.1 con valor en producción.
- [ ] `docs/migraciones/revocar-permisos-anon.sql` corrido.
- [ ] Índices aplicados de a uno, verificados.
- [ ] Pruebas 2.1 a 2.5 hechas y anotadas.
- [ ] Clave de IA cargada y tope de gasto definido en al menos un negocio.
- [ ] Un ADMIN de prueba confirmó que no ve datos de otro negocio.
