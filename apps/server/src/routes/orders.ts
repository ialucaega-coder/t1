import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { requireAuth, requireStaff } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { requireCapability } from '../middleware/capability';
import { asyncHandler, AppError } from '../middleware/errorHandler';
import { prisma } from '../lib/prisma';
import {
  createOrderSchema,
  updateOrderStatusSchema,
  updateOrderNotesSchema,
  listOrdersQuerySchema,
  canTransitionOrder,
  orderStockRecordSchema,
  CreateOrderInput,
  OrderStockRecord,
  UpdateOrderStatusInput,
  UpdateOrderNotesInput,
} from '../validators/orders';
import { paginationSchema, toSkipTake } from '../validators/common';
import { MAX_MONEY } from '../validators/transactions';
import { parsePagination, buildPaginatedResponse } from '../lib/pagination';
import { queueNotification } from '../services/notifications';
import {
  IDEMP_TYPE_ORDER,
  readIdempotencyKey,
  idempotencyLockKey,
  findIdempotentEntityId,
  recordIdempotentKey,
} from '../lib/idempotency';

const router = Router();

// El cliente es un User: NUNCA se incluye completo (traería passwordHash, 2FA, etc.).
// Solo los campos no sensibles que usa el panel y las notificaciones.
const CLIENT_SELECT = { id: true, name: true, phone: true, email: true } as const;
const ORDER_INCLUDE = { items: { include: { product: true } }, client: { select: CLIENT_SELECT } } as const;

/** Código visible del pedido; también es la `reference` de su venta y su reembolso. */
const orderCode = (orderId: string) => `ORD-${orderId.slice(-8).toUpperCase()}`;

/**
 * Scope (Connection.type) de las filas ocultas que anotan cuánto stock descontó
 * cada pedido, para reponer exactamente eso al cancelarlo (sin cambios de schema).
 */
const ORDER_STOCK_TYPE = 'ORDER_STOCK';

/** Anota, en la misma transacción del alta, lo que descontó el pedido. */
async function recordOrderStock(tx: Prisma.TransactionClient, businessId: string, record: OrderStockRecord) {
  await tx.connection.create({
    data: {
      name: 'Stock de pedido',
      type: ORDER_STOCK_TYPE,
      icon: 'Package',
      isActive: false,
      config: record as Prisma.InputJsonObject,
      businessId,
    },
  });
}

/**
 * Repone el stock anotado en el alta. Devuelve `false` si el pedido no tiene
 * registro (creado antes de esta función): ahí no se toca el stock, porque no se
 * puede saber con certeza qué se descontó y sumar de más crearía existencias que
 * no existen.
 *
 * Productos que al venderse estaban "sin control" (stock <= 0): el alta igual les
 * restó la cantidad (quedan en negativo), así que se les devuelve sin pasar de 0.
 * Si desde entonces el stock se recontó (0 o positivo) no se les suma nada.
 */
async function restoreOrderStock(tx: Prisma.TransactionClient, businessId: string, orderId: string) {
  const row = await tx.connection.findFirst({
    where: { businessId, type: ORDER_STOCK_TYPE, config: { path: ['orderId'], equals: orderId } },
    select: { config: true },
  });
  const record = orderStockRecordSchema.safeParse(row?.config);
  if (!record.success) return false;

  // Mismo orden estable (productId) que el alta: evita deadlocks entre ambas.
  const moves = [...record.data.items].sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
  for (const { productId, quantity, tracked } of moves) {
    const product = { id: productId, businessId };
    if (tracked) {
      await tx.product.updateMany({ where: product, data: { stock: { increment: quantity } } });
      continue;
    }
    const full = await tx.product.updateMany({
      where: { ...product, stock: { lte: -quantity } },
      data: { stock: { increment: quantity } },
    });
    if (full.count === 0) {
      await tx.product.updateMany({ where: { ...product, stock: { lt: 0 } }, data: { stock: 0 } });
    }
  }
  return true;
}

/**
 * Registra el REFUND de lo que el pedido tenga cobrado y todavía no reembolsado,
 * con el mismo método de pago de la venta. Sin venta no crea nada. Es solo el
 * asiento en caja: no devuelve dinero por ningún medio de pago.
 */
async function refundOrderSale(tx: Prisma.TransactionClient, businessId: string, orderId: string) {
  const movements = await tx.transaction.findMany({
    where: { businessId, orderId },
    select: { amount: true, type: true, paymentMethod: true },
  });
  const pendingCents = new Map<(typeof movements)[number]['paymentMethod'], number>();
  for (const m of movements) {
    const cents = Math.round(Number(m.amount) * 100) * (m.type === 'REFUND' ? -1 : 1);
    pendingCents.set(m.paymentMethod, (pendingCents.get(m.paymentMethod) ?? 0) + cents);
  }

  let totalCents = 0;
  for (const [paymentMethod, cents] of pendingCents) {
    if (cents <= 0) continue;
    await tx.transaction.create({
      data: {
        amount: cents / 100,
        type: 'REFUND',
        paymentMethod,
        reference: orderCode(orderId),
        notes: `Reembolso por cancelación de la orden ${orderCode(orderId)}`,
        businessId,
        orderId,
      },
    });
    totalCents += cents;
  }
  return totalCents / 100;
}

/**
 * Cancela el pedido, repone stock y asienta el reembolso en UNA transacción. El
 * advisory lock por pedido serializa cancelaciones concurrentes: la segunda ve el
 * pedido ya CANCELLED y devuelve `null` sin reponer ni reembolsar otra vez.
 */
async function cancelOrder(businessId: string, orderId: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order-cancel:${businessId}:${orderId}`}, 0))`;

    const fresh = await tx.order.findFirst({ where: { id: orderId, businessId }, select: { status: true } });
    if (!fresh) throw new AppError(404, 'Pedido no encontrado');
    if (fresh.status === 'CANCELLED') return null;
    if (!canTransitionOrder(fresh.status, 'CANCELLED')) {
      throw new AppError(409, `No se puede pasar un pedido de ${fresh.status} a CANCELLED`);
    }

    // Condicional al estado leído (y bloquea la fila): un avance concurrente, que
    // no toma el advisory lock, no puede quedar pisado.
    const updated = await tx.order.updateMany({
      where: { id: orderId, businessId, status: fresh.status },
      data: { status: 'CANCELLED' },
    });
    if (updated.count !== 1) {
      throw new AppError(409, 'El estado del pedido cambió mientras lo editabas. Recargá e intentá de nuevo.');
    }

    const stockRecorded = await restoreOrderStock(tx, businessId, orderId);
    const refundedAmount = await refundOrderSale(tx, businessId, orderId);
    return { stockRecorded, refundedAmount };
  });
}

/**
 * Una Idempotency-Key repetida con un contenido DISTINTO no es un reintento sino
 * una clave reutilizada por error: devolver el pedido anterior en silencio haría
 * creer que se creó el pedido nuevo. Compara ítems (producto + cantidad), cliente
 * y método de pago (el de la venta registrada); responde 409 si no coinciden.
 * La nota no se compara porque puede editarse después de creado el pedido, y los
 * precios tampoco (los fija el servidor y pueden cambiar entre intentos).
 */
async function assertSameOrderPayload(
  db: Prisma.TransactionClient,
  businessId: string,
  userId: string,
  prior: { id: string; clientId: string; items: { productId: string; quantity: number }[] },
  data: CreateOrderInput,
) {
  const key = (items: { productId: string; quantity: number }[]) =>
    items.map((i) => `${i.productId}:${i.quantity}`).sort().join('|');
  let same = key(prior.items ?? []) === key(data.items) && prior.clientId === (data.clientId || userId);
  if (same) {
    const sale = await db.transaction.findFirst({
      where: { orderId: prior.id, businessId, type: 'SALE' },
      select: { paymentMethod: true },
    });
    if (sale && sale.paymentMethod !== data.paymentMethod) same = false;
  }
  if (!same) {
    throw new AppError(409, 'Esa Idempotency-Key ya se usó con otro contenido. Generá una clave nueva para este pedido.');
  }
}

/** Carga el pedido de una idempotency-key ya vista (o null). */
async function loadIdempotentOrder(
  db: Prisma.TransactionClient,
  businessId: string,
  key: string,
) {
  const orderId = await findIdempotentEntityId(db, businessId, IDEMP_TYPE_ORDER, key);
  if (!orderId) return null;
  return db.order.findFirst({ where: { id: orderId, businessId }, include: ORDER_INCLUDE });
}

router.get(
  '/',
  requireAuth,
  requireStaff,
  requireCapability('catalog'),
  asyncHandler(async (req, res) => {
    const { page, pageSize } = req.query;
    const { status, search } = listOrdersQuerySchema.parse({
      status: req.query.status || undefined,
      search: typeof req.query.search === 'string' && req.query.search.trim() ? req.query.search : undefined,
    });
    // Siempre acotado al negocio del usuario autenticado (multi-tenant).
    const where: Prisma.OrderWhereInput = { businessId: req.auth!.businessId };
    if (status) where.status = status;
    if (search) {
      const or: Prisma.OrderWhereInput[] = [
        { client: { name: { contains: search, mode: 'insensitive' } } },
        { client: { email: { contains: search, mode: 'insensitive' } } },
        { client: { phone: { contains: search } } },
      ];
      // Código de orden: "ORD-" + últimos 8 del id en mayúsculas. Aceptamos el
      // código completo o solo el sufijo (los ids son cuid en minúscula).
      const code = search.replace(/^ord-?/i, '').toLowerCase();
      if (/^[a-z0-9]{3,25}$/.test(code)) or.push({ id: { endsWith: code } });
      where.OR = or;
    }

    // Evita N+1: cliente e items (con su producto) vienen en una sola query vía include.
    const include = {
      client: { select: { id: true, name: true, phone: true } },
      items: { include: { product: { select: { name: true, price: true } } } },
    };

    // Nueva paginación (?limit / ?offset): forma estándar { ...limit... }.
    if (req.query.limit !== undefined || req.query.offset !== undefined) {
      const pagination = parsePagination(req.query);
      const [orders, total] = await Promise.all([
        prisma.order.findMany({
          where,
          include,
          orderBy: { createdAt: 'desc' },
          skip: pagination.skip,
          take: pagination.take,
        }),
        prisma.order.count({ where }),
      ]);
      return res.json(buildPaginatedResponse(orders, total, pagination));
    }

    const pagination = paginationSchema.parse({ page, pageSize });
    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include,
        orderBy: { createdAt: 'desc' },
        ...toSkipTake(pagination),
      }),
      prisma.order.count({ where }),
    ]);

    res.json({
      data: orders,
      total,
      page: pagination.page,
      pageSize: pagination.pageSize,
      totalPages: Math.ceil(total / pagination.pageSize),
    });
  })
);

// Alta: registra una venta y descuenta stock, así que es solo del equipo.
router.post(
  '/',
  requireAuth,
  requireStaff,
  requireCapability('catalog'),
  validate(createOrderSchema),
  asyncHandler(async (req, res) => {
    const data = req.body as CreateOrderInput;
    const businessId = req.auth!.businessId;
    const idempotencyKey = readIdempotencyKey(req.header('Idempotency-Key'));

    // Unifica líneas repetidas del mismo producto (suma cantidades): sin esto, un
    // producto cargado dos veces hacía fallar el chequeo de existencia de abajo.
    const merged = new Map<string, number>();
    for (const item of data.items) {
      merged.set(item.productId, (merged.get(item.productId) ?? 0) + item.quantity);
    }
    data.items = [...merged].map(([productId, quantity]) => ({ productId, quantity }));

    // Fast path: si ya procesamos esta clave, devolvemos el pedido existente sin
    // crear nada (idempotencia ante doble-submit o reintento de red).
    if (idempotencyKey) {
      const prior = await loadIdempotentOrder(prisma, businessId, idempotencyKey);
      if (prior) {
        await assertSameOrderPayload(prisma, businessId, req.auth!.userId, prior, data);
        res.status(200).json(prior);
        return;
      }
    }

    // Los precios SIEMPRE salen de la base (nunca del cliente) y solo se venden
    // productos propios, activos y no borrados.
    const products = await prisma.product.findMany({
      where: { id: { in: data.items.map((i) => i.productId) }, businessId, isActive: true, deletedAt: null },
    });

    if (products.length !== data.items.length) {
      throw new AppError(400, 'One or more products not found');
    }

    // Anti cross-tenant: si viene un clientId explícito, debe pertenecer al negocio.
    // Evita que se asocie (y luego se notifique a) un cliente de otro negocio.
    if (data.clientId && data.clientId !== req.auth!.userId) {
      const client = await prisma.user.findFirst({
        where: { id: data.clientId, businessId: req.auth!.businessId },
        select: { id: true },
      });
      if (!client) throw new AppError(404, 'Cliente no encontrado en este negocio');
    }

    const totalPrice = data.items.reduce((sum, item) => {
      const product = products.find((p) => p.id === item.productId)!;
      return sum + Number(product.price) * item.quantity;
    }, 0);

    // Las columnas de dinero son Decimal(10,2): un total mayor reventaría en la base
    // con un error sin mensaje útil. Se corta antes con un 400 claro.
    if (totalPrice > MAX_MONEY) {
      throw new AppError(400, 'El total del pedido supera el máximo permitido ($99.999.999,99). Dividilo en varios pedidos.');
    }

    const result = await prisma.$transaction(async (tx) => {
      // Con idempotency-key: serializamos duplicados concurrentes de la MISMA
      // clave con un advisory lock y re-chequeamos dentro de la transacción
      // (cierra la ventana entre el fast path y el create).
      if (idempotencyKey) {
        const lockKey = idempotencyLockKey(IDEMP_TYPE_ORDER, businessId, idempotencyKey);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        const dup = await loadIdempotentOrder(tx, businessId, idempotencyKey);
        if (dup) {
          await assertSameOrderPayload(tx, businessId, req.auth!.userId, dup, data);
          return { order: dup, duplicated: true };
        }
      }

      const newOrder = await tx.order.create({
        data: {
          totalPrice,
          notes: data.notes,
          clientId: data.clientId || req.auth!.userId,
          businessId,
          items: {
            create: data.items.map((item) => {
              const product = products.find((p) => p.id === item.productId)!;
              return {
                productId: item.productId,
                quantity: item.quantity,
                price: product.price,
              };
            }),
          },
        },
        include: ORDER_INCLUDE,
      });

      await tx.transaction.create({
        data: {
          amount: totalPrice,
          type: 'SALE',
          paymentMethod: data.paymentMethod,
          reference: orderCode(newOrder.id),
          businessId,
          orderId: newOrder.id,
        },
      });

      // Se descuenta en orden estable (por productId): dos pedidos concurrentes con
      // los mismos productos en distinto orden (A,B) y (B,A) tomaban locks de fila
      // cruzados y Postgres abortaba uno por deadlock (40P01).
      const itemsByProduct = [...data.items].sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
      for (const item of itemsByProduct) {
        // Descuento con guarda atómica contra sobreventa concurrente. Permitimos
        // la venta si hay stock suficiente (`stock >= qty`) O si el stock es <= 0,
        // caso que tratamos como "sin control de inventario" (negocios de
        // servicios o que no llevan stock venden igual — preserva el comportamiento
        // previo). Solo bloqueamos cuando hay stock parcial insuficiente
        // (0 < stock < qty). Scopeado por negocio. Si no afecta 1 fila, 409 y
        // rollback del pedido + transacción de venta.
        const updated = await tx.product.updateMany({
          where: {
            id: item.productId,
            businessId,
            OR: [{ stock: { lte: 0 } }, { stock: { gte: item.quantity } }],
          },
          data: { stock: { decrement: item.quantity } },
        });
        if (updated.count !== 1) {
          const p = products.find((pp) => pp.id === item.productId);
          throw new AppError(409, `Stock insuficiente para ${p?.name ?? 'el producto'}`);
        }
      }

      // Anota lo descontado para poder reponerlo al cancelar. Las filas siguen
      // bloqueadas por esta transacción: stock previo = actual + cantidad.
      const after = await tx.product.findMany({
        where: { id: { in: itemsByProduct.map((i) => i.productId) }, businessId },
        select: { id: true, stock: true },
      });
      await recordOrderStock(tx, businessId, {
        orderId: newOrder.id,
        items: itemsByProduct.map(({ productId, quantity }) => {
          const stock = after.find((p) => p.id === productId)?.stock;
          return { productId, quantity, tracked: stock !== undefined && stock + quantity > 0 };
        }),
      });

      // Registra la clave para deduplicar futuros reintentos.
      if (idempotencyKey) {
        await recordIdempotentKey(tx, businessId, IDEMP_TYPE_ORDER, idempotencyKey, newOrder.id);
      }

      return { order: newOrder, duplicated: false };
    });

    // Solo notificamos si es un pedido nuevo (no en el replay idempotente).
    if (!result.duplicated) {
      void queueNotification({ event: 'order-created', id: result.order.id, businessId });
    }

    res.status(result.duplicated ? 200 : 201).json(result.order);
  })
);

router.patch(
  '/:id/status',
  requireAuth,
  requireStaff,
  requireCapability('catalog'),
  validate(updateOrderStatusSchema),
  asyncHandler(async (req, res) => {
    const { status } = req.body as UpdateOrderStatusInput;
    const businessId = req.auth!.businessId;
    const id = String(req.params.id);
    const include = {
      items: { include: { product: true } },
      client: { select: { name: true } },
    };

    const current = await prisma.order.findFirst({ where: { id, businessId }, select: { status: true } });
    if (!current) throw new AppError(404, 'Pedido no encontrado');

    // Repetir el estado actual no cambia nada: devolvemos el pedido sin notificar de nuevo.
    if (current.status === status) {
      const same = await prisma.order.findFirst({ where: { id, businessId }, include });
      return res.json(same);
    }

    if (!canTransitionOrder(current.status, status)) {
      throw new AppError(409, `No se puede pasar un pedido de ${current.status} a ${status}`);
    }

    let cancellation: Awaited<ReturnType<typeof cancelOrder>> = null;
    if (status === 'CANCELLED') {
      cancellation = await cancelOrder(businessId, id);
      // Otra request lo canceló primero: sin efectos ni aviso repetido.
      if (!cancellation) return res.json(await prisma.order.findFirstOrThrow({ where: { id, businessId }, include }));
    } else {
      // Update condicional al estado leído: si otra request lo cambió en el medio,
      // no pisamos (evita reabrir/saltar por carrera).
      const updated = await prisma.order.updateMany({
        where: { id, businessId, status: current.status },
        data: { status },
      });
      if (updated.count !== 1) {
        throw new AppError(409, 'El estado del pedido cambió mientras lo editabas. Recargá e intentá de nuevo.');
      }
    }

    const order = await prisma.order.findFirstOrThrow({ where: { id, businessId }, include });

    // Notifica al cliente el nuevo estado por su mejor canal, vía la cola de avisos
    // (jobId por pedido + estado: un doble PATCH al mismo estado avisa una sola vez).
    void queueNotification({ event: 'order-status', id: order.id, businessId, status: order.status });

    // `cancellation` le dice al panel si se repuso stock y cuánto se asentó como reembolso.
    res.json(cancellation ? { ...order, cancellation } : order);
  })
);

// Nota interna del pedido. Se guarda en Order.notes (el mismo campo que ya
// existe en el modelo; no hay schema nuevo). Vacía = borrar la nota.
router.patch(
  '/:id/notes',
  requireAuth,
  requireStaff,
  requireCapability('catalog'),
  validate(updateOrderNotesSchema),
  asyncHandler(async (req, res) => {
    const { notes } = req.body as UpdateOrderNotesInput;
    const businessId = req.auth!.businessId;
    const id = String(req.params.id);

    const result = await prisma.order.updateMany({
      where: { id, businessId },
      data: { notes: notes.trim() || null },
    });
    if (result.count !== 1) throw new AppError(404, 'Pedido no encontrado');

    const order = await prisma.order.findFirstOrThrow({ where: { id, businessId }, include: ORDER_INCLUDE });
    res.json(order);
  })
);

export { router as ordersRouter };
