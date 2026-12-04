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

## Pendiente

- Confirmar en el panel de Code Scanning las ~208 alertas que no veo por API. Si son del mismo patrón (rutas detrás de `requireAuth`), entran en el mismo veredicto.
- Si el panel exige sesión, la decisión de descartarlas la toma quien tenga acceso al repo.
