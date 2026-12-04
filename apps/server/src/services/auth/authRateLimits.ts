/**
 * Rate limits propios de recuperar contraseña y verificar email. Contador compartido
 * entre instancias (Redis vía lib/sharedState) con fallback en memoria, ventana fija.
 * Mismas reglas que services/team/inviteRateLimit.ts:
 *  - Se omiten en NODE_ENV=test salvo TENANT_RL_FORCE=true, y en desarrollo local.
 *  - El límite por IP usa `req.ip`: detrás de un proxy necesita TRUST_PROXY_HOPS.
 *  - Las claves por email usan el SHA-256 del email (no se guarda PII en Redis).
 */
import { createHash } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { sharedIncr } from '../../lib/sharedState';

function skip(): boolean {
  if (process.env.NODE_ENV === 'test') return process.env.TENANT_RL_FORCE !== 'true';
  return process.env.NODE_ENV === 'development';
}

const ipOf = (req: Request) => req.ip || req.socket.remoteAddress || 'unknown';

/**
 * Suma 1 al contador `name:id` y dice si sigue dentro del cupo. Ante un error del
 * contador deja pasar (fail open), igual que el resto de los límites.
 */
export async function consumeQuota(name: string, id: string, { max, windowMs }: { max: number; windowMs: number }): Promise<boolean> {
  if (skip()) return true;
  try {
    const key = createHash('sha256').update(id).digest('hex');
    const count = await sharedIncr(`${name}:${key}:${Math.floor(Date.now() / windowMs)}`, windowMs);
    return count <= max;
  } catch {
    return true;
  }
}

function build(keyOf: (req: Request) => string | undefined, opts: { name: string; max: number; windowMs: number; message: string }) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const id = keyOf(req);
    if (!id) {
      next();
      return;
    }
    if (!(await consumeQuota(opts.name, id, opts))) {
      res.setHeader('Retry-After', String(Math.ceil(opts.windowMs / 1000)));
      res.status(429).json({ error: opts.message });
      return;
    }
    next();
  };
}

const TOO_MANY = 'Demasiados intentos. Probá de nuevo en unos minutos.';

/** POST /forgot-password: tope por IP (el tope por email va aparte y es silencioso). */
export const forgotPasswordIpLimit = build(ipOf, { name: 'rl:forgot-pwd-ip', max: 5, windowMs: 15 * 60 * 1000, message: TOO_MANY });

/** POST /reset-password: tope por IP. */
export const resetPasswordIpLimit = build(ipOf, { name: 'rl:reset-pwd-ip', max: 10, windowMs: 15 * 60 * 1000, message: TOO_MANY });

/** POST /verify-email: tope por IP. */
export const verifyEmailIpLimit = build(ipOf, { name: 'rl:verify-email-ip', max: 10, windowMs: 15 * 60 * 1000, message: TOO_MANY });

/** POST /resend-verification: tope por usuario (va DESPUÉS de requireAuth). */
export const resendVerificationLimit = build((req) => req.auth?.userId, {
  name: 'rl:resend-verification',
  max: 3,
  windowMs: 60 * 60 * 1000,
  message: 'Ya te mandamos varios mails de verificación. Esperá un rato e intentá de nuevo.',
});
