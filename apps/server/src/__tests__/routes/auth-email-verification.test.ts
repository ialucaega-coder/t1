/**
 * Verificación de email NO bloqueante (`routes/auth.ts` + services/auth/emailVerification.ts):
 * el registro deja al usuario "pendiente" y manda el link (sin fallar si el mail falla),
 * /me expone emailVerificationPending (false para cuentas previas, sin registro),
 * /verify-email canjea un token de un uso (48 h) y /resend-verification (autenticado,
 * con tope) emite uno nuevo. Prisma en memoria (helpers/auth-fake-db).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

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
vi.mock('../../services/auth/revocation', () => ({
  revokeUserSessions: vi.fn(async () => undefined),
  isSessionRevoked: vi.fn(async () => false),
}));

import { prisma } from '../../lib/prisma';
import type { AuthFakeDb } from '../helpers/auth-fake-db';
import { authRouter, VERIFY_EMAIL_GENERIC_ERROR } from '../../routes/auth';
import { errorHandler } from '../../middleware/errorHandler';
import { sanitizeRequest } from '../../middleware/security';
import { sendEmailVerificationEmail } from '../../services/email';
import { getAuthSecret } from '../../lib/secrets';
import { hashAuthToken } from '../../services/auth/singleUseTokens';
import {
  emailVerificationTokens,
  EMAIL_VERIFICATION_TOKEN_TYPE,
  EMAIL_VERIFICATION_TTL_MS,
  getEmailVerificationStatus,
  markEmailVerificationPending,
} from '../../services/auth/emailVerification';
import { waitForBackgroundJobs } from '../../services/auth/backgroundJobs';
import { cache } from '../../lib/cache';

const db = prisma as unknown as AuthFakeDb;
const mailMock = sendEmailVerificationEmail as unknown as ReturnType<typeof vi.fn>;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(sanitizeRequest);
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return app;
}

const bearer = (u: { id: string; businessId: string; role?: string }) => ({
  Authorization: `Bearer ${jwt.sign({ userId: u.id, businessId: u.businessId, role: u.role ?? 'ADMIN' }, getAuthSecret())}`,
});

function tokenFromLastMail(): string {
  const url = (mailMock.mock.calls.at(-1)![1] as { verifyUrl: string }).verifyUrl;
  return url.split('#token=')[1];
}

async function register(app: express.Express, email = 'nuevo@example.com') {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, password: 'Clave12345', name: 'Nuevo Usuario', businessName: 'Mi Negocio' });
  await waitForBackgroundJobs();
  return res;
}

const SAVED_ENV = { ...process.env };

describe('verificación de email', () => {
  const app = buildApp();

  beforeEach(() => {
    vi.clearAllMocks();
    cache.clear();
    db.reset();
    process.env.FRONTEND_URL = 'https://panel.test.example';
    mailMock.mockResolvedValue(true);
  });

  afterEach(() => {
    process.env = { ...SAVED_ENV };
  });

  describe('al registrarse', () => {
    it('queda pendiente y recibe el link FRONTEND_URL/verificar-email#token=... (solo el hash en la base)', async () => {
      const res = await register(app);
      expect(res.status).toBe(201);
      expect(res.body.emailVerificationPending).toBe(true);

      const userId = res.body.user.id;
      const businessId = res.body.business.id;
      expect(await getEmailVerificationStatus(businessId, userId)).toBe('pending');

      expect(mailMock).toHaveBeenCalledTimes(1);
      const [to, data] = mailMock.mock.calls[0];
      expect(to).toBe('nuevo@example.com');
      expect(data.verifyUrl).toMatch(/^https:\/\/panel\.test\.example\/verificar-email#token=[A-Za-z0-9_-]{43}$/);
      const token = tokenFromLastMail();
      const rows = db.connectionsOfType(EMAIL_VERIFICATION_TOKEN_TYPE);
      expect(rows).toHaveLength(1);
      expect(rows[0].config.tokenHash).toBe(hashAuthToken(token));
      expect(rows[0].config.expiresAt).toBeGreaterThan(Date.now() + EMAIL_VERIFICATION_TTL_MS - 60_000);
      expect(rows[0].isActive).toBe(false);
      expect(db.dump()).not.toContain(token);
    });

    it('si el mail falla (o lanza) el registro NO falla', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      mailMock.mockRejectedValue(new Error('Resend caído'));
      const res = await register(app);
      expect(res.status).toBe(201);
      expect(res.body.token).toBeTruthy();
      err.mockRestore();
    });

    it('si no se puede guardar el estado pendiente, el registro igual sale (sin aviso ni mail)', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const original = db.$transaction.getMockImplementation();
      db.$transaction.mockImplementationOnce(async () => {
        throw new Error('db');
      });
      const res = await register(app);
      expect(res.status).toBe(201);
      expect(res.body.emailVerificationPending).toBe(false);
      expect(mailMock).not.toHaveBeenCalled();
      db.$transaction.mockImplementation(original!);
      err.mockRestore();
    });
  });

  describe('GET /api/auth/me', () => {
    it('true para quien se registró y todavía no verificó', async () => {
      const reg = await register(app);
      const me = await request(app).get('/api/auth/me').set(bearer({ id: reg.body.user.id, businessId: reg.body.business.id }));
      expect(me.status).toBe(200);
      expect(me.body.emailVerificationPending).toBe(true);
    });

    it('false para una cuenta previa sin registro (sin exigencia: no ve el aviso)', async () => {
      db.seedBusiness('biz_old');
      const legacy = db.seedUser({ email: 'vieja@example.com', businessId: 'biz_old' });
      const me = await request(app).get('/api/auth/me').set(bearer(legacy as any));
      expect(me.status).toBe(200);
      expect(me.body.emailVerificationPending).toBe(false);
    });

    it('un error al leer el estado no rompe /me (devuelve false)', async () => {
      const reg = await register(app);
      db.connection.findFirst.mockRejectedValueOnce(new Error('db'));
      const me = await request(app).get('/api/auth/me').set(bearer({ id: reg.body.user.id, businessId: reg.body.business.id }));
      expect(me.status).toBe(200);
      expect(me.body.emailVerificationPending).toBe(false);
    });
  });

  describe('POST /api/auth/verify-email', () => {
    it('verifica, quema el token y el aviso desaparece', async () => {
      const reg = await register(app);
      const token = tokenFromLastMail();

      const res = await request(app).post('/api/auth/verify-email').send({ token });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ verified: true });
      expect(await getEmailVerificationStatus(reg.body.business.id, reg.body.user.id)).toBe('verified');
      expect(db.connectionsOfType(EMAIL_VERIFICATION_TOKEN_TYPE)).toHaveLength(0);

      const me = await request(app).get('/api/auth/me').set(bearer({ id: reg.body.user.id, businessId: reg.body.business.id }));
      expect(me.body.emailVerificationPending).toBe(false);
    });

    it('no requiere sesión (el link se puede abrir en otro navegador)', async () => {
      await register(app);
      const res = await request(app).post('/api/auth/verify-email').send({ token: tokenFromLastMail() });
      expect(res.status).toBe(200);
    });

    it('reusar el token falla con el error genérico', async () => {
      await register(app);
      const token = tokenFromLastMail();
      await request(app).post('/api/auth/verify-email').send({ token });
      const again = await request(app).post('/api/auth/verify-email').send({ token });
      expect(again.status).toBe(400);
      expect(again.body).toEqual({ error: VERIFY_EMAIL_GENERIC_ERROR });
    });

    it('un token vencido (más de 48 h) falla y el usuario sigue pendiente', async () => {
      const reg = await register(app);
      const { token } = await emailVerificationTokens.issue({
        businessId: reg.body.business.id,
        userId: reg.body.user.id,
        email: 'nuevo@example.com',
        now: Date.now() - EMAIL_VERIFICATION_TTL_MS - 1000,
      });
      const res = await request(app).post('/api/auth/verify-email').send({ token });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: VERIFY_EMAIL_GENERIC_ERROR });
      expect(await getEmailVerificationStatus(reg.body.business.id, reg.body.user.id)).toBe('pending');
    });

    it('tokens inventados o con otro formato: mismo error genérico', async () => {
      for (const token of ['x', 'a'.repeat(43), '<img src=x onerror=alert(1)>']) {
        const res = await request(app).post('/api/auth/verify-email').send({ token });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: VERIFY_EMAIL_GENERIC_ERROR });
      }
      expect((await request(app).post('/api/auth/verify-email').send({ token: 'a'.repeat(201) })).status).toBe(400);
      expect((await request(app).post('/api/auth/verify-email').send({})).status).toBe(400);
    });

    it('una cuenta dada de baja no se puede verificar', async () => {
      const reg = await register(app);
      const token = tokenFromLastMail();
      db.state.users.find((u: any) => u.id === reg.body.user.id).isActive = false;
      const res = await request(app).post('/api/auth/verify-email').send({ token });
      expect(res.status).toBe(400);
      expect(await getEmailVerificationStatus(reg.body.business.id, reg.body.user.id)).toBe('pending');
    });
  });

  describe('POST /api/auth/resend-verification', () => {
    it('exige sesión', async () => {
      const res = await request(app).post('/api/auth/resend-verification').send({});
      expect(res.status).toBe(401);
      expect(mailMock).not.toHaveBeenCalled();
    });

    it('emite un link nuevo e invalida el anterior', async () => {
      const reg = await register(app);
      const first = tokenFromLastMail();
      const res = await request(app)
        .post('/api/auth/resend-verification')
        .set(bearer({ id: reg.body.user.id, businessId: reg.body.business.id }))
        .send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ emailVerificationPending: true, sent: true });
      const second = tokenFromLastMail();
      expect(second).not.toBe(first);
      expect(db.connectionsOfType(EMAIL_VERIFICATION_TOKEN_TYPE)).toHaveLength(1);

      expect((await request(app).post('/api/auth/verify-email').send({ token: first })).status).toBe(400);
      expect((await request(app).post('/api/auth/verify-email').send({ token: second })).status).toBe(200);
    });

    it('si el mail no sale lo dice (sent: false) sin romper', async () => {
      const reg = await register(app);
      mailMock.mockResolvedValue(false);
      const res = await request(app)
        .post('/api/auth/resend-verification')
        .set(bearer({ id: reg.body.user.id, businessId: reg.body.business.id }))
        .send({});
      expect(res.status).toBe(200);
      expect(res.body.sent).toBe(false);
    });

    it('a una cuenta previa (sin exigencia) o ya verificada no le manda nada', async () => {
      db.seedBusiness('biz_old');
      const legacy = db.seedUser({ email: 'vieja@example.com', businessId: 'biz_old' });
      const res = await request(app).post('/api/auth/resend-verification').set(bearer(legacy as any)).send({});
      expect(res.body).toEqual({ emailVerificationPending: false, sent: false });
      expect(mailMock).not.toHaveBeenCalled();
      expect(db.connectionsOfType(EMAIL_VERIFICATION_TOKEN_TYPE)).toHaveLength(0);
    });

    it('tope por usuario: 429 pasado el límite', async () => {
      db.seedBusiness('biz_1');
      const u = db.seedUser({ email: 'ana@example.com', businessId: 'biz_1' });
      await markEmailVerificationPending('biz_1', u.id);
      process.env.TENANT_RL_FORCE = 'true';
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        statuses.push((await request(app).post('/api/auth/resend-verification').set(bearer(u as any)).send({})).status);
      }
      expect(statuses).toEqual([200, 200, 200, 429]);
      expect(mailMock).toHaveBeenCalledTimes(3);
    });
  });

  it('las filas nuevas son ocultas (isActive=false) y no guardan el token en claro', async () => {
    await register(app);
    const token = tokenFromLastMail();
    for (const c of db.state.connections) expect(c.isActive).toBe(false);
    expect(db.dump()).not.toContain(token);
  });
});
