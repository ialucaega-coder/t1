/**
 * Ingresos netos de un período: ventas + cobros parciales - reembolsos (la misma
 * definición que el `net` de /api/transactions/summary). Contar solo las ventas
 * dejaba como ingreso la plata de los pedidos cancelados.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';

export async function netRevenue(
  businessId: string,
  createdAt: Prisma.TransactionWhereInput['createdAt'],
): Promise<number> {
  const groups = await prisma.transaction.groupBy({
    by: ['type'],
    where: { businessId, createdAt },
    _sum: { amount: true },
  });
  // En centavos para no arrastrar errores de punto flotante.
  const cents = groups.reduce(
    (total, g) => total + Math.round(Number(g._sum.amount ?? 0) * 100) * (g.type === 'REFUND' ? -1 : 1),
    0,
  );
  return cents / 100;
}
