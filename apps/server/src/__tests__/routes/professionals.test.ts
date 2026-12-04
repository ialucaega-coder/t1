/**
 * Pruebas de integracion para las rutas de profesionales
 * (`src/routes/professionals.ts`): listado, detalle, disponibilidad, creacion,
 * actualizacion y borrado (con desactivacion si tiene reservas).
 *
 * Se mockea Prisma y se usa el middleware de auth real con JWT firmado.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

vi.mock('../../lib/prisma', () => ({
  prisma: {
    professional: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      aggregate: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    user: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    teamMember: { findFirst: vi.fn() },
    schedule: { findFirst: vi.fn() },
    booking: { findMany: vi.fn() },
    service: { findFirst: vi.fn(), count: vi.fn() },
  },
}));

// Revocación de sesiones: se verifica que el DELETE la pida para la cuenta del profesional.
vi.mock('../../services/auth/revocation', () => ({
  revokeUserSessions: vi.fn(async () => undefined),
  isSessionRevoked: vi.fn(async () => false),
}));

import { prisma } from '../../lib/prisma';
import { revokeUserSessions } from '../../services/auth/revocation';
import { professionalsRouter } from '../../routes/professionals';
import { errorHandler } from '../../middleware/errorHandler';

const JWT_SECRET = process.env.NEXTAUTH_SECRET || 'test-secret';

function signToken(payload: { userId: string; businessId: string; role: 'ADMIN' | 'PROFESSIONAL' | 'CLIENT' }) {
  return jwt.sign(payload, JWT_SECRET);
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/professionals', professionalsRouter);
  app.use(errorHandler);
  return app;
}

const mock = <T extends (...args: never[]) => unknown>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

describe('routes/professionals', () => {
  const app = buildApp();
  const token = signToken({ userId: 'user_1', businessId: 'biz_1', role: 'ADMIN' });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('GET /api/professionals', () => {
    it('devuelve 401 sin token', async () => {
      const res = await request(app).get('/api/professionals');
      expect(res.status).toBe(401);
    });

    it('devuelve la lista de profesionales del negocio', async () => {
      mock(prisma.professional.findMany).mockResolvedValue([{ id: 'p1' }]);

      const res = await request(app).get('/api/professionals').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(prisma.professional.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { businessId: 'biz_1' } })
      );
    });
  });

  describe('GET /api/professionals/:id', () => {
    it('devuelve el detalle del profesional', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1', user: { name: 'Ana' } });

      const res = await request(app).get('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe('p1');
    });

    it('devuelve 404 si el profesional no existe', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue(null);

      const res = await request(app).get('/api/professionals/no-existe').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/professionals/:id/availability', () => {
    it('devuelve 400 si falta el parametro date', async () => {
      const res = await request(app)
        .get('/api/professionals/p1/availability')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(400);
    });

    it('devuelve available:false si no hay horario ese dia', async () => {
      mock(prisma.schedule.findFirst).mockResolvedValue(null);

      const res = await request(app)
        .get('/api/professionals/p1/availability')
        .query({ date: '2026-01-05' })
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ available: false, slots: [] });
    });

    it('calcula slots de 30 min descartando los ya reservados', async () => {
      mock(prisma.schedule.findFirst).mockResolvedValue({
        startTime: '09:00',
        endTime: '10:00',
      });
      mock(prisma.booking.findMany).mockResolvedValue([{ startTime: '09:00', endTime: '09:30' }]);

      const res = await request(app)
        .get('/api/professionals/p1/availability')
        .query({ date: '2026-01-05' })
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.available).toBe(true);
      // 09:00 esta reservado, queda 09:30
      expect(res.body.slots).toEqual(['09:30']);
    });
  });

  describe('GET /api/professionals/:id/availability: alineado con el alta de reservas', () => {
    const get = (query: Record<string, string>) =>
      request(app).get('/api/professionals/p1/availability').query(query).set('Authorization', `Bearer ${token}`);

    beforeEach(() => {
      mock(prisma.schedule.findFirst).mockResolvedValue({ startTime: '09:00', endTime: '11:00' });
      mock(prisma.booking.findMany).mockResolvedValue([]);
    });

    it('cuenta como ocupado todo turno no cancelado (NO_SHOW/COMPLETED también) y filtra por negocio', async () => {
      await get({ date: '2026-01-05' });

      expect(prisma.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            businessId: 'biz_1',
            professionalId: 'p1',
            date: new Date('2026-01-05'),
            status: { notIn: ['CANCELLED'] },
          },
        })
      );
    });

    it('normaliza la fecha: el día de la semana sale de la fecha UTC y la consulta usa el día', async () => {
      // 2026-01-05 es lunes (1). El día no depende de la zona horaria del servidor.
      await get({ date: '2026-01-05T00:30:00.000Z' });

      expect(prisma.schedule.findFirst).toHaveBeenCalledWith({
        where: { professionalId: 'p1', businessId: 'biz_1', dayOfWeek: 1, isActive: true },
      });
      expect(mock(prisma.booking.findMany).mock.calls[0][0].where.date).toEqual(new Date('2026-01-05'));
    });

    it('el domingo es el día 7', async () => {
      await get({ date: '2026-01-04' });
      expect(mock(prisma.schedule.findFirst).mock.calls[0][0].where.dayOfWeek).toBe(7);
    });

    it('devuelve 400 con una fecha inválida', async () => {
      const res = await get({ date: 'no-es-fecha' });
      expect(res.status).toBe(400);
    });

    it('con serviceId descarta las franjas donde no entra el servicio (duración) y las que se pasan del horario', async () => {
      mock(prisma.service.findFirst).mockResolvedValue({ duration: 60 });
      mock(prisma.booking.findMany).mockResolvedValue([{ startTime: '10:00', endTime: '10:30' }]);

      const res = await get({ date: '2026-01-05', serviceId: 'svc_1' });

      expect(res.status).toBe(200);
      expect(prisma.service.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'svc_1', businessId: 'biz_1', deletedAt: null } })
      );
      // 09:00-10:00 entra; 09:30 y 10:00 pisan el turno de 10:00; 10:30-11:30 se pasa del cierre (11:00).
      expect(res.body.slots).toEqual(['09:00']);
    });

    it('sin serviceId mantiene las franjas de 30 min', async () => {
      const res = await get({ date: '2026-01-05' });
      expect(res.body.slots).toEqual(['09:00', '09:30', '10:00', '10:30']);
    });

    it('no ofrece un servicio dado de baja: el lookup excluye deletedAt y devuelve 404', async () => {
      mock(prisma.service.findFirst).mockResolvedValue(null);

      const res = await get({ date: '2026-01-05', serviceId: 'svc_baja' });

      expect(res.status).toBe(404);
      expect(prisma.service.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'svc_baja', businessId: 'biz_1', deletedAt: null } })
      );
    });

    it('devuelve 404 si el serviceId es de otro negocio', async () => {
      mock(prisma.service.findFirst).mockResolvedValue(null);
      const res = await get({ date: '2026-01-05', serviceId: 'svc_ajeno' });
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/professionals', () => {
    const validPayload = { name: 'Ana', email: 'ana@x.com' };

    it('crea un profesional reutilizando el user existente', async () => {
      mock(prisma.user.findFirst).mockResolvedValue({ id: 'u1', email: 'ana@x.com' });
      mock(prisma.professional.aggregate).mockResolvedValue({ _max: { sortOrder: 2 } });
      mock(prisma.professional.create).mockResolvedValue({ id: 'p1', userId: 'u1' });

      const res = await request(app)
        .post('/api/professionals')
        .set('Authorization', `Bearer ${token}`)
        .send(validPayload);

      expect(res.status).toBe(201);
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.professional.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'u1', sortOrder: 3 }) })
      );
    });

    it('crea el user si no existe', async () => {
      mock(prisma.user.findFirst).mockResolvedValue(null);
      mock(prisma.user.create).mockResolvedValue({ id: 'u_new', email: 'ana@x.com' });
      mock(prisma.professional.aggregate).mockResolvedValue({ _max: { sortOrder: null } });
      mock(prisma.professional.create).mockResolvedValue({ id: 'p1', userId: 'u_new' });

      const res = await request(app)
        .post('/api/professionals')
        .set('Authorization', `Bearer ${token}`)
        .send(validPayload);

      expect(res.status).toBe(201);
      expect(prisma.user.create).toHaveBeenCalled();
      // sortOrder arranca en 1 cuando no habia profesionales
      expect(prisma.professional.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ sortOrder: 1 }) })
      );
    });

    it('devuelve 400 con email invalido', async () => {
      const res = await request(app)
        .post('/api/professionals')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Ana', email: 'no-es-email' });

      expect(res.status).toBe(400);
    });

    it('devuelve 400 cuando falta el nombre', async () => {
      const res = await request(app)
        .post('/api/professionals')
        .set('Authorization', `Bearer ${token}`)
        .send({ email: 'ana@x.com' });

      expect(res.status).toBe(400);
    });
  });

  describe('PUT /api/professionals/:id', () => {
    it('actualiza un profesional existente', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1' });
      mock(prisma.professional.update).mockResolvedValue({ id: 'p1', bio: 'Nueva bio' });

      const res = await request(app)
        .put('/api/professionals/p1')
        .set('Authorization', `Bearer ${token}`)
        .send({ bio: 'Nueva bio' });

      expect(res.status).toBe(200);
      expect(res.body.bio).toBe('Nueva bio');
    });

    it('devuelve 404 si el profesional no existe', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue(null);

      const res = await request(app)
        .put('/api/professionals/no-existe')
        .set('Authorization', `Bearer ${token}`)
        .send({ bio: 'x' });

      expect(res.status).toBe(404);
      expect(prisma.professional.update).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/professionals/:id', () => {
    it('elimina un profesional sin reservas', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1', _count: { bookings: 0 } });
      mock(prisma.professional.delete).mockResolvedValue({});

      const res = await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(204);
      expect(prisma.professional.delete).toHaveBeenCalled();
    });

    it('desactiva (no borra) un profesional con reservas', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1', _count: { bookings: 5 } });
      mock(prisma.professional.update).mockResolvedValue({ id: 'p1', isAvailable: false });

      const res = await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/deactivated/);
      expect(prisma.professional.delete).not.toHaveBeenCalled();
      expect(prisma.professional.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { isAvailable: false } })
      );
    });

    it('devuelve 404 si el profesional no existe', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue(null);

      const res = await request(app).delete('/api/professionals/no-existe').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(404);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    const proUser = { id: 'u_pro', role: 'PROFESSIONAL', email: 'pro@x.com', businessId: 'biz_1', isActive: true };

    it('desactiva la cuenta del profesional (sin equipo) y revoca sus sesiones al borrarlo', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1', _count: { bookings: 0 }, user: proUser });
      mock(prisma.teamMember.findFirst).mockResolvedValue(null);
      mock(prisma.professional.delete).mockResolvedValue({});

      const res = await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(204);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'u_pro' }, data: { isActive: false } }),
      );
      expect(revokeUserSessions).toHaveBeenCalledWith('biz_1', 'u_pro');
      expect(prisma.teamMember.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { businessId: 'biz_1', email: 'pro@x.com', status: 'ACTIVE' } }),
      );
    });

    it('también la desactiva cuando el profesional tiene reservas (solo se oculta la ficha)', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1', _count: { bookings: 3 }, user: proUser });
      mock(prisma.teamMember.findFirst).mockResolvedValue(null);
      mock(prisma.professional.update).mockResolvedValue({});

      const res = await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { isActive: false } }));
      expect(revokeUserSessions).toHaveBeenCalledWith('biz_1', 'u_pro');
    });

    it('NO desactiva a un ADMIN que además figuraba como profesional', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({
        id: 'p1', _count: { bookings: 0 }, user: { ...proUser, role: 'ADMIN' },
      });
      mock(prisma.professional.delete).mockResolvedValue({});

      await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(revokeUserSessions).not.toHaveBeenCalled();
    });

    it('NO desactiva a un miembro ACTIVO del equipo (su acceso se maneja desde Equipo)', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1', _count: { bookings: 0 }, user: proUser });
      mock(prisma.teamMember.findFirst).mockResolvedValue({ id: 'm1' });
      mock(prisma.professional.delete).mockResolvedValue({});

      await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(revokeUserSessions).not.toHaveBeenCalled();
    });

    it('no toca una cuenta de OTRO negocio ni una ya desactivada', async () => {
      mock(prisma.professional.findUnique).mockResolvedValueOnce({
        id: 'p1', _count: { bookings: 0 }, user: { ...proUser, businessId: 'biz_otro' },
      });
      mock(prisma.professional.delete).mockResolvedValue({});
      await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      mock(prisma.professional.findUnique).mockResolvedValueOnce({
        id: 'p1', _count: { bookings: 0 }, user: { ...proUser, isActive: false },
      });
      await request(app).delete('/api/professionals/p1').set('Authorization', `Bearer ${token}`);

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(revokeUserSessions).not.toHaveBeenCalled();
    });
  });
});

describe('routes/professionals: permisos, datos públicos y servicios del negocio', () => {
  const app = buildApp();
  const adminToken = signToken({ userId: 'user_1', businessId: 'biz_1', role: 'ADMIN' });
  const profToken = signToken({ userId: 'user_2', businessId: 'biz_1', role: 'PROFESSIONAL' });
  const clientToken = signToken({ userId: 'user_3', businessId: 'biz_1', role: 'CLIENT' });
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeEach(() => {
    vi.clearAllMocks();
    mock(prisma.service.count).mockResolvedValue(0);
  });

  describe('alta, edición y baja: solo ADMIN', () => {
    it('un CLIENT no puede crear un profesional (403, sin crear User ni Professional)', async () => {
      const res = await request(app).post('/api/professionals').set(auth(clientToken)).send({ name: 'Eva', email: 'eva@x.com' });

      expect(res.status).toBe(403);
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.professional.create).not.toHaveBeenCalled();
    });

    it('un PROFESSIONAL tampoco puede crear (403)', async () => {
      const res = await request(app).post('/api/professionals').set(auth(profToken)).send({ name: 'Eva', email: 'eva@x.com' });
      expect(res.status).toBe(403);
    });

    it('un CLIENT no puede editar (403)', async () => {
      const res = await request(app).put('/api/professionals/p1').set(auth(clientToken)).send({ bio: 'x' });

      expect(res.status).toBe(403);
      expect(prisma.professional.update).not.toHaveBeenCalled();
    });

    it('un CLIENT no puede borrar (403)', async () => {
      const res = await request(app).delete('/api/professionals/p1').set(auth(clientToken));

      expect(res.status).toBe(403);
      expect(prisma.professional.delete).not.toHaveBeenCalled();
    });

    it('un ADMIN sí puede editar (200)', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1' });
      mock(prisma.professional.update).mockResolvedValue({ id: 'p1' });

      const res = await request(app).put('/api/professionals/p1').set(auth(adminToken)).send({ bio: 'nueva' });

      expect(res.status).toBe(200);
    });
  });

  describe('listado y ficha: datos sensibles solo para staff', () => {
    it('el listado a un CLIENT no incluye email ni teléfono ni el conteo de reservas', async () => {
      mock(prisma.professional.findMany).mockResolvedValue([]);

      await request(app).get('/api/professionals').set(auth(clientToken));

      const include = mock(prisma.professional.findMany).mock.calls[0][0].include;
      expect(include.user.select).toEqual({ id: true, name: true, avatar: true });
      expect(include._count).toBeUndefined();
    });

    it('el listado a staff sí incluye email y teléfono', async () => {
      mock(prisma.professional.findMany).mockResolvedValue([]);

      await request(app).get('/api/professionals').set(auth(profToken));

      const include = mock(prisma.professional.findMany).mock.calls[0][0].include;
      expect(include.user.select).toMatchObject({ email: true, phone: true });
    });

    it('la ficha a un CLIENT no trae reservas (notas, importes, clientes) ni contacto', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1' });

      const res = await request(app).get('/api/professionals/p1').set(auth(clientToken));

      expect(res.status).toBe(200);
      const include = mock(prisma.professional.findUnique).mock.calls[0][0].include;
      expect(include.bookings).toBeUndefined();
      expect(include.user.select).toEqual({ name: true });
    });

    it('la ficha a staff trae las últimas reservas', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1' });

      await request(app).get('/api/professionals/p1').set(auth(adminToken));

      const include = mock(prisma.professional.findUnique).mock.calls[0][0].include;
      expect(include.bookings).toMatchObject({ take: 10 });
      expect(include.user.select).toMatchObject({ email: true, phone: true });
    });
  });

  describe('serviceIds: tienen que ser del negocio', () => {
    it('el alta rechaza (404) servicios de otro negocio y no crea nada', async () => {
      // Se piden 2 ids pero solo 1 es del negocio.
      mock(prisma.service.count).mockResolvedValue(1);

      const res = await request(app)
        .post('/api/professionals')
        .set(auth(adminToken))
        .send({ name: 'Eva', email: 'eva@x.com', serviceIds: ['svc_1', 'svc_ajeno'] });

      expect(res.status).toBe(404);
      expect(prisma.service.count).toHaveBeenCalledWith({
        where: { id: { in: ['svc_1', 'svc_ajeno'] }, businessId: 'biz_1', deletedAt: null },
      });
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.professional.create).not.toHaveBeenCalled();
    });

    it('el alta con servicios del negocio los conecta', async () => {
      mock(prisma.service.count).mockResolvedValue(2);
      mock(prisma.user.findFirst).mockResolvedValue({ id: 'u1' });
      mock(prisma.professional.aggregate).mockResolvedValue({ _max: { sortOrder: 0 } });
      mock(prisma.professional.create).mockResolvedValue({ id: 'p1' });

      const res = await request(app)
        .post('/api/professionals')
        .set(auth(adminToken))
        .send({ name: 'Eva', email: 'eva@x.com', serviceIds: ['svc_1', 'svc_2'] });

      expect(res.status).toBe(201);
      expect(prisma.professional.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ services: { connect: [{ id: 'svc_1' }, { id: 'svc_2' }] } }) })
      );
    });

    it('la edición rechaza (404) servicios de otro negocio y no hace set', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1' });
      mock(prisma.service.count).mockResolvedValue(0);

      const res = await request(app).put('/api/professionals/p1').set(auth(adminToken)).send({ serviceIds: ['svc_ajeno'] });

      expect(res.status).toBe(404);
      expect(prisma.professional.update).not.toHaveBeenCalled();
    });

    it('serviceIds vacío (desconectar todos) no consulta ni rechaza', async () => {
      mock(prisma.professional.findUnique).mockResolvedValue({ id: 'p1' });
      mock(prisma.professional.update).mockResolvedValue({ id: 'p1' });

      const res = await request(app).put('/api/professionals/p1').set(auth(adminToken)).send({ serviceIds: [] });

      expect(res.status).toBe(200);
      expect(prisma.service.count).not.toHaveBeenCalled();
    });
  });

  describe('topes de tamaño', () => {
    it('rechaza (400) una especialidad de más de 60 caracteres', async () => {
      const res = await request(app)
        .post('/api/professionals')
        .set(auth(adminToken))
        .send({ name: 'Eva', email: 'eva@x.com', specialties: ['x'.repeat(61)] });
      expect(res.status).toBe(400);
    });

    it('rechaza (400) un id de servicio gigante o demasiados serviceIds', async () => {
      const big = await request(app)
        .put('/api/professionals/p1')
        .set(auth(adminToken))
        .send({ serviceIds: ['s'.repeat(65)] });
      const many = await request(app)
        .put('/api/professionals/p1')
        .set(auth(adminToken))
        .send({ serviceIds: Array.from({ length: 101 }, (_, i) => `svc_${i}`) });

      expect(big.status).toBe(400);
      expect(many.status).toBe(400);
    });
  });
});
