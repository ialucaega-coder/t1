/**
 * Verificación de email NO bloqueante (nadie pierde acceso por no verificar).
 *
 * Estado (schema congelado): una fila `Connection` por negocio con
 * type='EMAIL_VERIFICATION' (isActive=false, oculta) y config
 * `{ users: { [userId]: { status: 'pending' | 'verified', at: ISO } } }`.
 *  - Usuario SIN entrada = "sin exigencia" (cuentas previas a esta función): no ve banner.
 *  - Solo quien se registra desde ahora queda 'pending' hasta verificar.
 *
 * Tokens: EMAIL_VERIFICATION_TOKEN (singleUseTokens.ts), 48 h, un uso, atados al email
 * del usuario al emitirlos.
 *
 * ORDEN DE LOCKS (todos los caminos, para que no haya deadlock):
 *   PASSWORD_RESET_TOKEN → EMAIL_VERIFICATION_TOKEN → EMAIL_VERIFICATION (estado)
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { lockSingleton } from '../../lib/singletonLock';
import { sendEmailVerificationEmail } from '../email';
import { createSingleUseTokenStore, AuthTokenError, buildTokenUrl, shouldLogDevLinks } from './singleUseTokens';

type Tx = Prisma.TransactionClient;

export const EMAIL_VERIFICATION_STATE_TYPE = 'EMAIL_VERIFICATION';
export const EMAIL_VERIFICATION_TOKEN_TYPE = 'EMAIL_VERIFICATION_TOKEN';
export const EMAIL_VERIFICATION_TTL_MS = 48 * 60 * 60 * 1000;

export const emailVerificationTokens = createSingleUseTokenStore({
  type: EMAIL_VERIFICATION_TOKEN_TYPE,
  name: 'Verificación de email',
  icon: 'MailCheck',
  ttlMs: EMAIL_VERIFICATION_TTL_MS,
});

export type VerificationStatus = 'pending' | 'verified';
type StateMap = Record<string, { status: VerificationStatus; at: string }>;

function readState(config: unknown): StateMap {
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
  const raw = cfg.users && typeof cfg.users === 'object' && !Array.isArray(cfg.users) ? (cfg.users as Record<string, unknown>) : {};
  const out: StateMap = {};
  for (const [uid, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue;
    const r = v as Record<string, unknown>;
    if (r.status === 'pending' || r.status === 'verified') {
      out[uid] = { status: r.status, at: typeof r.at === 'string' ? r.at : '' };
    }
  }
  return out;
}

/** Fija el estado de un usuario bajo el lock del singleton (dentro de la transacción dada). */
async function setStatusTx(tx: Tx, businessId: string, userId: string, status: VerificationStatus): Promise<void> {
  await lockSingleton(tx, businessId, EMAIL_VERIFICATION_STATE_TYPE);
  const existing = await tx.connection.findFirst({
    where: { businessId, type: EMAIL_VERIFICATION_STATE_TYPE },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  let id = existing?.id;
  if (!id) {
    const created = await tx.connection.create({
      data: {
        name: 'Verificación de emails',
        type: EMAIL_VERIFICATION_STATE_TYPE,
        icon: 'MailCheck',
        isActive: false,
        config: { users: {} } as Prisma.InputJsonObject,
        businessId,
      },
      select: { id: true },
    });
    id = created.id;
  } else {
    await tx.$queryRaw`SELECT id FROM "connections" WHERE id = ${id} FOR UPDATE`;
  }
  const fresh = await tx.connection.findUnique({ where: { id }, select: { config: true } });
  const users = readState(fresh?.config);
  users[userId] = { status, at: new Date().toISOString() };
  await tx.connection.update({
    where: { id },
    data: { config: { users } as unknown as Prisma.InputJsonObject },
  });
}

/** Marca al usuario recién registrado como pendiente de verificar. */
export async function markEmailVerificationPending(businessId: string, userId: string): Promise<void> {
  await prisma.$transaction((tx) => setStatusTx(tx, businessId, userId, 'pending'));
}

/**
 * Marca el email como verificado e invalida los tokens de verificación pendientes,
 * dentro de una transacción ajena (lo usa el reset de contraseña: probó posesión).
 */
export async function markEmailVerifiedTx(tx: Tx, businessId: string, userId: string): Promise<void> {
  await emailVerificationTokens.revokeAllTx(tx, businessId, userId);
  await setStatusTx(tx, businessId, userId, 'verified');
}

/** Estado del usuario; null = sin exigencia (cuenta previa). Lanza ante error de DB. */
export async function getEmailVerificationStatus(businessId: string, userId: string): Promise<VerificationStatus | null> {
  const conn = await prisma.connection.findFirst({
    where: { businessId, type: EMAIL_VERIFICATION_STATE_TYPE },
    select: { config: true },
    orderBy: { id: 'asc' },
  });
  return readState(conn?.config)[userId]?.status ?? null;
}

/**
 * ¿Mostrar el aviso de "verificá tu email"? Nunca lanza: ante un error de DB devuelve
 * false (es solo un recordatorio, no debe romper /auth/me).
 */
export async function isEmailVerificationPending(businessId: string, userId: string): Promise<boolean> {
  try {
    return (await getEmailVerificationStatus(businessId, userId)) === 'pending';
  } catch {
    return false;
  }
}

/**
 * Canjea un token de verificación. Exige usuario activo, sin borrado lógico, negocio no
 * suspendido y que el email actual del usuario sea el mismo al que se mandó el link.
 * Lanza AuthTokenError ante cualquier problema (el motivo no debe llegar al cliente).
 */
export async function consumeEmailVerification(token: unknown, now?: number): Promise<{ userId: string; businessId: string }> {
  return emailVerificationTokens.consume(
    token,
    async (tx, rec) => {
      const user = await tx.user.findUnique({
        where: { id: rec.userId },
        select: { id: true, email: true, isActive: true, deletedAt: true, businessId: true, business: { select: { isActive: true } } },
      });
      if (
        !user ||
        user.businessId !== rec.businessId ||
        !user.isActive ||
        user.deletedAt ||
        user.business?.isActive === false ||
        (rec.email && user.email.toLowerCase() !== rec.email)
      ) {
        throw new AuthTokenError('USER_NOT_ALLOWED');
      }
      await setStatusTx(tx, rec.businessId, rec.userId, 'verified');
      return { userId: rec.userId, businessId: rec.businessId };
    },
    now,
  );
}

/**
 * Emite un token nuevo (invalida el anterior) y manda el mail con el link
 * FRONTEND_URL/verificar-email#token=... Devuelve si el mail salió. Nunca lanza: un fallo
 * de envío no debe romper el registro ni el reenvío.
 */
export async function sendVerificationEmail(params: {
  businessId: string;
  userId: string;
  email: string;
  name?: string;
}): Promise<boolean> {
  try {
    const { token } = await emailVerificationTokens.issue({
      businessId: params.businessId,
      userId: params.userId,
      email: params.email,
    });
    const verifyUrl = buildTokenUrl('/verificar-email', token);
    if (!verifyUrl) {
      console.error('[auth] FRONTEND_URL no está configurada: no se puede armar el link de verificación de email.');
      return false;
    }
    if (shouldLogDevLinks()) {
      console.log(`[auth] (solo dev) link de verificación de email para ${params.email}: ${verifyUrl}`);
    }
    return await sendEmailVerificationEmail(params.email, { userName: params.name ?? '', verifyUrl, ttlLabel: '48 horas' });
  } catch (err) {
    console.error('[auth] No se pudo enviar el mail de verificación:', (err as Error).message);
    return false;
  }
}
