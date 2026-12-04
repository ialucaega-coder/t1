import { Router } from 'express';
import { requireAuth, requireStaff } from '../middleware/auth';
import { asyncHandler, AppError } from '../middleware/errorHandler';
import { prisma } from '../lib/prisma';
import { z } from 'zod';
import { patchSchema } from '../validators/patch';
import { validate } from '../middleware/validate';

const router = Router();

/**
 * Plantillas del negocio: solo staff del panel (ADMIN/PROFESSIONAL). Un CLIENT (cliente
 * final o VIEWER del equipo) no lee ni escribe. Las filas de tipo 'prompt' (los prompts
 * del bot, ver routes/prompts.ts) solo las edita/borra un ADMIN, igual que allá; por esta
 * ruta no se pueden crear (el schema de alta no admite ese tipo).
 */
const PROMPT_TYPE = 'prompt';

function assertCanWrite(type: string, role: string | undefined) {
  if (type === PROMPT_TYPE && role !== 'ADMIN') throw new AppError(403, 'Insufficient permissions');
}

const createTemplateSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  content: z.string().min(1),
  category: z.string().max(60).optional(),
  type: z.enum(['whatsapp', 'business']),
});

const updateTemplateSchema = patchSchema(createTemplateSchema).omit({ type: true });

router.get(
  '/',
  requireAuth,
  requireStaff,
  asyncHandler(async (req, res) => {
    const { type } = req.query;
    const where: Record<string, unknown> = { businessId: req.auth!.businessId };
    if (type && typeof type === 'string') where.type = type;

    const templates = await prisma.template.findMany({
      where,
      orderBy: { name: 'asc' },
    });
    res.json(templates);
  })
);

router.post(
  '/',
  requireAuth,
  requireStaff,
  validate(createTemplateSchema),
  asyncHandler(async (req, res) => {
    const { name, description, content, category, type } = req.body;
    const template = await prisma.template.create({
      data: {
        name,
        description: description || null,
        content,
        category: category || null,
        type,
        businessId: req.auth!.businessId,
      },
    });
    res.status(201).json(template);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requireStaff,
  validate(updateTemplateSchema),
  asyncHandler(async (req, res) => {
    const existing = await prisma.template.findFirst({
      where: { id: String(req.params.id), businessId: req.auth!.businessId },
    });
    if (!existing) throw new AppError(404, 'Template not found');
    assertCanWrite(existing.type, req.auth!.role);

    const { name, description, content, category } = req.body;
    const template = await prisma.template.update({
      where: { id: String(req.params.id) },
      data: {
        ...(name !== undefined && { name }),
        ...(description !== undefined && { description }),
        ...(content !== undefined && { content }),
        ...(category !== undefined && { category }),
      },
    });
    res.json(template);
  })
);

router.delete(
  '/:id',
  requireAuth,
  requireStaff,
  asyncHandler(async (req, res) => {
    const existing = await prisma.template.findFirst({
      where: { id: String(req.params.id), businessId: req.auth!.businessId },
    });
    if (!existing) throw new AppError(404, 'Template not found');
    assertCanWrite(existing.type, req.auth!.role);

    await prisma.template.delete({ where: { id: String(req.params.id) } });
    res.status(204).send();
  })
);

export { router as templatesRouter };
