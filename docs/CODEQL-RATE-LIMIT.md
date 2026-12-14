# CodeQL: alertas "Missing rate limiting"

Revisión de las alertas `Missing rate limiting` que CodeQL reporta sobre el PR `fix/dev-cors-autoport` (commit `bf72f28`). Sirve para decidir qué descartar en el panel de Code Scanning y qué sigue siendo un hallazgo real.

## Por qué son falsos positivos

CodeQL busca un limitador de tasa en cada handler de ruta. No ve el middleware global, que se aplica a toda la API antes de montar las rutas:

- `apps/server/src/index.ts:251`: `app.use(globalRateLimit)`.
- `apps/server/src/middleware/rateLimit.ts:152`: `globalRateLimit` aplica `apiRateLimit` (por IP) salvo las exenciones.
- Exenciones (`RATE_LIMIT_EXEMPT_PREFIXES` y `PUBLIC_CHAT_POLL_RE`):
  - Webhooks firmados: `/api/manychat/webhook`, `/api/telegram/webhook`, `/api/meta/webhook`, `/api/whatsapp/webhook`, `/api/billing/webhook`, `/api/voice/incoming`, `/api/voice/respond`. Cada uno valida su propia firma o token.
  - `GET /api/public/chat/:botId/messages`: polling del chat público.

Todas las rutas marcadas están montadas **después** de la línea 251 y detrás de `requireAuth` (o de la ruta pública que no es exenta). Por eso el límite global sí las cubre.

## Clasificación de las alertas visibles

La API de GitHub devuelve solo 100 anotaciones, y son 87 únicas. El total del check es **295** alertas, así que las ~208 restantes no las pude ver individualmente.

| Ubicación | Alertas | Veredicto |
|---|---|---|
| `index.ts` (montajes de `/api/*` con `requireAuth`) | 17 | Falso positivo: cubierto por `globalRateLimit`. |
| `routes/auth.ts` | 15 | Falso positivo: el límite global aplica; además login y recuperación tienen su propio límite. |
| `routes/ai.ts` | 13 | Falso positivo: cubierto por el límite global. |
| `routes/agency.ts` | 10 | Falso positivo. |
| `routes/analytics.ts` | 9 | Falso positivo. |
| `routes/arena.ts` | 9 | Falso positivo. |
| `routes/bookings.ts` | 6 | Falso positivo. |
| `routes/bots.ts` | 3 | Falso positivo. |
| `routes/billing.ts:53` | 1 | Falso positivo: la línea marca el `router.use(requireAuth, requireRole('ADMIN'))` de las rutas autenticadas. El webhook (`/webhook`, línea 32) es exento a nivel global. |
| Tests (`__tests__/...`) | 4 | Falso positivo: código de test, no se expone. |

## Caso revisado: webhook de MercadoPago

`index.ts:244` monta `/api/mercadopago/webhook` antes de `globalRateLimit` (línea 251) y no está en las exenciones. Parece un hueco, pero **no lo es**: `routes/mercadopagoWebhook.ts` tiene su propio límite:

- Tope por IP antes de tocar la base (`WH_MAX_PER_IP`, línea 111).
- Intentos inválidos (firma mala, pago no reconocido) contados por IP y negocio (líneas 119 y 122).
- Tope por negocio que cuenta solo avisos ya verificados contra la API (línea 182).

Por eso no hay que cambiar el orden de montaje. El caso queda cubierto por su limitador específico.

## Relevamiento completo por API (paginado)

Con paginación, la API devuelve las **287 alertas abiertas** `js/missing-rate-limiting` del repo (no solo 100). Todas están en `apps/server/src`. Por archivo:

- `index.ts` 30 · `routes/auth.ts` 15 · `routes/conversations.ts` 13 · `routes/ai.ts` 13 · `routes/mrgo.ts` 12 · `routes/clients.ts` 12 · `routes/team.ts` 10 · `routes/agency.ts` 10 · `routes/arena.ts` 9 · `routes/analytics.ts` 9 · `routes/workflows.ts` 7 · `routes/waTemplates.ts` 7 · `routes/notifications.ts` 7 · `routes/webhooks.ts` 6 · `routes/professionals.ts` 6 · `routes/mercadopago.ts` 6 · `routes/campaigns.ts` 6 · `routes/bots.ts` 6 · `routes/bookings.ts` 6 · el resto (≤5 cada uno, 40 archivos más) · 3 en tests (`__tests__/middleware/capability.test.ts`, `__tests__/routes/platform.test.ts`, `__tests__/middleware/auth-business-status.test.ts`), que no se exponen.

### Matiz importante

En estos montajes la autenticación se aplica **por handler**, no en el montaje: `/api/bookings`, `/api/services`, `/api/products`, `/api/orders`, `/api/categories`, `/api/professionals`, `/api/webhooks` y `/api/whitelabel` no tienen `requireAuth` en `app.use`, sino en cada ruta. Los handlers `GET` sin `requireAuth` son accesibles anónimamente y su único límite es `globalRateLimit` por IP (`index.ts:251`). No revisé handler por handler cuáles son públicos.

Sin autenticación en ningún nivel, y solo con `globalRateLimit`: `/api/public/track` (pixel y redirección de tracking) y `/api/public` (chat público). Son las dos rutas donde el texto de "detrás de `requireAuth`" no aplica.

Qué hacer con estas alertas lo decide el dueño del repo en Code Scanning. Si quiere cerrar el hallazgo de verdad, la opción es un limitador específico para tracking y chat público, no descartar.
