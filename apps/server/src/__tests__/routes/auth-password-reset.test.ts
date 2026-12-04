/**
 * Recuperar contraseña (`routes/auth.ts` + services/auth/passwordReset.ts):
 * POST /api/auth/forgot-password responde SIEMPRE igual y sin esperar el mail;
 * POST /api/auth/reset-password canjea un token de un solo uso (hash, 1 h), cambia la
 * contraseña con la política del registro, revoca TODAS las sesiones, resetea el
 * bloqueo, invalida otros tokens, marca el email verificado y NO toca el 2FA.
 * Prisma en memoria (helpers/auth-fake-db); sanitizeRequest REAL.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../lib/prisma', async () => {
  const { createAuthFakeDb } = await import('../helpers/auth-fake-db');
  return { prisma: createAuthFakeDb() };
});
vi.mock('../../lib/redis', () => ({ getRedis: () => null }));
vi.mock('../../middleware/rateLimit', () => ({
  authRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  apiRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../middleware/audit', () => ({ auditAuthEvent: vi.fn(), recordAuditEvent: vi.fn() }));
vi.mock('../../services/email', () => ({
  sendPasswordResetEmail: vi.fn(async () => true),
  sendEmailVerificationEmail: vi.fn(async () => true),
}));
// revokeUserSessionsTx y getSessionCutoffFresh son REALES (escriben/leen la fila
// SESSION_REVOCATION del fake): el corte se verifica en la base. isSessionRevoked es real.
vi.mock('../../services/auth/revocation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/revocation')>();
  return { ...actual, revokeUserSessions: vi.fn(async () => undefined) };
});

import { prisma } from '../../lib/prisma';
import type { AuthFakeDb } from '../helpers/auth-fake-db';
import { authRouter, FORGOT_PASSWORD_MESSAGE, RESET_GENERIC_ERROR } from '../../routes/auth';
import { errorHandler } from '../../middleware/errorHandler';
import { sanitizeRequest } from '../../middleware/security';
import { sendPasswordResetEmail } from '../../services/email';
import { isSessionRevoked } from '../../services/auth/revocation';
import jwt from 'jsonwebtoken';
import { hashPassword } from '../../lib/password';
import { auditAuthEvent } from '../../middleware/audit';
import { verifyPassword } from '../../lib/password';
import { hashAuthToken } from '../../services/auth/singleUseTokens';
import { passwordResetTokens, PASSWORD_RESET_TOKEN_TYPE } from '../../services/auth/passwordReset';
import { getEmailVerificationStatus, markEmailVerificationPending } from '../../services/auth/emailVerification';
import { waitForBackgroundJobs } from '../../services/auth/backgroundJobs';
import { cache } from '../../lib/cache';

const db = prisma as unknown as AuthFakeDb;
const mailMock = sendPasswordResetEmail as unknown as ReturnType<typeof vi.fn>;
/** Corte de revocación escrito para el usuario (o undefined si no hubo). */
function cutoffOf(userId: string): number | undefined {
  return db.connectionsOfType('SESSION_REVOCATION')[0]?.config?.validFrom?.[userId];
}
const auditMock = auditAuthEvent as unknown as ReturnType<typeof vi.fn>;

const NEW_PASSWORD = 'NuevaClave123';
const HOUR = 60 * 60 * 1000;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(sanitizeRequest);
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return app;
}

function tokenFromLastMail(): string {
  const url = (mailMock.mock.calls.at(-1)![1] as { resetUrl: string }).resetUrl;
  return url.split('#token=')[1];
}

async function forgot(app: express.Express, email: string, ip?: string) {
  const req = request(app).post('/api/auth/forgot-password');
  if (ip) req.set('X-Forwarded-For', ip);
  const res = await req.send({ email });
  await waitForBackgroundJobs();
  return res;
}

const SAVED_ENV = { ...process.env };

describe('recuperar contraseña', () => {
  const app = buildApp();
  let user: Record<string, any>;

  beforeEach(() => {
    vi.clearAllMocks();
    cache.clear();
    db.reset();
    db.seedBusiness('biz_1');
    user = db.seedUser({ email: 'ana@example.com', businessId: 'biz_1' });
    process.env.FRONTEND_URL = 'https://panel.test.example';
    mailMock.mockResolvedValue(true);
  });

  afterEach(() => {
    process.env = { ...SAVED_ENV };
  });

  describe('POST /api/auth/forgot-password', () => {
    it('manda el link con el token en el fragmento de FRONTEND_URL y guarda solo el hash', async () => {
      const res = await forgot(app, 'Ana@Example.com');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
      expect(mailMock).toHaveBeenCalledTimes(1);
      const [to, data] = mailMock.mock.calls[0];
      expect(to).toBe('ana@example.com');
      expect(data.resetUrl).toMatch(/^https:\/\/panel\.test\.example\/restablecer#token=[A-Za-z0-9_-]{43}$/);
      expect(data.resetUrl).not.toContain('?');

      const token = tokenFromLastMail();
      const rows = db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ businessId: 'biz_1', isActive: false });
      expect(rows[0].config.tokenHash).toBe(hashAuthToken(token));
      expect(rows[0].config.expiresAt).toBeGreaterThan(Date.now() + 0.9 * HOUR);
      expect(rows[0].config.expiresAt).toBeLessThanOrEqual(Date.now() + HOUR);
      // El token en claro no está en la base ni en la respuesta ni en la auditoría.
      expect(db.dump()).not.toContain(token);
      expect(JSON.stringify(res.body)).not.toContain(token);
      expect(JSON.stringify(auditMock.mock.calls.map((c) => [c[0], c[2]]))).not.toContain(token);
    });

    it('responde EXACTAMENTE igual para un email inexistente, una cuenta inactiva, borrada o de un negocio suspendido (y no manda nada)', async () => {
      db.seedUser({ email: 'inactiva@example.com', businessId: 'biz_1', isActive: false });
      db.seedUser({ email: 'borrada@example.com', businessId: 'biz_1', deletedAt: new Date() });
      db.seedBusiness('biz_susp', { isActive: false });
      db.seedUser({ email: 'suspendida@example.com', businessId: 'biz_susp' });

      const ok = await forgot(app, 'ana@example.com');
      mailMock.mockClear();
      for (const email of ['nadie@example.com', 'inactiva@example.com', 'borrada@example.com', 'suspendida@example.com']) {
        const res = await forgot(app, email);
        expect(res.status).toBe(ok.status);
        expect(res.body).toEqual(ok.body);
        expect(Object.keys(res.headers).sort()).toEqual(Object.keys(ok.headers).sort());
      }
      expect(mailMock).not.toHaveBeenCalled();
      // Solo el token de la cuenta válida.
      expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(1);
    });

    it('no espera el envío del mail para responder (un proveedor colgado no demora la respuesta)', async () => {
      let release!: (v: boolean) => void;
      mailMock.mockImplementation(() => new Promise<boolean>((r) => { release = r; }));

      const res = await request(app).post('/api/auth/forgot-password').send({ email: 'ana@example.com' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });

      await vi.waitFor(() => expect(mailMock).toHaveBeenCalled());
      release(true);
      await waitForBackgroundJobs();
    });

    it('un error de la base al buscar al usuario no cambia la respuesta (ni tumba el proceso)', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      db.user.findUnique.mockRejectedValueOnce(new Error('db caída'));
      const res = await forgot(app, 'ana@example.com');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
      expect(mailMock).not.toHaveBeenCalled();
      err.mockRestore();
    });

    it('si el mail falla igual responde lo mismo', async () => {
      mailMock.mockResolvedValue(false);
      const res = await forgot(app, 'ana@example.com');
      expect(res.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    });

    it('un email con formato inválido es 400 de validación (no depende de que exista)', async () => {
      const res = await forgot(app, 'no-es-un-email');
      expect(res.status).toBe(400);
      expect(mailMock).not.toHaveBeenCalled();
    });

    it('en producción sin FRONTEND_URL no manda un link roto', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      delete process.env.FRONTEND_URL;
      process.env.NODE_ENV = 'production';
      const res = await forgot(app, 'ana@example.com');
      expect(res.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
      expect(mailMock).not.toHaveBeenCalled();
      err.mockRestore();
    });

    it('pedir un link nuevo invalida el anterior', async () => {
      await forgot(app, 'ana@example.com');
      const first = tokenFromLastMail();
      await forgot(app, 'ana@example.com');
      const second = tokenFromLastMail();
      expect(first).not.toBe(second);
      expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(1);

      const old = await request(app).post('/api/auth/reset-password').send({ token: first, password: NEW_PASSWORD });
      expect(old.status).toBe(400);
      expect(old.body).toEqual({ error: RESET_GENERIC_ERROR });
      const fresh = await request(app).post('/api/auth/reset-password').send({ token: second, password: NEW_PASSWORD });
      expect(fresh.status).toBe(200);
    });

    describe('rate limit propio', () => {
      beforeEach(() => {
        process.env.TENANT_RL_FORCE = 'true';
      });

      it('por email: pasado el tope responde IGUAL pero no manda más mails', async () => {
        const bodies: unknown[] = [];
        for (let i = 0; i < 5; i++) {
          // IPs distintas para que no corte el límite por IP.
          const res = await forgot(app, 'ana@example.com', `10.0.0.${i}`);
          expect(res.status).toBe(200);
          bodies.push(res.body);
        }
        expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
        expect(mailMock).toHaveBeenCalledTimes(3);
      });

      it('por IP: 429 pasado el tope, aunque cambie el email', async () => {
        const app2 = express();
        app2.set('trust proxy', 1);
        app2.use(express.json());
        app2.use('/api/auth', authRouter);
        const statuses: number[] = [];
        for (let i = 0; i < 6; i++) {
          const res = await request(app2)
            .post('/api/auth/forgot-password')
            .set('X-Forwarded-For', '203.0.113.9')
            .send({ email: `x${i}@example.com` });
          statuses.push(res.status);
        }
        await waitForBackgroundJobs();
        expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
        expect(statuses[5]).toBe(429);
      });
    });

    it('el link solo se loguea en desarrollo con DEV_LOG_INVITE_LINKS=1', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await forgot(app, 'ana@example.com');
      expect(JSON.stringify(log.mock.calls)).not.toContain('#token=');

      process.env.NODE_ENV = 'development';
      await forgot(app, 'ana@example.com');
      expect(JSON.stringify(log.mock.calls)).not.toContain('#token=');

      process.env.DEV_LOG_INVITE_LINKS = '1';
      await forgot(app, 'ana@example.com');
      expect(JSON.stringify(log.mock.calls)).toContain(tokenFromLastMail());
      log.mockRestore();
    });
  });

  describe('POST /api/auth/reset-password', () => {
    async function freshToken() {
      await forgot(app, 'ana@example.com');
      return tokenFromLastMail();
    }

    it('cambia la contraseña, resetea el bloqueo, revoca TODAS las sesiones y no inicia sesión', async () => {
      Object.assign(user, { failedLogins: 5, lockedUntil: new Date(Date.now() + 10 * 60_000) });
      const token = await freshToken();

      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.token).toBeUndefined();
      expect((await verifyPassword(NEW_PASSWORD, user.passwordHash)).valid).toBe(true);
      expect(user.passwordHash).toMatch(/^\$argon2id\$/);
      expect(user.failedLogins).toBe(0);
      expect(user.lockedUntil).toBeNull();
      // Corte de revocación = ahora, escrito en la base (misma transacción del canje).
      const cutoff = cutoffOf(user.id)!;
      expect(cutoff).toBeGreaterThan(Date.now() - 10_000);
      expect(cutoff).toBeLessThanOrEqual(Date.now());
      // Una sesión emitida antes del reset queda revocada.
      expect(await isSessionRevoked('biz_1', user.id, Math.floor(cutoff / 1000) - 5)).toBe(true);
      expect(String(res.headers['set-cookie'] ?? '')).not.toMatch(/session_token=[^;]+\S/);
      expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(0);
      expect(auditMock).toHaveBeenCalledWith('AUTH_PASSWORD_RESET', expect.anything(), expect.objectContaining({ userId: user.id }));
    });

    it('NO desactiva el 2FA', async () => {
      Object.assign(user, { twoFactorEnabled: true, twoFactorSecret: 'secreto-cifrado' });
      const token = await freshToken();
      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(res.status).toBe(200);
      expect(user.twoFactorEnabled).toBe(true);
      expect(user.twoFactorSecret).toBe('secreto-cifrado');
    });

    it('marca el email como verificado (probó posesión)', async () => {
      await markEmailVerificationPending('biz_1', user.id);
      const token = await freshToken();
      await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(await getEmailVerificationStatus('biz_1', user.id)).toBe('verified');
    });

    it('el token es de un solo uso: el reuso falla con el mensaje genérico', async () => {
      const token = await freshToken();
      expect((await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD })).status).toBe(200);
      const hashAfter = user.passwordHash;

      const again = await request(app).post('/api/auth/reset-password').send({ token, password: 'OtraClave999' });
      expect(again.status).toBe(400);
      expect(again.body).toEqual({ error: RESET_GENERIC_ERROR });
      expect(user.passwordHash).toBe(hashAfter);
    });

    it('invalida los otros tokens pendientes del usuario al usarse uno', async () => {
      const token = await freshToken();
      // Una segunda fila del mismo usuario (p. ej. carrera entre dos pedidos).
      db.state.connections.push({
        id: 'conn_extra',
        type: PASSWORD_RESET_TOKEN_TYPE,
        businessId: 'biz_1',
        isActive: false,
        config: { userId: user.id, tokenHash: hashAuthToken('x'.repeat(43)), expiresAt: Date.now() + HOUR, createdAt: '' },
      });
      await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(0);
      const other = await request(app).post('/api/auth/reset-password').send({ token: 'x'.repeat(43), password: NEW_PASSWORD });
      expect(other.status).toBe(400);
    });

    it('un token vencido (más de 1 h) falla con el mensaje genérico y no cambia nada', async () => {
      const { token } = await passwordResetTokens.issue({ businessId: 'biz_1', userId: user.id, email: user.email, now: Date.now() - HOUR - 1000 });
      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: RESET_GENERIC_ERROR });
      expect(user.passwordHash).toBe('hash-viejo');
      expect(cutoffOf(user.id)).toBeUndefined();
    });

    it.each([
      ['inactiva', { isActive: false }],
      ['con borrado lógico', { deletedAt: new Date() }],
    ])('una cuenta %s no puede restablecer (aunque el token sea válido)', async (_label, patch) => {
      const token = await freshToken();
      Object.assign(user, patch);
      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: RESET_GENERIC_ERROR });
      expect(user.passwordHash).toBe('hash-viejo');
      expect(cutoffOf(user.id)).toBeUndefined();
    });

    it('un negocio suspendido no puede restablecer', async () => {
      const token = await freshToken();
      db.state.businesses.find((b: any) => b.id === 'biz_1').isActive = false;
      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(res.status).toBe(400);
      expect(user.passwordHash).toBe('hash-viejo');
    });

    it('si el email de la cuenta cambió después de pedir el link, el link ya no sirve', async () => {
      const token = await freshToken();
      user.email = 'otra@example.com';
      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(res.status).toBe(400);
    });

    it('una contraseña débil es 400 de validación y NO quema el token', async () => {
      const token = await freshToken();
      const weak = await request(app).post('/api/auth/reset-password').send({ token, password: 'abcdefgh' });
      expect(weak.status).toBe(400);
      expect(weak.body.error).toBe('Validation failed');
      const tooLong = await request(app).post('/api/auth/reset-password').send({ token, password: 'Aa1' + 'x'.repeat(126) });
      expect(tooLong.status).toBe(400);
      expect(user.passwordHash).toBe('hash-viejo');

      const ok = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(ok.status).toBe(200);
    });

    it('tokens basura, de otro largo o inventados: mismo error genérico y sin gastar un hash', async () => {
      for (const token of ['x', 'a'.repeat(43), '../../etc/passwd', '<script>alert(1)</script>']) {
        const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: RESET_GENERIC_ERROR });
      }
      const huge = await request(app).post('/api/auth/reset-password').send({ token: 'a'.repeat(201), password: NEW_PASSWORD });
      expect(huge.status).toBe(400);
      expect(user.passwordHash).toBe('hash-viejo');
    });

    it('el saneo anti-XSS NO altera la contraseña ni el token (password/token excluidos)', async () => {
      const token = await freshToken();
      const tricky = 'Clave1<b>x</b>onclick=javascript:data:text/html';
      const res = await request(app).post('/api/auth/reset-password').send({ token, password: tricky });
      expect(res.status).toBe(200);
      expect((await verifyPassword(tricky, user.passwordHash)).valid).toBe(true);
    });

    it('dos canjes simultáneos del mismo token: solo uno gana', async () => {
      const token = await freshToken();
      const [a, b] = await Promise.all([
        request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
        request(app).post('/api/auth/reset-password').send({ token, password: 'OtraClave999' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 400]);
      expect(cutoffOf(user.id)).toBeDefined();
      expect(auditMock.mock.calls.filter((c) => c[0] === 'AUTH_PASSWORD_RESET')).toHaveLength(1);
    });
  });

  describe('solo cuentas del panel (A1)', () => {
    async function resetWith(token: string) {
      return request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
    }

    it('reserva anónima (User CLIENT con passwordHash vacío) + "olvidé mi clave": sin mail, sin token y con la misma respuesta', async () => {
      const booker = db.seedUser({ email: 'atacante@example.com', businessId: 'biz_1', role: 'CLIENT', passwordHash: '' });
      const res = await forgot(app, 'atacante@example.com');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
      expect(mailMock).not.toHaveBeenCalled();
      expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(0);

      // Aun con un token emitido a mano (p. ej. filtrado de otra forma), el canje lo rechaza.
      const { token } = await passwordResetTokens.issue({ businessId: 'biz_1', userId: booker.id, email: booker.email });
      const r = await resetWith(token);
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: RESET_GENERIC_ERROR });
      expect(booker.passwordHash).toBe('');
    });

    it('un profesional dado de alta desde Profesionales (sin invitación al equipo) no recibe link', async () => {
      db.seedUser({ email: 'pro@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', passwordHash: '' });
      await forgot(app, 'pro@example.com');
      expect(mailMock).not.toHaveBeenCalled();
    });

    it('un profesional borrado (cuenta desactivada) no recibe link aunque fuera del equipo', async () => {
      db.seedUser({ email: 'ex@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', isActive: false });
      db.seedMember({ email: 'ex@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', status: 'ACTIVE' });
      await forgot(app, 'ex@example.com');
      expect(mailMock).not.toHaveBeenCalled();
    });

    it('una invitación PENDIENTE o un miembro de OTRO negocio no habilitan el reset', async () => {
      db.seedBusiness('biz_2');
      db.seedUser({ email: 'pend@example.com', businessId: 'biz_1', role: 'CLIENT' });
      db.seedMember({ email: 'pend@example.com', businessId: 'biz_1', status: 'PENDING' });
      db.seedUser({ email: 'otro@example.com', businessId: 'biz_1', role: 'CLIENT' });
      db.seedMember({ email: 'otro@example.com', businessId: 'biz_2', status: 'ACTIVE' });
      await forgot(app, 'pend@example.com');
      await forgot(app, 'otro@example.com');
      expect(mailMock).not.toHaveBeenCalled();
    });

    it('un VIEWER del equipo (User CLIENT con TeamMember ACTIVE) SÍ puede restablecer y después entrar', async () => {
      const viewer = db.seedUser({ email: 'viewer@example.com', businessId: 'biz_1', role: 'CLIENT' });
      db.seedMember({ email: 'viewer@example.com', businessId: 'biz_1', role: 'VIEWER', status: 'ACTIVE' });
      await forgot(app, 'viewer@example.com');
      expect(mailMock).toHaveBeenCalledTimes(1);
      const r = await resetWith(tokenFromLastMail());
      expect(r.status).toBe(200);

      const login = await request(app).post('/api/auth/login').send({ email: 'viewer@example.com', password: NEW_PASSWORD });
      expect(login.status).toBe(200);
      expect(login.body.user).toMatchObject({ id: viewer.id, role: 'CLIENT' });
    });

    it('si lo quitan del equipo entre el pedido y el canje, el link ya no sirve', async () => {
      db.seedUser({ email: 'pro2@example.com', businessId: 'biz_1', role: 'PROFESSIONAL' });
      const member = db.seedMember({ email: 'pro2@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', status: 'ACTIVE' });
      await forgot(app, 'pro2@example.com');
      const token = tokenFromLastMail();
      db.state.teamMembers = db.state.teamMembers.filter((m: any) => m.id !== member.id);
      expect((await resetWith(token)).status).toBe(400);
    });
  });

  describe('revocación atómica (M1) y login en el mismo segundo (B2)', () => {
    it('si no se puede escribir el corte de revocación, NO cambia la clave, no quema el token y se audita', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      await forgot(app, 'ana@example.com');
      const token = tokenFromLastMail();
      const realUpdate = db.connection.update.getMockImplementation()!;
      db.connection.update.mockImplementation(async (args: any) => {
        const row = db.state.connections.find((c: any) => c.id === args.where.id);
        if (row?.type === 'SESSION_REVOCATION') throw new Error('db caída');
        return realUpdate(args);
      });

      const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      db.connection.update.mockImplementation(realUpdate);
      expect(res.status).toBe(500);
      // La transacción se revirtió entera (el fake restaura el estado como la base).
      expect(db.state.users.find((u: any) => u.id === user.id).passwordHash).toBe('hash-viejo');
      expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(1);
      expect(cutoffOf(user.id)).toBeUndefined();
      expect(auditMock).toHaveBeenCalledWith('AUTH_PASSWORD_RESET_REJECTED', expect.anything(), expect.objectContaining({ metadata: { reason: 'error' } }));

      const retry = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      expect(retry.status).toBe(200);
      expect(cutoffOf(user.id)).toBeDefined();
      err.mockRestore();
    });

    it('un login con la clave nueva en el MISMO segundo del reset no queda revocado', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_900_000_000_300);
      await forgot(app, 'ana@example.com');
      await request(app).post('/api/auth/reset-password').send({ token: tokenFromLastMail(), password: NEW_PASSWORD });
      const cutoff = cutoffOf(user.id)!;
      expect(Math.floor(cutoff / 1000)).toBe(1_900_000_000);

      vi.setSystemTime(1_900_000_000_700); // mismo segundo
      const login = await request(app).post('/api/auth/login').send({ email: 'ana@example.com', password: NEW_PASSWORD });
      expect(login.status).toBe(200);
      const { iat } = jwt.decode(login.body.token) as { iat: number };
      expect(iat).toBe(1_900_000_001);
      expect(await isSessionRevoked('biz_1', user.id, iat)).toBe(false);
    });

    it('un login con la clave VIEJA que corre en paralelo con el reset no se "salva" con el ajuste de 1 s', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_900_000_000_300);
      user.passwordHash = await hashPassword('ViejaClave1');
      const stale = { ...user, business: { ...db.state.businesses[0] } };
      await forgot(app, 'ana@example.com');
      await request(app).post('/api/auth/reset-password').send({ token: tokenFromLastMail(), password: NEW_PASSWORD });

      // El login leyó la fila ANTES del commit del reset (hash viejo) y verifica después.
      db.user.findUnique.mockImplementationOnce(async () => stale);
      vi.setSystemTime(1_900_000_000_800);
      const login = await request(app).post('/api/auth/login').send({ email: 'ana@example.com', password: 'ViejaClave1' });
      expect(login.status).toBe(401);
      expect(login.body.token).toBeUndefined();
    });
  });
});
