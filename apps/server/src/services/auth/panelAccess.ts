/**
 * ¿Esta cuenta puede entrar al panel con contraseña?
 *
 * No todo `User` es una persona del equipo: el schema guarda en la misma tabla a los
 * clientes finales que crean las reservas públicas (`POST /api/public/book/:slug`,
 * passwordHash ''), los de Telegram, los cargados desde Clientes, y los profesionales
 * dados de alta desde Profesionales (passwordHash ''). Esas cuentas nunca tuvieron una
 * contraseña elegida por su dueño. Si el reset por mail o el login las aceptaran, un
 * anónimo podría reservar con su propio email, "recuperar" la contraseña y entrar.
 *
 * Regla: entra (y puede restablecer) solo
 *  - un ADMIN (el dueño que registró el negocio, o un admin invitado), o
 *  - quien tenga un `TeamMember` ACTIVE con el MISMO email en el MISMO negocio
 *    (invitación aceptada). Ojo: un miembro VIEWER se guarda como User CLIENT
 *    (services/team/invitations.ts, teamRoleToUserRole) y debe poder entrar.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';

type Db = Pick<Prisma.TransactionClient, 'teamMember'>;

export interface PanelAccountLike {
  role: string;
  email: string;
  businessId: string;
}

export async function hasPanelAccess(user: PanelAccountLike, db: Db = prisma): Promise<boolean> {
  if (user.role === 'ADMIN') return true;
  const member = await db.teamMember.findFirst({
    where: { businessId: user.businessId, email: user.email.trim().toLowerCase(), status: 'ACTIVE' },
    select: { id: true },
  });
  return !!member;
}
