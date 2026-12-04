/**
 * Prisma en memoria para los tests de recuperar contraseña y verificar email.
 *
 * Soporta lo que usan services/auth/{singleUseTokens,passwordReset,emailVerification}.ts
 * y routes/auth.ts (register, /me): filtros JSON `config: { path: [k], equals }`,
 * `deleteMany`, `select`/`include` anidados de `business`. `$transaction` toma una foto
 * del estado y la RESTAURA si el callback lanza (atomicidad real: un canje que falla no
 * quema el token ni deja la contraseña a medias). Los JSON se serializan al escribir.
 */
import { vi } from 'vitest';

type Row = Record<string, any>;

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${++seq}`;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'config' && cond && typeof cond === 'object' && Array.isArray(cond.path)) {
      let v: any = row.config;
      for (const p of cond.path) v = v && typeof v === 'object' ? v[p] : undefined;
      return v === cond.equals;
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('not' in cond) return row[key] !== cond.not;
      if ('in' in cond) return cond.in.includes(row[key]);
      return true;
    }
    return row[key] === cond;
  });
}

export function createAuthFakeDb() {
  const state = {
    connections: [] as Row[],
    users: [] as Row[],
    businesses: [] as Row[],
    teamMembers: [] as Row[],
  };
  let txQueue: Promise<void> = Promise.resolve();
  const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

  function shapeUser(row: Row | undefined, args: Row = {}): Row | null {
    if (!row) return null;
    const biz = state.businesses.find((b) => b.id === row.businessId);
    if (args.select) {
      const out: Row = {};
      for (const [k, v] of Object.entries(args.select)) {
        if (!v) continue;
        if (k === 'business') {
          out.business = biz ? (typeof v === 'object' && (v as Row).select ? pickFields(biz, (v as Row).select) : { ...biz }) : null;
        } else out[k] = row[k];
      }
      return out;
    }
    const out: Row = { ...row };
    if (args.include?.business) out.business = biz ? { ...biz } : null;
    return out;
  }

  function pickFields(row: Row | undefined, select?: Row): Row | null {
    if (!row) return null;
    if (!select) return { ...row };
    const out: Row = {};
    for (const k of Object.keys(select)) if (select[k]) out[k] = row[k];
    return out;
  }

  const db: any = {
    state,
    reset() {
      state.connections = [];
      state.users = [];
      state.businesses = [];
      state.teamMembers = [];
    },
    seedMember(data: Row) {
      const row = { id: nextId('member'), name: 'Miembro', role: 'VIEWER', status: 'ACTIVE', ...data };
      state.teamMembers.push(row);
      return row;
    },
    seedBusiness(id: string, extra: Row = {}) {
      const row = { id, name: `Negocio ${id}`, slug: `${id}-slug`, isActive: true, ...extra };
      state.businesses.push(row);
      return row;
    },
    seedUser(data: Row) {
      const row = {
        id: nextId('user'),
        name: 'Usuario',
        passwordHash: 'hash-viejo',
        role: 'ADMIN',
        isActive: true,
        deletedAt: null,
        failedLogins: 0,
        lockedUntil: null,
        twoFactorEnabled: false,
        twoFactorSecret: null,
        ...data,
      };
      state.users.push(row);
      return row;
    },
    connectionsOfType(type: string): Row[] {
      return state.connections.filter((c) => c.type === type);
    },
    dump(): string {
      return JSON.stringify(state);
    },

    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    // Las transacciones se SERIALIZAN (como el advisory lock + FOR UPDATE en Postgres):
    // así un test de concurrencia ve el mismo resultado que la base real.
    $transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => {
      const prev = txQueue;
      let done!: () => void;
      txQueue = new Promise<void>((r) => { done = r; });
      await prev;
      const snapshot = structuredClone(state);
      try {
        return await cb(db);
      } catch (err) {
        Object.assign(state, snapshot);
        throw err;
      } finally {
        done();
      }
    }),

    connection: {
      findFirst: vi.fn(async ({ where, select }: Row) => pickFields(state.connections.find((c) => matches(c, where)), select)),
      findUnique: vi.fn(async ({ where, select }: Row) => pickFields(state.connections.find((c) => matches(c, where)), select)),
      findMany: vi.fn(async ({ where }: Row = {}) => state.connections.filter((c) => matches(c, where)).map((c) => ({ ...c }))),
      create: vi.fn(async ({ data, select }: Row) => {
        const row = { id: nextId('conn'), isActive: false, ...data, config: clone(data.config) };
        state.connections.push(row);
        return pickFields(row, select);
      }),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = state.connections.find((c) => c.id === where.id)!;
        Object.assign(row, data, data.config !== undefined ? { config: clone(data.config) } : {});
        return { ...row };
      }),
      deleteMany: vi.fn(async ({ where }: Row) => {
        const before = state.connections.length;
        state.connections = state.connections.filter((c) => !matches(c, where));
        return { count: before - state.connections.length };
      }),
    },

    user: {
      findUnique: vi.fn(async (args: Row) => shapeUser(state.users.find((u) => matches(u, args.where)), args)),
      update: vi.fn(async (args: Row) => {
        const row = state.users.find((u) => u.id === args.where.id)!;
        Object.assign(row, args.data);
        return shapeUser(row, args);
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const rows = state.users.filter((u) => matches(u, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },

    teamMember: {
      findFirst: vi.fn(async ({ where, select }: Row) => pickFields(state.teamMembers.find((m) => matches(m, where)), select)),
    },

    business: {
      findUnique: vi.fn(async ({ where, select }: Row) => pickFields(state.businesses.find((b) => matches(b, where)), select)),
      create: vi.fn(async ({ data }: Row) => {
        const biz = { id: nextId('biz'), name: data.name, slug: data.slug, isActive: true };
        state.businesses.push(biz);
        const u = data.users?.create;
        const users = u ? [db.seedUser({ ...u, businessId: biz.id })] : [];
        return { ...biz, users: users.map((x: Row) => ({ ...x })) };
      }),
    },
  };
  return db;
}

export type AuthFakeDb = ReturnType<typeof createAuthFakeDb>;
