import { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { authMiddleware } from '../auth';
import { checkRole } from '../checkRole';
import { prisma } from '../prisma';
import { HttpError, invoiceBalance, money, netPaid, roundMoney } from './shared';
import { buildGenerationPreview, runGeneration } from './generation';
import {
  createFeeRecord,
  updateFeeRecord,
  voidFeeRecord,
  previewBulkFeeRecords,
  billingPeriodStartDate,
  FeeError,
  assertBillingPeriod,
} from './records';
import { collectFeeRecords } from './collect';

const router = Router();

const billingPeriodSchema = z
  .string()
  .refine((v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v), {
    message: 'billingPeriod must be YYYY-MM (e.g. 2026-10)',
  });

const nonNegativeMoney = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const amount = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(amount)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be a valid number.' });
    return z.NEVER;
  }
  if (amount < 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Amount cannot be negative.' });
    return z.NEVER;
  }
  return money(amount);
});

/**
 * Validation Schemas
 */
const createFeeCategorySchema = z.object({
  name: z.string().min(1),
  code: z.string().min(1).regex(/^[A-Z_]+$/),
  description: z.string().optional(),
  isRecurring: z.boolean().default(true),
  frequency: z.enum(['monthly', 'annual', 'term', 'once']).default('monthly'),
  isGeneratable: z.boolean().default(true),
  isActive: z.boolean().default(true),
  /** Prorate the admission month. Defaults on for monthly, off for other frequencies. */
  prorateOnAdmission: z.boolean().optional(),
});

function actorFromRequest(req: Request): string | null {
  const user = (req as any).user;
  return user?.email ?? user?.id ?? null;
}

const createFeeAssignmentSchema = z.object({
  categoryId: z.string().min(1),
  classId: z.string().min(1),
  amount: nonNegativeMoney,
  isActive: z.boolean().default(true),
});

const updateFeeAssignmentSchema = z.object({
  amount: nonNegativeMoney.optional(),
  isActive: z.boolean().optional(),
});

/** Optional money input (> 0). Rejects non-numeric text up front instead of 500ing. */
const optionalPositiveMoney = z
  .union([z.string(), z.number()])
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    if (!Number.isFinite(n)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be a valid number.' });
      return z.NEVER;
    }
    if (n <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be greater than 0.' });
      return z.NEVER;
    }
    return money(n);
  });

/** Validates the discount pair consistently for every manual write path. */
function refineDiscount<T extends z.ZodTypeAny>(schema: T) {
  return schema.superRefine((data: any, ctx) => {
    if (data.discountType && data.discountValue == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discountValue'],
        message: 'discountValue is required when discountType is set.',
      });
    }
    if (data.discountType === 'percentage' && data.discountValue != null && data.discountValue.gt(100)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discountValue'],
        message: 'A percentage discount cannot exceed 100.',
      });
    }
  });
}

const createFeeRecordSchema = refineDiscount(z.object({
  studentId: z.string().min(1),
  categoryId: z.string().min(1),
  billingPeriod: billingPeriodSchema,
  amount: optionalPositiveMoney,
  discountType: z.enum(['percentage', 'fixed']).optional(),
  discountValue: optionalPositiveMoney,
  notes: z.string().optional(),
  /** Set false to opt out of automatic admission-month proration. */
  prorate: z.boolean().optional(),
}));

const generateFeesSchema = z.object({
  categoryId: z.string().min(1),
  billingPeriod: billingPeriodSchema,
  classId: z.string().optional(),
  preview: z.boolean().default(false),
});

/**
 * Manual multi-category / multi-month entry for one student, e.g. clearing
 * five months of unpaid tuition + library fees in a single request.
 * Override amount and discount (when supplied) apply to every combination.
 */
const bulkCreateFeeRecordsSchema = refineDiscount(z.object({
  studentId: z.string().min(1),
  categoryIds: z.array(z.string().min(1)).min(1).max(10),
  billingPeriods: z.array(billingPeriodSchema).min(1).max(24),
  amount: optionalPositiveMoney,
  discountType: z.enum(['percentage', 'fixed']).optional(),
  discountValue: optionalPositiveMoney,
  notes: z.string().optional(),
  /** Set false to opt out of automatic admission-month proration. */
  prorate: z.boolean().optional(),
}));

const collectPaymentSchema = z.object({
  amount: z
    .union([z.number(), z.string()])
    .transform((v, ctx) => {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Amount must be a valid number.' });
        return z.NEVER;
      }
      const rounded = roundMoney(n);
      if (rounded.lt('0.01')) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Amount must be at least 0.01.' });
        return z.NEVER;
      }
      return rounded;
    }),
  method: z.string().min(1),
  transactionRef: z.string().optional(),
  date: z.string().optional(),
});

/**
 * Create-and-collect: creates missing bills for category x month combinations
 * and optionally collects a payment across them plus selected existing unpaid
 * invoices, in one transaction. Idempotency-Key is required on the request.
 */
const collectFeeRecordsSchema = refineDiscount(
  z
    .object({
      studentId: z.string().min(1),
      categoryIds: z
        .array(z.string().min(1))
        .max(10)
        .default([])
        .refine((ids) => new Set(ids).size === ids.length, {
          message: 'Duplicate categoryIds are not allowed.',
        }),
      billingPeriods: z
        .array(billingPeriodSchema)
        .max(24)
        .default([])
        .refine((periods) => new Set(periods).size === periods.length, {
          message: 'Duplicate billingPeriods are not allowed.',
        }),
      amount: optionalPositiveMoney,
      discountType: z.enum(['percentage', 'fixed']).optional(),
      discountValue: optionalPositiveMoney,
      notes: z.string().optional(),
      prorate: z.boolean().optional(),
      existingInvoiceIds: z
        .array(z.string().min(1))
        .max(100)
        .default([])
        .refine((ids) => new Set(ids).size === ids.length, {
          message: 'Duplicate existingInvoiceIds are not allowed.',
        }),
      expectedTotal: nonNegativeMoney,
      payment: collectPaymentSchema.optional(),
    })
    .superRefine((data, ctx) => {
      if (
        (data.categoryIds.length === 0 || data.billingPeriods.length === 0) &&
        data.existingInvoiceIds.length === 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Provide categoryIds and billingPeriods, or existingInvoiceIds.',
        });
      }
      if (data.categoryIds.length * data.billingPeriods.length > 100) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Too many records requested (max 100 per submission).',
        });
      }
    }),
);

/** Single error shape for the whole router. */
function sendError(res: Response, error: any) {
  if (error instanceof z.ZodError) {
    return res.status(400).json({ error: 'Invalid input', details: error.errors });
  }
  if (error instanceof FeeError || error instanceof HttpError) {
    return res.status(error.status).json({ error: error.message });
  }
  if (error?.code === 'P2002') {
    return res.status(409).json({ error: 'That record already exists.' });
  }
  if (error?.code === 'P2025') {
    return res.status(404).json({ error: 'Record not found.' });
  }
  console.error('Fee API error:', error);
  return res.status(500).json({ error: error?.message ?? 'Unexpected error' });
}

/**
 * FEE CATEGORIES ENDPOINTS
 */

/**
 * POST /fees/categories
 * Create a new fee category
 */
router.post('/categories', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const data = createFeeCategorySchema.parse(req.body);
    // Default on for monthly recurring categories, explicitly off for others.
    const prorateOnAdmission = data.prorateOnAdmission ?? data.frequency === 'monthly';
    if (prorateOnAdmission && data.frequency !== 'monthly') {
      return res.status(400).json({
        error: 'Admission-month proration is only available for monthly categories. One-time, annual and term fees are charged in full.',
      });
    }

    // Check for duplicate code
    const existing = await prisma.feeCategory.findUnique({
      where: { code: data.code },
    });

    if (existing) {
      return res.status(400).json({
        error: 'Fee category code already exists',
        code: data.code,
      });
    }

    const category = await prisma.feeCategory.create({
      data: { ...data, prorateOnAdmission },
    });

    res.status(201).json(category);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid input', details: error.errors });
    }
    return sendError(res, error);
  }
});

/**
 * GET /fees/categories
 * List all fee categories
 */
router.get('/categories', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const categories = await prisma.feeCategory.findMany({
      orderBy: { name: 'asc' },
      include: {
        assignments: {
          where: { isActive: true },
          select: { id: true, classId: true, amount: true },
        },
      },
    });

    res.json(categories);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * GET /fees/categories/:id
 * Get a specific fee category
 */
router.get('/categories/:id', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const category = await prisma.feeCategory.findUnique({
      where: { id: req.params.id },
      include: {
        assignments: {
          where: { isActive: true },
          include: { class: true },
        },
        records: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: {
            student: {
              select: { id: true, name: true, admissionNo: true, class: true, section: true },
            },
          },
        },
      },
    });

    if (!category) {
      return res.status(404).json({ error: 'Category not found' });
    }

    res.json(category);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * PUT /fees/categories/:id
 * Update a fee category
 */
router.put('/categories/:id', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const updates = createFeeCategorySchema.partial().parse(req.body);
    const existing = await prisma.feeCategory.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ error: 'Category not found' });
    }

    const effectiveFrequency = updates.frequency ?? existing.frequency;
    let prorateOnAdmission: boolean;
    if (updates.prorateOnAdmission !== undefined) {
      prorateOnAdmission = updates.prorateOnAdmission;
    } else if (effectiveFrequency !== 'monthly') {
      prorateOnAdmission = false;
    } else if (existing.frequency !== 'monthly') {
      prorateOnAdmission = true;
    } else {
      prorateOnAdmission = existing.prorateOnAdmission;
    }
    if (prorateOnAdmission && effectiveFrequency !== 'monthly') {
      return res.status(400).json({
        error: 'Admission-month proration is only available for monthly categories. One-time, annual and term fees are charged in full.',
      });
    }

    // Switching a category to one-time needs a unique (student, category) pair.
    // Pre-check so the partial unique index cannot fail halfway, then backfill
    // the one-time key for existing rows.
    const switchingToOneTime = effectiveFrequency === 'once' && existing.frequency !== 'once';
    if (switchingToOneTime) {
      const duplicate = await prisma.$queryRaw<Array<{ studentId: string; count: number }>>`
        SELECT "studentId", COUNT(*)::int AS count
        FROM "FeeRecord"
        WHERE "categoryId" = ${existing.id}
        GROUP BY "studentId"
        HAVING COUNT(*) > 1
        LIMIT 1
      `;
      if (duplicate.length > 0) {
        return res.status(400).json({
          error: 'Cannot switch this category to one-time: at least one student already has multiple records for it. Resolve those records first.',
        });
      }
    }

    const category = await prisma.$transaction(async (tx) => {
      const updated = await tx.feeCategory.update({
        where: { id: req.params.id },
        data: { ...updates, prorateOnAdmission },
      });
      if (switchingToOneTime) {
        await tx.$executeRaw`
          UPDATE "FeeRecord"
          SET "oneTimeKey" = "studentId" || ':' || "categoryId"
          WHERE "categoryId" = ${existing.id}
        `;
      }
      return updated;
    });

    res.json(category);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid input', details: error.errors });
    }
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Category not found' });
    }
    return sendError(res, error);
  }
});

/**
 * FEE ASSIGNMENTS ENDPOINTS
 */

/**
 * POST /fees/assignments
 * Create a fee assignment (category + class + amount)
 */
router.post('/assignments', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const data = createFeeAssignmentSchema.parse(req.body);

    // Verify category and class exist
    const [category, schoolClass] = await Promise.all([
      prisma.feeCategory.findUnique({ where: { id: data.categoryId } }),
      prisma.schoolClass.findUnique({ where: { id: data.classId } }),
    ]);

    if (!category) {
      return res.status(400).json({ error: 'Category not found' });
    }
    if (!schoolClass) {
      return res.status(400).json({ error: 'Class not found' });
    }

    // Check for existing assignment
    const existing = await prisma.feeAssignment.findUnique({
      where: {
        categoryId_classId: {
          categoryId: data.categoryId,
          classId: data.classId,
        },
      },
    });

    if (existing) {
      return res.status(400).json({
        error: 'Assignment already exists for this category and class',
      });
    }

    const assignment = await prisma.feeAssignment.create({
      data,
      include: { category: true, class: true },
    });

    res.status(201).json(assignment);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid input', details: error.errors });
    }
    return sendError(res, error);
  }
});

/**
 * GET /fees/assignments
 * List all fee assignments with filtering
 */
router.get('/assignments', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const { categoryId, classId, isActive } = req.query;

    const where: any = {};
    if (categoryId) where.categoryId = categoryId;
    if (classId) where.classId = classId;
    if (isActive !== undefined) where.isActive = isActive === 'true';

    const assignments = await prisma.feeAssignment.findMany({
      where,
      include: { category: true, class: true },
      orderBy: [
        { category: { name: 'asc' } },
        { class: { sortOrder: 'asc' } },
        { class: { name: 'asc' } },
        { class: { section: 'asc' } },
      ],
    });

    res.json(assignments);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * PUT /fees/assignments/:id
 * Update a fee assignment
 */
router.put('/assignments/:id', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const updates = updateFeeAssignmentSchema.parse(req.body);

    const assignment = await prisma.feeAssignment.update({
      where: { id: req.params.id },
      data: updates,
      include: { category: true, class: true },
    });

    res.json(assignment);
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Assignment not found' });
    }
    return sendError(res, error);
  }
});

/**
 * DELETE /fees/assignments/:id
 * Deactivate a fee assignment (soft delete)
 */
router.delete('/assignments/:id', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const assignment = await prisma.feeAssignment.update({
      where: { id: req.params.id },
      data: { isActive: false },
    });

    res.json({ message: 'Assignment deactivated', assignment });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Assignment not found' });
    }
    return sendError(res, error);
  }
});

/**
 * FEE RECORDS ENDPOINTS
 */

/**
 * POST /fees/generate
 * Generate fees in bulk. Preview mode returns exactly what will be written;
 * the execute path reuses the same engine as manual creation.
 */
router.post('/generate', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const input = generateFeesSchema.parse(req.body);
    assertBillingPeriod(input.billingPeriod);

    if (input.preview) {
      const preview = await buildGenerationPreview(prisma, input);
      return res.json({ mode: 'preview', preview });
    }

    const result = await runGeneration(prisma, input, actorFromRequest(req));
    return res.json({ mode: 'executed', result });
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * POST /fees/records
 * Create a single fee record manually, using the same amount-resolution and
 * duplicate rules as bulk generation.
 */
router.post('/records', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const input = createFeeRecordSchema.parse(req.body);
    const { record, resolution, invoiceId } = await createFeeRecord(prisma, {
      studentId: input.studentId,
      categoryId: input.categoryId,
      billingPeriod: input.billingPeriod,
      source: 'manual',
      amountOverride: input.amount ?? null,
      discountType: input.discountType ?? null,
      discountValue: input.discountValue ?? null,
      notes: input.notes ?? null,
      prorate: input.prorate,
      actor: actorFromRequest(req),
    });

    return res.status(201).json({ record, resolution, invoiceId });
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * POST /fees/records/bulk
 * Create fee records for one student across several categories and/or months
 * in a single request (e.g. five months of tuition + library arrears).
 * Duplicates are skipped, not fatal — the same engine rules apply per row.
 */
router.post('/records/bulk', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const input = bulkCreateFeeRecordsSchema.parse(req.body);

    const totalCombos = input.categoryIds.length * input.billingPeriods.length;
    if (totalCombos > 100) {
      return res.status(400).json({ error: 'Too many records requested (max 100 per submission).' });
    }

    const created: any[] = [];
    const skipped: any[] = [];
    const failed: any[] = [];
    let totalAmount = 0;

    for (const categoryId of input.categoryIds) {
      for (const billingPeriod of input.billingPeriods) {
        try {
          const { record, resolution, invoiceId } = await createFeeRecord(prisma, {
            studentId: input.studentId,
            categoryId,
            billingPeriod,
            source: 'manual',
            amountOverride: input.amount ?? null,
            discountType: input.discountType ?? null,
            discountValue: input.discountValue ?? null,
            notes: input.notes ?? null,
            prorate: input.prorate,
            actor: actorFromRequest(req),
          });
          created.push({ categoryId, billingPeriod, invoiceId, record, resolution });
          totalAmount += Number(record.amount);
        } catch (error: any) {
          if (error instanceof FeeError && error.status === 409) {
            skipped.push({ categoryId, billingPeriod, reason: error.message });
          } else {
            failed.push({
              categoryId,
              billingPeriod,
              reason: error instanceof FeeError ? error.message : (error?.message ?? 'Unexpected error'),
            });
          }
        }
      }
    }

    return res.status(201).json({ created, skipped, failed, totalAmount });
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * POST /fees/records/bulk/preview
 * Dry-run for the bulk create above using the exact same engine rules. Returns
 * per-combination outcome (create/duplicate/error) plus the authoritative
 * charge and total, without writing anything.
 */
router.post('/records/bulk/preview', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const input = bulkCreateFeeRecordsSchema.parse(req.body);

    const totalCombos = input.categoryIds.length * input.billingPeriods.length;
    if (totalCombos > 100) {
      return res.status(400).json({ error: 'Too many records requested (max 100 per submission).' });
    }

    const preview = await previewBulkFeeRecords(prisma, {
      studentId: input.studentId,
      categoryIds: input.categoryIds,
      billingPeriods: input.billingPeriods,
      amount: input.amount ?? null,
      discountType: input.discountType ?? null,
      discountValue: input.discountValue ?? null,
      prorate: input.prorate,
    });

    return res.json(preview);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * POST /fees/records/collect
 * Create missing bills for one student and optionally collect a payment across
 * the new bills and selected existing unpaid invoices in one transaction.
 */
router.post('/records/collect', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const input = collectFeeRecordsSchema.parse(req.body ?? {});

    const rawIdempotencyKey = req.headers['idempotency-key'];
    const idempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
    if (!idempotencyKey) {
      return res.status(400).json({ error: 'Idempotency-Key header is required.' });
    }
    if (idempotencyKey.length > 200) {
      return res.status(400).json({ error: 'Idempotency-Key must be at most 200 characters.' });
    }

    let paymentDate: Date | undefined;
    if (input.payment?.date !== undefined && input.payment.date !== '') {
      paymentDate = new Date(input.payment.date);
      if (Number.isNaN(paymentDate.getTime())) {
        return res.status(400).json({ error: 'date must be a valid date.' });
      }
    }

    const result = await collectFeeRecords(prisma, {
      studentId: input.studentId,
      categoryIds: input.categoryIds,
      billingPeriods: input.billingPeriods,
      amount: input.amount ?? null,
      discountType: input.discountType ?? null,
      discountValue: input.discountValue ?? null,
      notes: input.notes ?? null,
      prorate: input.prorate,
      existingInvoiceIds: input.existingInvoiceIds,
      expectedTotal: roundMoney(input.expectedTotal),
      payment: input.payment
        ? {
            amount: input.payment.amount,
            method: input.payment.method,
            transactionRef: input.payment.transactionRef ?? null,
            date: paymentDate,
          }
        : null,
      idempotencyKey,
      actor: actorFromRequest(req),
    });

    return res.json(result);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * GET /fees/students/:studentId/unpaid-bills
 * Lists every non-voided invoice for a student that still has a balance,
 * including its bridged fee category/billing period and Paid/Partial/Due state.
 */
router.get(
  '/students/:studentId/unpaid-bills',
  authMiddleware,
  checkRole(['Admin']),
  async (req: Request, res: Response) => {
    try {
      const student = await prisma.student.findUnique({
        where: { id: req.params.studentId },
        select: { id: true, name: true, admissionNo: true, class: true, section: true },
      });
      if (!student) return res.status(404).json({ error: 'Student not found.' });

      const invoices = await prisma.invoice.findMany({
        where: { studentId: student.id, status: { not: 'voided' } },
        include: {
          payments: { select: { amount: true, creditAmount: true, status: true } },
          items: { select: { name: true }, take: 1 },
          migrationFeeRecord: {
            select: {
              id: true,
              categoryId: true,
              billingPeriod: true,
              category: { select: { id: true, name: true, code: true } },
            },
          },
        },
        orderBy: [{ billingMonth: 'asc' }, { createdAt: 'asc' }],
      });

      const bills = invoices
        .map((invoice) => {
          const paid = roundMoney(netPaid(invoice.payments));
          const balance = roundMoney(invoiceBalance(invoice, invoice.payments));
          if (balance.lte(0)) return null;
          const category = invoice.migrationFeeRecord?.category ?? null;
          return {
            invoiceId: invoice.id,
            invoiceNo: invoice.invoiceNo,
            feeRecordId: invoice.migrationFeeRecord?.id ?? null,
            categoryId: category?.id ?? invoice.migrationFeeRecord?.categoryId ?? null,
            categoryName:
              category?.name ?? invoice.migrationFeeRecord?.category?.name ?? invoice.items[0]?.name ?? invoice.type,
            categoryCode: category?.code ?? null,
            billingPeriod:
              invoice.migrationFeeRecord?.billingPeriod ?? invoice.billingMonth ?? null,
            type: invoice.type,
            totalAmount: roundMoney(invoice.totalAmount).toNumber(),
            paidAmount: paid.toNumber(),
            balance: balance.toNumber(),
            state: paid.gt(0) ? ('Partial' as const) : ('Due' as const),
            invoiceStatus: invoice.status,
            dueDate: invoice.dueDate ? invoice.dueDate.toISOString() : null,
            academicYear: invoice.academicYear,
          };
        })
        .filter((bill): bill is NonNullable<typeof bill> => bill !== null);

      const totalBalance = bills.reduce((sum, bill) => sum.plus(money(bill.balance)), money(0));
      res.json({
        student,
        bills,
        totalBalance: roundMoney(totalBalance).toNumber(),
        total: bills.length,
      });
    } catch (error: any) {
      return sendError(res, error);
    }
  },
);

/**
 * GET /fees/records
 * List fee records with filtering
 */
router.get('/records', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const {
      studentId,
      categoryId,
      billingPeriod,
      status,
      source,
      limit = '50',
      offset = '0',
    } = req.query;

    const where: any = {};
    if (studentId) where.studentId = studentId;
    if (categoryId) where.categoryId = categoryId;
    if (billingPeriod) where.billingPeriod = billingPeriod;
    if (status) where.status = status;
    if (source) where.source = source;

    const [records, total] = await Promise.all([
      prisma.feeRecord.findMany({
        where,
        include: {
          student: {
            select: {
              id: true,
              name: true,
              admissionNo: true,
              class: true,
              section: true,
            },
          },
          category: { select: { id: true, code: true, name: true } },
          assignment: {
            select: { id: true, amount: true },
          },
          invoice: {
            select: {
              id: true,
              invoiceNo: true,
              totalAmount: true,
              status: true,
              payments: { select: { amount: true, creditAmount: true, status: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(parseInt(limit as string), 200),
        skip: parseInt(offset as string),
      }),
      prisma.feeRecord.count({ where }),
    ]);

    const mappedRecords = records.map((record) => {
      const { invoice, ...rest } = record;
      const paid = invoice ? roundMoney(netPaid(invoice.payments)) : money(0);
      const balance = invoice ? roundMoney(invoiceBalance(invoice, invoice.payments)) : money(0);
      const voided = String(invoice?.status ?? '').toLowerCase() === 'voided';
      const invoiceState =
        !invoice || voided
          ? null
          : balance.lte(0)
            ? 'paid'
            : paid.gt(0)
              ? 'partial'
              : 'due';
      return {
        ...rest,
        invoiceId: invoice?.id ?? null,
        invoiceNo: invoice?.invoiceNo ?? null,
        invoicePaidAmount: paid.toNumber(),
        invoiceBalance: balance.toNumber(),
        invoiceStatus: invoice?.status ?? null,
        invoiceState,
      };
    });

    res.json({
      records: mappedRecords,
      total,
      limit: Math.min(parseInt(limit as string), 200),
      offset: parseInt(offset as string),
    });
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * GET /fees/records/:id
 * Get a specific fee record with details
 */
router.get('/records/:id', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const record = await prisma.feeRecord.findUnique({
      where: { id: req.params.id },
      include: {
        student: {
          select: { id: true, name: true, admissionNo: true, class: true, section: true },
        },
        category: true,
        assignment: {
          include: { class: true },
        },
        override: true,
        payments: {
          include: { invoice: true },
        },
        ledgerEntries: true,
      },
    });

    if (!record) {
      return res.status(404).json({ error: 'Fee record not found' });
    }

    res.json(record);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * PUT /fees/records/:id
 * Update a fee record (status/notes only)
 */
router.put('/records/:id', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const { notes, status } = req.body ?? {};

    // Status is derived from real payments/voids. Writing it here used to let a
    // record say "paid" while its invoice and the ledger still showed unpaid.
    if (status !== undefined) {
      return res.status(400).json({
        error: 'Fee record status is derived from payments and cannot be edited directly. Record a payment or void/refund instead.',
      });
    }

    const updates: { notes?: string | null } = {};
    if (notes !== undefined) updates.notes = notes;

    const record = await updateFeeRecord(prisma, req.params.id, updates);

    res.json(record);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * POST /fees/records/:id/void
 * Archive (void) a fee record with a mandatory reason. Never hard-deletes:
 * financial history stays visible in reports; voided records are excluded from
 * balances and unique indexes ignore them so the charge can be re-billed.
 */
router.post('/records/:id/void', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const parsed = z
      .object({ reason: z.string().optional(), actor: z.string().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const actor = actorFromRequest(req) ?? parsed.data.actor?.trim() ?? null;
    const result = await voidFeeRecord(prisma, req.params.id, {
      reason: parsed.data.reason ?? '',
      actor,
    });
    res.json(result);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * DELETE /fees/records/:id
 * Retired: fee records are financial history and must never be hard-deleted.
 * Use POST /fees/records/:id/void with a reason instead.
 */
router.delete('/records/:id', authMiddleware, checkRole(['Admin']), async (_req: Request, res: Response) => {
  return res.status(405).json({
    error:
      'Fee records are archived, not deleted. Void the record with a reason via POST /fees/records/:id/void.',
  });
});

/**
 * STUDENT FEE OVERRIDES ENDPOINTS
 */

/**
 * POST /fees/students/:studentId/overrides
 * Create or update a student fee override
 */
router.post(
  '/students/:studentId/overrides',
  authMiddleware,
  checkRole(['Admin']),
  async (req: Request, res: Response) => {
    try {
      const { studentId } = req.params;
      const {
        categoryId,
        billingPeriod,
        overrideAmount,
        overrideDiscount,
        discountType,
        overrideReason,
        validFrom,
        validTo,
      } = req.body;
      const isWaiver = req.body.isWaiver === true || req.body.isWaiver === 'true';

      // Verify student and category exist
      const [student, category] = await Promise.all([
        prisma.student.findUnique({ where: { id: studentId } }),
        prisma.feeCategory.findUnique({ where: { id: categoryId } }),
      ]);

      if (!student) {
        return res.status(400).json({ error: 'Student not found' });
      }
      if (!category) {
        return res.status(400).json({ error: 'Category not found' });
      }

      const period = billingPeriod ? String(billingPeriod) : null;
      if (period) assertBillingPeriod(period);

      // Parse validity bounds up front so a malformed date is a clear 400 rather
      // than an Invalid Date reaching Prisma. `validTo: null` explicitly clears it;
      // omitting it keeps the existing value on update.
      const parseDateField = (value: any, field: string): Date => {
        const d = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(d.getTime())) throw new FeeError(400, `${field} must be a valid date.`);
        return d;
      };
      const requestedValidFrom =
        validFrom !== undefined && validFrom !== null && validFrom !== ''
          ? parseDateField(validFrom, 'validFrom')
          : undefined;
      const validToProvided = validTo !== undefined;
      const requestedValidTo: Date | null =
        validTo !== undefined && validTo !== null && validTo !== ''
          ? parseDateField(validTo, 'validTo')
          : null;
      if (
        requestedValidFrom &&
        requestedValidTo &&
        requestedValidFrom.getTime() > requestedValidTo.getTime()
      ) {
        return res.status(400).json({ error: 'validFrom cannot be after validTo.' });
      }

      if (overrideReason === undefined || overrideReason === null || overrideReason === '') {
        return res.status(400).json({ error: 'An override reason is required for audit purposes.' });
      }

      const hasAmount = overrideAmount !== undefined && overrideAmount !== null && overrideAmount !== '';
      const hasDiscount = overrideDiscount !== undefined && overrideDiscount !== null && overrideDiscount !== '';
      const discountKind = discountType ? String(discountType) : null;

      if (!hasAmount && !hasDiscount && !isWaiver) {
        return res.status(400).json({
          error: 'An override needs an amount, a discount, or an explicit waiver (isWaiver: true).',
        });
      }
      if (isWaiver && (hasAmount || hasDiscount)) {
        return res.status(400).json({
          error: 'A waiver cannot also set an amount or a discount. Remove them or clear isWaiver.',
        });
      }
      if (discountKind && !['percentage', 'fixed'].includes(discountKind)) {
        return res.status(400).json({ error: 'discountType must be "percentage" or "fixed".' });
      }
      if (hasDiscount && !discountKind) {
        return res.status(400).json({ error: 'discountType is required when overrideDiscount is set.' });
      }

      let amountValue: Prisma.Decimal | null = null;
      let discountValue: Prisma.Decimal | null = null;
      try {
        if (hasAmount) amountValue = money(overrideAmount);
        if (hasDiscount) discountValue = money(overrideDiscount);
      } catch {
        return res.status(400).json({ error: 'overrideAmount and overrideDiscount must be numeric.' });
      }
      if ((amountValue && amountValue.lt(0)) || (discountValue && discountValue.lt(0))) {
        return res.status(400).json({ error: 'Override amounts and discounts cannot be negative.' });
      }
      if (discountKind === 'percentage' && discountValue && discountValue.gt(100)) {
        return res.status(400).json({ error: 'A percentage discount cannot exceed 100.' });
      }

      // Standing overrides have billingPeriod NULL, and PostgreSQL treats NULLs as
      // distinct in unique indexes. Serialise create/update for this
      // (student, category, period) with a transaction-scoped advisory lock so two
      // concurrent saves cannot both miss the existing row and insert duplicates.
      const lockKey = `student-fee-override:${studentId}:${categoryId}:${period ?? 'standing'}`;
      const { saved, wasUpdate } = await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw<Array<{ locked: string }>>`
            SELECT pg_advisory_xact_lock(hashtext(${lockKey}))::text AS locked
          `;

          const existing = await tx.studentFeeOverride.findFirst({
            where: { studentId, categoryId, billingPeriod: period },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          });

          // Default start date when none is supplied: keep the existing value on
          // update; for a new period-scoped override use the start of that Dhaka
          // billing period (so charging that month uses it even if saved later);
          // for a new standing override start now.
          const effectiveValidFrom: Date =
            requestedValidFrom ??
            existing?.validFrom ??
            (period ? billingPeriodStartDate(period) : null) ??
            new Date();
          const effectiveValidTo: Date | null = validToProvided
            ? requestedValidTo
            : (existing?.validTo ?? null);
          if (effectiveValidTo && effectiveValidFrom.getTime() > effectiveValidTo.getTime()) {
            throw new FeeError(400, 'validFrom cannot be after validTo.');
          }

          const payload = {
            overrideAmount: amountValue,
            overrideDiscount: discountValue,
            discountType: discountKind,
            isWaiver,
            overrideReason: String(overrideReason),
            validFrom: effectiveValidFrom,
            validTo: effectiveValidTo,
          };

          const row = existing
            ? await tx.studentFeeOverride.update({
                where: { id: existing.id },
                data: { ...payload, updatedAt: new Date() },
                include: { student: true, category: true },
              })
            : await tx.studentFeeOverride.create({
                data: {
                  studentId,
                  categoryId,
                  billingPeriod: period,
                  ...payload,
                  approvedBy: (req as any).user?.id ?? null,
                },
                include: { student: true, category: true },
              });
          return { saved: row, wasUpdate: !!existing };
        },
        { timeout: 30000, maxWait: 15000 },
      );

      return res.status(wasUpdate ? 200 : 201).json(saved);
    } catch (error: any) {
      return sendError(res, error);
    }
  },
);

/**
 * GET /fees/students/:studentId/overrides
 * Get all fee overrides for a student
 */
router.get('/students/:studentId/overrides', authMiddleware, checkRole(['Admin']), async (req: Request, res: Response) => {
  try {
    const { studentId } = req.params;

    const overrides = await prisma.studentFeeOverride.findMany({
      where: { studentId },
      include: { category: true },
      orderBy: { createdAt: 'desc' },
    });

    res.json(overrides);
  } catch (error: any) {
    return sendError(res, error);
  }
});

/**
 * DELETE /fees/students/:studentId/overrides/:overrideId
 * Remove a fee override
 */
router.delete(
  '/students/:studentId/overrides/:overrideId',
  authMiddleware,
  checkRole(['Admin']),
  async (req: Request, res: Response) => {
    try {
      const { overrideId } = req.params;

      await prisma.studentFeeOverride.delete({
        where: { id: overrideId },
      });

      res.json({ message: 'Override deleted' });
    } catch (error: any) {
      if (error.code === 'P2025') {
        return res.status(404).json({ error: 'Override not found' });
      }
      return sendError(res, error);
    }
  }
);

export default router;
