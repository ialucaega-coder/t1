/**
 * Defensa en profundidad del login (`routes/auth.ts`): solo entran con contraseña las
 * cuentas del panel (ADMIN, o CLIENT/PROFESSIONAL con un TeamMember ACTIVE del mismo
 * email y negocio). Los Users que crean las reservas públicas, Telegram, Clientes o
 * Profesionales nunca eligieron una contraseña. Además: PATCH /me al cambiar la clave
 * invalida los links de reset pendientes (B3). Prisma en memoria (helpers/auth-fake-db).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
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
vi.mock('../../services/auth/revocation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/revocation')>();
  return { ...actual, revokeUserSessions: vi.fn(async () => undefined), isSessionRevoked: vi.fn(async () => false) };
});
vi.mock('../../lib/password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/password')>();
  return { ...actual, equalizeVerifyTiming: vi.fn(actual.equalizeVerifyTiming) };
});

import { prisma } from '../../lib/prisma';
import type { AuthFakeDb } from '../helpers/auth-fake-db';
import { authRouter, RESET_GENERIC_ERROR } from '../../routes/auth';
import { errorHandler } from '../../middleware/errorHandler';
import { auditAuthEvent } from '../../middleware/audit';
import { hashPassword, equalizeVerifyTiming } from '../../lib/password';
import { getAuthSecret } from '../../lib/secrets';
import { passwordResetTokens, PASSWORD_RESET_TOKEN_TYPE } from '../../services/auth/passwordReset';
import { cache } from '../../lib/cache';

const db = prisma as unknown as AuthFakeDb;
const auditMock = auditAuthEvent as unknown as ReturnType<typeof vi.fn>;
const equalizeMock = equalizeVerifyTiming as unknown as ReturnType<typeof vi.fn>;
const PASSWORD = 'Clave12345';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return app;
}

const login = (app: express.Express, email: string, password = PASSWORD) =>
  request(app).post('/api/auth/login').send({ email, password });

describe('login: solo cuentas del panel', () => {
  const app = buildApp();
  let hash: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    cache.clear();
    db.reset();
    db.seedBusiness('biz_1');
    db.seedBusiness('biz_2');
    hash ??= await hashPassword(PASSWORD);
  });

  it('el ADMIN (dueño, sin fila de TeamMember) entra', async () => {
    db.seedUser({ email: 'owner@example.com', businessId: 'biz_1', role: 'ADMIN', passwordHash: hash });
    expect((await login(app, 'owner@example.com')).status).toBe(200);
  });

  it('un VIEWER del equipo (User CLIENT + TeamMember ACTIVE) entra', async () => {
    db.seedUser({ email: 'viewer@example.com', businessId: 'biz_1', role: 'CLIENT', passwordHash: hash });
    db.seedMember({ email: 'viewer@example.com', businessId: 'biz_1', role: 'VIEWER', status: 'ACTIVE' });
    const res = await login(app, 'viewer@example.com');
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('CLIENT');
  });

  it('un PROFESSIONAL del equipo entra', async () => {
    db.seedUser({ email: 'pro@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', passwordHash: hash });
    db.seedMember({ email: 'pro@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', status: 'ACTIVE' });
    expect((await login(app, 'pro@example.com')).status).toBe(200);
  });

  it.each([
    ['un CLIENT sin TeamMember (reserva pública / ficha de Clientes) aunque tenga clave', 'CLIENT', null],
    ['un PROFESSIONAL dado de alta desde Profesionales, sin invitación', 'PROFESSIONAL', null],
    ['un CLIENT con la invitación todavía PENDIENTE', 'CLIENT', { businessId: 'biz_1', status: 'PENDING' }],
    ['un CLIENT con TeamMember ACTIVE en OTRO negocio', 'CLIENT', { businessId: 'biz_2', status: 'ACTIVE' }],
  ])('rechaza con 401 genérico: %s', async (_label, role, member) => {
    db.seedUser({ email: 'x@example.com', businessId: 'biz_1', role, passwordHash: hash });
    if (member) db.seedMember({ email: 'x@example.com', ...member });

    const res = await login(app, 'x@example.com');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid credentials' });
    expect(res.body.token).toBeUndefined();
    // Mismo costo de tiempo que una cuenta inexistente.
    expect(equalizeMock).toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(
      'AUTH_LOGIN_FAILURE',
      expect.anything(),
      expect.objectContaining({ metadata: { reason: 'no_panel_access' } }),
    );
  });

  it('la respuesta es idéntica a la de un email inexistente (sin enumerar cuentas)', async () => {
    db.seedUser({ email: 'cliente@example.com', businessId: 'biz_1', role: 'CLIENT', passwordHash: hash });
    const a = await login(app, 'cliente@example.com');
    const b = await login(app, 'nadie@example.com');
    expect([a.status, a.body]).toEqual([b.status, b.body]);
  });

  it('una cuenta sin acceso no suma intentos fallidos (no se puede usar para bloquear)', async () => {
    const u = db.seedUser({ email: 'cliente@example.com', businessId: 'biz_1', role: 'CLIENT', passwordHash: hash });
    await login(app, 'cliente@example.com', 'mala');
    expect(u.failedLogins).toBe(0);
  });

  it('un profesional borrado (User desactivado) no entra aunque siga en el equipo', async () => {
    db.seedUser({ email: 'ex@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', passwordHash: hash, isActive: false });
    db.seedMember({ email: 'ex@example.com', businessId: 'biz_1', role: 'PROFESSIONAL', status: 'ACTIVE' });
    expect((await login(app, 'ex@example.com')).status).toBe(401);
  });
});

describe('PATCH /me al cambiar la contraseña invalida los links de reset pendientes (B3)', () => {
  const app = buildApp();

  it('borra los tokens de reset del usuario y el link viejo deja de servir', async () => {
    db.reset();
    cache.clear();
    db.seedBusiness('biz_1');
    const u = db.seedUser({ email: 'ana@example.com', businessId: 'biz_1', role: 'ADMIN', passwordHash: await hashPassword('ClaveActual1') });
    const { token } = await passwordResetTokens.issue({ businessId: 'biz_1', userId: u.id, email: u.email });
    expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(1);

    const jwtToken = jwt.sign({ userId: u.id, businessId: 'biz_1', role: 'ADMIN' }, getAuthSecret());
    const res = await request(app)
      .patch('/api/auth/me')
      .set('Authorization', `Bearer ${jwtToken}`)
      .send({ currentPassword: 'ClaveActual1', newPassword: 'NuevaClave123' });
    expect(res.status).toBe(200);
    expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(0);

    const reset = await request(app).post('/api/auth/reset-password').send({ token, password: 'OtraClave999' });
    expect(reset.status).toBe(400);
    expect(reset.body).toEqual({ error: RESET_GENERIC_ERROR });
  });

  it('cambiar solo el nombre NO toca los links de reset', async () => {
    db.reset();
    cache.clear();
    db.seedBusiness('biz_1');
    const u = db.seedUser({ email: 'ana@example.com', businessId: 'biz_1', role: 'ADMIN' });
    await passwordResetTokens.issue({ businessId: 'biz_1', userId: u.id, email: u.email });
    const jwtToken = jwt.sign({ userId: u.id, businessId: 'biz_1', role: 'ADMIN' }, getAuthSecret());
    const res = await request(app).patch('/api/auth/me').set('Authorization', `Bearer ${jwtToken}`).send({ name: 'Ana María' });
    expect(res.status).toBe(200);
    expect(db.connectionsOfType(PASSWORD_RESET_TOKEN_TYPE)).toHaveLength(1);
  });
});
