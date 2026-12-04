/**
 * Recuperación de contraseña por mail (token de un solo uso, 1 h).
 *
 * Flujo:
 *  1. POST /api/auth/forgot-password {email}: la ruta responde SIEMPRE lo mismo y en el
 *     acto; `requestPasswordReset` corre DESPUÉS, sin que la respuesta lo espere (no hay
 *     diferencias de timing entre un email registrado y uno que no).
 *  2. Si el usuario existe, está activo, sin borrado lógico, su negocio no está
 *     suspendido Y es una cuenta del panel (ADMIN o TeamMember ACTIVE del mismo email y
 *     negocio, ver panelAccess.ts), se emite un token (borrando los anteriores) y se
 *     manda el link FRONTEND_URL/restablecer#token=... (token en el fragmento). Los
 *     clientes de reservas públicas o profesionales sin invitación NO reciben nada: si
 *     no, cualquiera podría reservar con su email y "recuperar" una cuenta que nunca tuvo.
 *  3. POST /api/auth/reset-password {token, password}: `consumePasswordReset` revalida
 *     todo y, en UNA transacción, cambia la contraseña, resetea el bloqueo por intentos,
 *     invalida los otros tokens, marca el email como verificado y escribe el corte de
 *     revocación de TODAS las sesiones. NO toca el 2FA.
 *
 * ORDEN DE LOCKS del canje: PASSWORD_RESET_TOKEN → EMAIL_VERIFICATION_TOKEN →
 * EMAIL_VERIFICATION → SESSION_REVOCATION.
 */
import { prisma } from '../../lib/prisma';
import { sendPasswordResetEmail } from '../email';
import { consumeQuota } from './authRateLimits';
import { markEmailVerifiedTx } from './emailVerification';
import { hasPanelAccess } from './panelAccess';
import { revokeUserSessionsTx } from './revocation';
import {
  AuthTokenError,
  buildTokenUrl,
  createSingleUseTokenStore,
  shouldLogDevLinks,
} from './singleUseTokens';

export const PASSWORD_RESET_TOKEN_TYPE = 'PASSWORD_RESET_TOKEN';
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

export const passwordResetTokens = createSingleUseTokenStore({
  type: PASSWORD_RESET_TOKEN_TYPE,
  name: 'Restablecer contraseña',
  icon: 'KeyRound',
  ttlMs: PASSWORD_RESET_TTL_MS,
});

/** Pedidos de reset por email (cuenten o no con cuenta): 3 por hora. */
export const RESET_EMAIL_QUOTA = { max: 3, windowMs: 60 * 60 * 1000 };

export type ResetRequestOutcome = 'sent' | 'mail_failed' | 'no_link' | 'skipped' | 'rate_limited';

/**
 * Procesa un pedido de reset. Nunca lanza (corre desacoplado de la respuesta). El
 * resultado es solo para logs y tests: jamás llega al cliente.
 */
export async function requestPasswordReset(rawEmail: string): Promise<ResetRequestOutcome> {
  try {
    const email = rawEmail.trim().toLowerCase();
    // Tope por email (exista o no): frena que se use el endpoint para bombardear una casilla.
    if (!(await consumeQuota('rl:pwd-reset-email', email, RESET_EMAIL_QUOTA))) return 'rate_limited';

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, role: true, isActive: true, deletedAt: true, businessId: true, business: { select: { isActive: true } } },
    });
    if (!user || !user.isActive || user.deletedAt || user.business?.isActive === false) return 'skipped';
    if (!(await hasPanelAccess(user))) return 'skipped';

    const { token } = await passwordResetTokens.issue({ businessId: user.businessId, userId: user.id, email: user.email });
    const resetUrl = buildTokenUrl('/restablecer', token);
    if (!resetUrl) {
      console.error('[auth] FRONTEND_URL no está configurada: no se puede armar el link para restablecer la contraseña.');
      return 'no_link';
    }
    if (shouldLogDevLinks()) {
      console.log(`[auth] (solo dev) link para restablecer la contraseña de ${user.email}: ${resetUrl}`);
    }
    const ok = await sendPasswordResetEmail(user.email, { resetUrl, ttlLabel: '1 hora' });
    return ok ? 'sent' : 'mail_failed';
  } catch (err) {
    console.error('[auth] No se pudo procesar el pedido de restablecer contraseña:', (err as Error).message);
    return 'skipped';
  }
}

/**
 * Canjea el token y fija la nueva contraseña (ya hasheada con Argon2id por la ruta).
 * Lanza AuthTokenError ante cualquier problema (token inválido/usado/vencido, usuario
 * inactivo o borrado, negocio suspendido): la ruta responde un mensaje genérico.
 */
export interface ConsumedPasswordReset {
  userId: string;
  businessId: string;
  /** Instante (ms) del corte de revocación escrito en la transacción. */
  cutoffMs: number;
  /** Correr DESPUÉS del commit: refresca la caché de revocación y corta los sockets. */
  afterCommit: () => void;
}

export async function consumePasswordReset(params: {
  token: unknown;
  passwordHash: string;
  now?: number;
}): Promise<ConsumedPasswordReset> {
  return passwordResetTokens.consume(
    params.token,
    async (tx, rec) => {
      const user = await tx.user.findUnique({
        where: { id: rec.userId },
        select: { id: true, email: true, role: true, isActive: true, deletedAt: true, businessId: true, business: { select: { isActive: true } } },
      });
      if (
        !user ||
        user.businessId !== rec.businessId ||
        !user.isActive ||
        user.deletedAt ||
        user.business?.isActive === false ||
        (rec.email && user.email.toLowerCase() !== rec.email) ||
        // Se revalida al canjear: entre el pedido y el canje pudieron quitarlo del equipo.
        !(await hasPanelAccess(user, tx))
      ) {
        throw new AuthTokenError('USER_NOT_ALLOWED');
      }
      // Sin tocar twoFactorEnabled/twoFactorSecret: el reset NO desactiva el 2FA.
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: params.passwordHash, failedLogins: 0, lockedUntil: null },
        select: { id: true },
      });
      // Cambiar la contraseña desde el link prueba posesión del email.
      await markEmailVerifiedTx(tx, rec.businessId, user.id);
      // Corte de revocación en la MISMA transacción: si algo falla, no queda una clave
      // cambiada con sesiones viejas vivas. Lock SESSION_REVOCATION al final del orden.
      const cutoffMs = Date.now();
      const afterCommit = await revokeUserSessionsTx(tx, rec.businessId, user.id, cutoffMs);
      return { userId: user.id, businessId: rec.businessId, cutoffMs, afterCommit };
    },
    params.now,
  );
}
