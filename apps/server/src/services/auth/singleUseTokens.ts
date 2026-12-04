/**
 * Tokens de un solo uso por usuario (restablecer contraseña, verificar email), sin
 * cambios de schema. Mismo patrón de seguridad que las invitaciones al equipo
 * (services/team/invitations.ts):
 *
 *  - El token son 32 bytes aleatorios (256 bits) en base64url. Viaja SOLO en el mail;
 *    en la base se guarda su SHA-256 (con esa entropía un hash rápido alcanza: no hay
 *    diccionario que atacar).
 *  - Un solo token vigente por usuario: emitir uno nuevo borra los anteriores.
 *  - Un solo uso: el canje borra TODOS los tokens de ese tipo del usuario dentro de la
 *    misma transacción, serializada por el advisory lock (negocio, tipo) + FOR UPDATE.
 *    Dos canjes simultáneos del mismo token: el segundo encuentra la fila borrada.
 *  - Vencimiento: `expiresAt` (epoch ms) se valida en cada canje; además las filas
 *    vencidas se purgan (services/maintenance/purge.ts, purgeExpiredAuthTokens).
 *
 * Persistencia: UNA fila `Connection` por token, `isActive=false` (oculta: ningún
 * endpoint lista estos tipos) y config `{ userId, tokenHash, expiresAt, createdAt, email? }`.
 * El token NO lleva el businessId: la búsqueda es por el hash (filtro JSON de Prisma,
 * igual que lib/otp.ts), sobre una cantidad chica de filas vivas.
 */
import { createHash, randomBytes } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { lockSingleton } from '../../lib/singletonLock';

type Tx = Prisma.TransactionClient;

const SECRET_BYTES = 32;
/** base64url de 32 bytes = 43 caracteres; se acepta un margen por si cambia el largo. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,128}$/;

export type TokenFailure = 'INVALID' | 'EXPIRED' | 'USER_NOT_ALLOWED';

/**
 * Error de canje. El motivo es solo para logs/auditoría y tests: hacia afuera las rutas
 * responden SIEMPRE el mismo mensaje genérico.
 */
export class AuthTokenError extends Error {
  constructor(public readonly reason: TokenFailure) {
    super(`auth-token:${reason}`);
    this.name = 'AuthTokenError';
  }
}

export interface TokenRecord {
  userId: string;
  tokenHash: string;
  /** Epoch ms. */
  expiresAt: number;
  /** ISO. */
  createdAt: string;
  /** Email del usuario al emitir (normalizado), para atar el token a esa dirección. */
  email?: string;
}

export function hashAuthToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isWellFormedToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function parseRecord(config: unknown): TokenRecord | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const c = config as Record<string, unknown>;
  if (typeof c.userId !== 'string' || typeof c.tokenHash !== 'string') return null;
  if (typeof c.expiresAt !== 'number' || !Number.isFinite(c.expiresAt)) return null;
  return {
    userId: c.userId,
    tokenHash: c.tokenHash,
    expiresAt: c.expiresAt,
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : '',
    ...(typeof c.email === 'string' ? { email: c.email } : {}),
  };
}

export interface SingleUseTokenStore {
  readonly type: string;
  readonly ttlMs: number;
  /** Emite un token nuevo (borra los anteriores del usuario). Devuelve el token EN CLARO: solo para el mail. */
  issue(params: { businessId: string; userId: string; email?: string; now?: number }): Promise<{ token: string; expiresAt: Date }>;
  /** Chequeo sin lock (para descartar basura antes de gastar CPU). El canje revalida todo. */
  isLive(token: unknown, now?: number): Promise<boolean>;
  /**
   * Canjea el token dentro de una transacción: valida, ejecuta `onValid` (que puede
   * lanzar AuthTokenError para abortar SIN quemar el token) y borra todos los tokens
   * de ese tipo del usuario.
   */
  consume<T>(token: unknown, onValid: (tx: Tx, rec: TokenRecord & { businessId: string }) => Promise<T>, now?: number): Promise<T>;
  /** Borra todos los tokens de este tipo del usuario, dentro de una transacción ajena. */
  revokeAllTx(tx: Tx, businessId: string, userId: string): Promise<void>;
}

export function createSingleUseTokenStore(opts: { type: string; name: string; icon: string; ttlMs: number }): SingleUseTokenStore {
  const { type, name, icon, ttlMs } = opts;

  const revokeAllTx = async (tx: Tx, businessId: string, userId: string): Promise<void> => {
    await lockSingleton(tx, businessId, type);
    await tx.connection.deleteMany({
      where: { businessId, type, config: { path: ['userId'], equals: userId } },
    });
  };

  return {
    type,
    ttlMs,

    async issue({ businessId, userId, email, now = Date.now() }) {
      const token = randomBytes(SECRET_BYTES).toString('base64url');
      const expiresAt = now + ttlMs;
      const config: TokenRecord = {
        userId,
        tokenHash: hashAuthToken(token),
        expiresAt,
        createdAt: new Date(now).toISOString(),
        ...(email ? { email: email.trim().toLowerCase() } : {}),
      };
      await prisma.$transaction(async (tx) => {
        await revokeAllTx(tx, businessId, userId);
        await tx.connection.create({
          data: { name, type, icon, isActive: false, businessId, config: config as unknown as Prisma.InputJsonObject },
          select: { id: true },
        });
      });
      return { token, expiresAt: new Date(expiresAt) };
    },

    async isLive(token, now = Date.now()) {
      if (!isWellFormedToken(token)) return false;
      try {
        const row = await prisma.connection.findFirst({
          where: { type, isActive: false, config: { path: ['tokenHash'], equals: hashAuthToken(token) } },
          select: { config: true },
        });
        const rec = parseRecord(row?.config);
        return !!rec && rec.expiresAt > now;
      } catch {
        return false;
      }
    },

    async consume(token, onValid, now = Date.now()) {
      if (!isWellFormedToken(token)) throw new AuthTokenError('INVALID');
      const tokenHash = hashAuthToken(token);
      return prisma.$transaction(async (tx) => {
        const row = await tx.connection.findFirst({
          where: { type, isActive: false, config: { path: ['tokenHash'], equals: tokenHash } },
          select: { id: true, businessId: true },
        });
        if (!row) throw new AuthTokenError('INVALID');
        await lockSingleton(tx, row.businessId, type);
        await tx.$queryRaw`SELECT id FROM "connections" WHERE id = ${row.id} FOR UPDATE`;
        // Releer bajo lock: si otro canje ganó la carrera, la fila ya no existe.
        const fresh = await tx.connection.findUnique({
          where: { id: row.id },
          select: { config: true, type: true, businessId: true },
        });
        const rec = fresh && fresh.type === type ? parseRecord(fresh.config) : null;
        if (!fresh || !rec || rec.tokenHash !== tokenHash) throw new AuthTokenError('INVALID');
        if (rec.expiresAt <= now) throw new AuthTokenError('EXPIRED');

        const result = await onValid(tx, { ...rec, businessId: fresh.businessId });
        await tx.connection.deleteMany({
          where: { businessId: fresh.businessId, type, config: { path: ['userId'], equals: rec.userId } },
        });
        return result;
      });
    },

    revokeAllTx,
  };
}

// ─── Link del front y log de desarrollo ─────────────────────────────

/**
 * Base pública del front (FRONTEND_URL). En producción sin FRONTEND_URL devuelve null:
 * mejor no mandar el mail que mandar un link a localhost. Misma regla que la invitación.
 */
export function getFrontendBaseUrl(): string | null {
  const configured = (process.env.FRONTEND_URL ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return process.env.NODE_ENV === 'production' ? null : 'http://localhost:3000';
}

/** Link con el token en el FRAGMENTO (#token=...): no viaja al servidor ni en el Referer. */
export function buildTokenUrl(path: string, token: string): string | null {
  const base = getFrontendBaseUrl();
  return base ? `${base}${path}#token=${token}` : null;
}

/**
 * Solo en desarrollo local Y con el flag explícito que usa la invitación
 * (DEV_LOG_INVITE_LINKS=1) se imprime el link para probar sin proveedor de mail.
 * El link contiene el token: jamás en producción ni en tests.
 */
export function shouldLogDevLinks(): boolean {
  return String(process.env.NODE_ENV) === 'development' && process.env.DEV_LOG_INVITE_LINKS === '1';
}
