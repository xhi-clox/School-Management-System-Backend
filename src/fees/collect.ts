import crypto, { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  FeeError,
  createFeeRecord,
  type Db,
  type DiscountType,
} from './records';
import {
  PAYMENT_METHODS,
  invoiceBalance,
  logAudit,
  money,
  netPaid,
  normalizePaymentMethod,
  roundMoney,
  type Tx,
} from './shared';
import { recordPaymentTx } from './payments';

const COLLECT_TX_OPTIONS = { timeout: 30000, maxWait: 15000 };

export interface CollectFeeRecordPaymentInput {
  amount: Prisma.Decimal;
  method: string;
  transactionRef?: string | null;
  date?: Date | null;
}

export interface CollectFeeRecordsInput {
  studentId: string;
  categoryIds: string[];
  billingPeriods: string[];
  amount?: Prisma.Decimal | null;
  discountType?: DiscountType;
  discountValue?: Prisma.Decimal | null;
  notes?: string | null;
  prorate?: boolean;
  existingInvoiceIds: string[];
  expectedTotal: Prisma.Decimal;
  payment?: CollectFeeRecordPaymentInput | null;
  idempotencyKey: string;
  actor: string | null;
}

export interface CollectFeeRecordsResult {
  collectionId: string;
  batchId: string;
  studentId: string;
  student: {
    id: string;
    name: string;
    admissionNo: string | null;
    class: string | null;
    section: string | null;
  };
  total: number;
  amountPaid: number;
  amountDue: number;
  records: Array<{
    id: string;
    studentId: string;
    categoryId: string;
    categoryName: string | null;
    billingPeriod: string;
    amount: number;
    status: string;
    invoiceId: string | null;
  }>;
  skipped: Array<{
    categoryId: string;
    categoryName: string | null;
    billingPeriod: string;
    feeRecordId: string;
    reason: string;
  }>;
  invoices: Array<{
    invoiceId: string;
    invoiceNo: string | null;
    feeRecordId: string | null;
    categoryId: string | null;
    categoryName: string | null;
    billingPeriod: string | null;
    totalAmount: number;
    paidAmount: number;
    previousBalance: number;
    appliedAmount: number;
    balance: number;
    status: string;
    state: 'Paid' | 'Partial' | 'Due';
    dueDate: string | null;
  }>;
  payments: Array<{
    id: string;
    invoiceId: string;
    paymentNo: string | null;
    amount: number;
    creditAmount: number;
    method: string;
    transactionRef: string | null;
    date: string;
    receivedBy: string | null;
    status: string;
    collectionId: string | null;
  }>;
  receipt: {
    collectionId: string;
    batchId: string;
    studentId: string;
    studentName: string;
    totalAmount: number;
    amountPaid: number;
    amountDue: number;
    method: string | null;
    transactionRef: string | null;
    date: string | null;
    receivedBy: string | null;
    paymentCount: number;
    paymentNos: string[];
    invoiceCount: number;
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function hashCollectRequest(input: CollectFeeRecordsInput): string {
  const normalized = {
    studentId: input.studentId,
    categoryIds: [...input.categoryIds].sort(),
    billingPeriods: [...input.billingPeriods].sort(),
    amount: input.amount != null ? money(input.amount).toFixed(2) : null,
    discountType: input.discountType ?? null,
    discountValue: input.discountValue != null ? money(input.discountValue).toFixed(2) : null,
    notes: input.notes?.trim() || null,
    prorate: input.prorate ?? null,
    existingInvoiceIds: [...input.existingInvoiceIds].sort(),
    expectedTotal: roundMoney(input.expectedTotal).toFixed(2),
    payment: input.payment
      ? {
          amount: roundMoney(input.payment.amount).toFixed(2),
          method:
            normalizePaymentMethod(input.payment.method) ??
            String(input.payment.method ?? '').trim().toLowerCase(),
          transactionRef: input.payment.transactionRef?.trim() || null,
          date: input.payment.date ? input.payment.date.toISOString() : null,
        }
      : null,
  };
  return crypto.createHash('sha256').update(canonicalJson(normalized)).digest('hex');
}

function billingSortKey(period: string | null | undefined): string {
  const value = String(period ?? '');
  // One-time/annual "YYYY-ADM" labels sort after the months of that year.
  return value.endsWith('-ADM') ? `${value.slice(0, 4)}-99` : value;
}

function assertUniqueIds(values: string[], label: string) {
  if (new Set(values).size !== values.length) {
    throw new FeeError(400, `Duplicate ${label} are not allowed.`);
  }
}

/**
 * Create missing bills for one student and optionally collect a payment across
 * the new bills plus existing unpaid invoices, all in one transaction.
 *
 * Idempotency is whole-request: a retry with the same Idempotency-Key and same
 * body returns the stored result; the same key with a different body is 409.
 */
export async function collectFeeRecords(
  db: Db,
  input: CollectFeeRecordsInput,
): Promise<CollectFeeRecordsResult> {
  if (typeof (db as any).$transaction === 'function') {
    return (db as PrismaClient).$transaction(
      (tx) => collectFeeRecordsCore(tx, input),
      COLLECT_TX_OPTIONS,
    );
  }
  return collectFeeRecordsCore(db as Tx, input);
}

async function collectFeeRecordsCore(
  tx: Tx,
  input: CollectFeeRecordsInput,
): Promise<CollectFeeRecordsResult> {
  const idempotencyKey = String(input.idempotencyKey ?? '').trim();
  if (!idempotencyKey) throw new FeeError(400, 'Idempotency-Key header is required.');
  if (idempotencyKey.length > 200) {
    throw new FeeError(400, 'Idempotency-Key must be at most 200 characters.');
  }

  assertUniqueIds(input.categoryIds, 'categoryIds');
  assertUniqueIds(input.billingPeriods, 'billingPeriods');
  assertUniqueIds(input.existingInvoiceIds, 'existingInvoiceIds');
  if (input.categoryIds.length * input.billingPeriods.length > 100) {
    throw new FeeError(400, 'Too many records requested (max 100 per submission).');
  }
  if (
    (input.categoryIds.length === 0 || input.billingPeriods.length === 0) &&
    input.existingInvoiceIds.length === 0
  ) {
    throw new FeeError(400, 'Choose at least one fee type/month or an existing unpaid bill.');
  }

  const requestHash = hashCollectRequest(input);

  // Serialize retries with the same key so only one request does the work.
  const lockKey = `fee-collect:${idempotencyKey}`;
  await tx.$queryRaw<Array<{ locked: string }>>`
    SELECT pg_advisory_xact_lock(hashtext(${lockKey}))::text AS locked
  `;

  const existingCollection = await tx.feeCollection.findUnique({ where: { idempotencyKey } });
  if (existingCollection) {
    if (existingCollection.requestHash !== requestHash) {
      throw new FeeError(409, 'Idempotency-Key was already used for a different fee collection request.');
    }
    return existingCollection.response as unknown as CollectFeeRecordsResult;
  }

  const student = await tx.student.findUnique({
    where: { id: input.studentId },
    select: {
      id: true,
      name: true,
      admissionNo: true,
      class: true,
      section: true,
      admissionDate: true,
    },
  });
  if (!student) throw new FeeError(404, 'Student not found.');

  const existingInvoiceIds = [...input.existingInvoiceIds];
  if (existingInvoiceIds.length > 0) {
    const basic = await tx.invoice.findMany({
      where: { id: { in: existingInvoiceIds } },
      select: { id: true, studentId: true, status: true, invoiceNo: true },
    });
    const found = new Map(basic.map((row) => [row.id, row]));
    for (const invoiceId of existingInvoiceIds) {
      const row = found.get(invoiceId);
      if (!row) throw new FeeError(404, `Invoice ${invoiceId} not found.`);
      if (row.studentId !== student.id) {
        throw new FeeError(400, `Invoice ${row.invoiceNo ?? row.id} belongs to another student.`);
      }
      if (String(row.status ?? '').toLowerCase() === 'voided') {
        throw new FeeError(400, `Invoice ${row.invoiceNo ?? row.id} is voided and cannot be collected.`);
      }
    }
  }

  const categories = input.categoryIds.length
    ? await tx.feeCategory.findMany({
        where: { id: { in: input.categoryIds } },
        select: { id: true, name: true, frequency: true },
      })
    : [];
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const oneTimeCategoryIds = new Set(
    categories.filter((category) => category.frequency === 'once').map((category) => category.id),
  );

  // Existing non-voided records make a combination already-billed. Skip those
  // (never create a second FeeRecord/Invoice for the same month + fee type);
  // callers collect such bills by passing their invoice ids in existingInvoiceIds.
  const existingRecords =
    input.categoryIds.length > 0 && input.billingPeriods.length > 0
      ? await tx.feeRecord.findMany({
          where: {
            studentId: student.id,
            status: { not: 'voided' },
            categoryId: { in: input.categoryIds },
            OR: [
              { billingPeriod: { in: input.billingPeriods } },
              ...(oneTimeCategoryIds.size > 0
                ? [{ categoryId: { in: [...oneTimeCategoryIds] } }]
                : []),
            ],
          },
          select: { id: true, categoryId: true, billingPeriod: true },
        })
      : [];
  const existingByKey = new Map(
    existingRecords.map((record) => [`${record.categoryId}::${record.billingPeriod}`, record]),
  );
  const existingOneTimeByCategory = new Map<string, (typeof existingRecords)[number]>();
  for (const record of existingRecords) {
    if (oneTimeCategoryIds.has(record.categoryId) && !existingOneTimeByCategory.has(record.categoryId)) {
      existingOneTimeByCategory.set(record.categoryId, record);
    }
  }

  const batchId = `batch_${randomUUID()}`;
  const collectionId = `col_${randomUUID()}`;

  const createdRecords: Array<{
    result: Awaited<ReturnType<typeof createFeeRecord>>;
    categoryId: string;
    categoryName: string | null;
  }> = [];
  const skipped: CollectFeeRecordsResult['skipped'] = [];

  for (const categoryId of input.categoryIds) {
    const categoryName = categoryById.get(categoryId)?.name ?? null;
    for (const billingPeriod of input.billingPeriods) {
      const existingOneTime = oneTimeCategoryIds.has(categoryId)
        ? existingOneTimeByCategory.get(categoryId)
        : undefined;
      const existingRecord =
        existingOneTime ?? existingByKey.get(`${categoryId}::${billingPeriod}`);
      if (existingRecord) {
        skipped.push({
          categoryId,
          categoryName,
          billingPeriod,
          feeRecordId: existingRecord.id,
          reason: existingOneTime
            ? `Already has a one-time ${categoryName ?? 'fee'} charge (${existingRecord.billingPeriod}).`
            : `Already has a ${categoryName ?? 'fee'} record for ${billingPeriod}.`,
        });
        continue;
      }

      const result = await createFeeRecord(tx, {
        studentId: input.studentId,
        categoryId,
        billingPeriod,
        source: 'manual',
        amountOverride: input.amount ?? null,
        discountType: input.discountType ?? null,
        discountValue: input.discountValue ?? null,
        notes: input.notes ?? null,
        prorate: input.prorate,
        batchId,
        applyCredit: false,
        actor: input.actor,
      });
      createdRecords.push({ result, categoryId, categoryName });
    }
  }

  // Lock every target invoice in one deterministic id order before reading
  // balances or writing payments, avoiding deadlocks and overpayment races.
  const allTargetInvoiceIds = [
    ...new Set([
      ...createdRecords
        .map(({ result }) => result.invoiceId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ...existingInvoiceIds,
    ]),
  ];
  if (allTargetInvoiceIds.length === 0 && createdRecords.length === 0) {
    throw new FeeError(
      400,
      'Nothing to create or collect: those bills already exist and no unpaid invoice was selected.',
    );
  }
  const sortedTargetIds = [...allTargetInvoiceIds].sort();
  if (sortedTargetIds.length > 0) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(sortedTargetIds)}) ORDER BY id FOR UPDATE`,
    );
    if (locked.length !== sortedTargetIds.length) {
      throw new FeeError(404, 'One of the selected invoices no longer exists.');
    }
  }

  const targetInvoices = sortedTargetIds.length
    ? await tx.invoice.findMany({
        where: { id: { in: sortedTargetIds } },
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
      })
    : [];

  const targets = targetInvoices
    .map((invoice) => {
      if (invoice.studentId !== student.id) {
        throw new FeeError(400, `Invoice ${invoice.invoiceNo ?? invoice.id} belongs to another student.`);
      }
      if (String(invoice.status ?? '').toLowerCase() === 'voided') {
        throw new FeeError(400, `Invoice ${invoice.invoiceNo ?? invoice.id} is voided and cannot be collected.`);
      }
      const paidAmountBefore = roundMoney(netPaid(invoice.payments));
      const balanceBefore = roundMoney(invoiceBalance(invoice, invoice.payments));
      if (balanceBefore.lte(0)) {
        throw new FeeError(409, `Invoice ${invoice.invoiceNo ?? invoice.id} is already fully paid.`);
      }
      const billingPeriod =
        invoice.migrationFeeRecord?.billingPeriod ?? invoice.billingMonth ?? null;
      return {
        invoice,
        invoiceId: invoice.id,
        invoiceNo: invoice.invoiceNo,
        feeRecordId: invoice.migrationFeeRecordId ?? invoice.migrationFeeRecord?.id ?? null,
        categoryId: invoice.migrationFeeRecord?.categoryId ?? null,
        categoryName:
          invoice.migrationFeeRecord?.category.name ?? invoice.items[0]?.name ?? invoice.type,
        billingPeriod,
        totalAmount: roundMoney(invoice.totalAmount),
        paidAmountBefore,
        balanceBefore,
        appliedAmount: money(0),
      };
    })
    // Allocate oldest billing period first (server-side authority).
    .sort((a, b) => {
      const byPeriod = billingSortKey(a.billingPeriod).localeCompare(billingSortKey(b.billingPeriod));
      if (byPeriod !== 0) return byPeriod;
      const byCategory = String(a.categoryName ?? '').localeCompare(String(b.categoryName ?? ''));
      if (byCategory !== 0) return byCategory;
      return a.invoiceId.localeCompare(b.invoiceId);
    });

  const actualTotal = roundMoney(
    targets.reduce((sum, target) => sum.plus(target.balanceBefore), money(0)),
  );
  const expectedTotal = roundMoney(money(input.expectedTotal));
  if (!expectedTotal.equals(actualTotal)) {
    throw new FeeError(
      409,
      `Expected total (${expectedTotal.toFixed(2)}) does not match the current total due (${actualTotal.toFixed(2)}). Refresh the preview and try again.`,
    );
  }

  let paymentAmount = money(0);
  let methodNormalized: string | null = null;
  let paymentDate: Date | null = null;
  let transactionRef: string | null = null;
  if (input.payment) {
    methodNormalized = normalizePaymentMethod(input.payment.method);
    if (!methodNormalized) {
      throw new FeeError(
        400,
        `Unsupported payment method "${input.payment.method}". Allowed: ${PAYMENT_METHODS.join(', ')}.`,
      );
    }
    paymentAmount = roundMoney(money(input.payment.amount));
    if (paymentAmount.lt('0.01')) {
      throw new FeeError(400, 'Payment amount must be at least 0.01.');
    }
    if (paymentAmount.gt(actualTotal)) {
      throw new FeeError(400, 'Payment amount cannot exceed the total due. Advance payments are not allowed.');
    }
    paymentDate = input.payment.date ?? new Date();
    if (Number.isNaN(paymentDate.getTime())) {
      throw new FeeError(400, 'date must be a valid date.');
    }
    if (paymentDate.getTime() > Date.now()) {
      throw new FeeError(400, 'Payment date cannot be in the future.');
    }
    transactionRef = input.payment.transactionRef?.trim() || null;
  }

  const createdPayments: Array<Awaited<ReturnType<typeof recordPaymentTx>>> = [];
  let remaining = roundMoney(paymentAmount);
  if (input.payment && methodNormalized && paymentDate) {
    for (const target of targets) {
      if (remaining.lte(0)) break;
      if (target.balanceBefore.lte(0)) continue;
      const allocation = roundMoney(
        remaining.gt(target.balanceBefore) ? target.balanceBefore : remaining,
      );
      if (allocation.lt('0.01')) continue;
      const payment = await recordPaymentTx(tx, {
        invoiceId: target.invoiceId,
        amount: allocation,
        method: methodNormalized,
        transactionRef,
        date: paymentDate,
        actor: input.actor,
        idempotencyKey: null,
        collectionId,
        allowOverpayment: false,
      });
      target.appliedAmount = allocation;
      remaining = roundMoney(remaining.minus(allocation));
      createdPayments.push(payment);
    }
    if (remaining.gt(0)) {
      throw new FeeError(409, 'Payment could not be fully allocated to the selected bills.');
    }
  }

  const finalInvoices = sortedTargetIds.length
    ? await tx.invoice.findMany({
        where: { id: { in: sortedTargetIds } },
        select: { id: true, status: true, paidAmount: true },
      })
    : [];
  const finalInvoiceById = new Map(finalInvoices.map((row) => [row.id, row]));

  const createdRecordIds = createdRecords.map(({ result }) => result.record.id);
  const finalRecords = createdRecordIds.length
    ? await tx.feeRecord.findMany({
        where: { id: { in: createdRecordIds } },
        select: { id: true, status: true },
      })
    : [];
  const finalRecordById = new Map(finalRecords.map((row) => [row.id, row]));

  const records = createdRecords.map(({ result, categoryId, categoryName }) => ({
    id: result.record.id,
    studentId: result.record.studentId,
    categoryId,
    categoryName,
    billingPeriod: result.record.billingPeriod,
    amount: roundMoney(result.record.amount).toNumber(),
    status: finalRecordById.get(result.record.id)?.status ?? result.record.status,
    invoiceId: result.invoiceId ?? null,
  }));

  const invoices = targets.map((target) => {
    const finalInvoice = finalInvoiceById.get(target.invoiceId);
    const paidNow = roundMoney(target.paidAmountBefore.plus(target.appliedAmount));
    const balance = roundMoney(target.balanceBefore.minus(target.appliedAmount));
    const state: 'Paid' | 'Partial' | 'Due' = balance.lte(0)
      ? 'Paid'
      : paidNow.gt(0)
        ? 'Partial'
        : 'Due';
    return {
      invoiceId: target.invoiceId,
      invoiceNo: target.invoiceNo,
      feeRecordId: target.feeRecordId,
      categoryId: target.categoryId,
      categoryName: target.categoryName,
      billingPeriod: target.billingPeriod,
      totalAmount: target.totalAmount.toNumber(),
      paidAmount: roundMoney(finalInvoice?.paidAmount ?? paidNow).toNumber(),
      previousBalance: target.balanceBefore.toNumber(),
      appliedAmount: target.appliedAmount.toNumber(),
      balance: balance.toNumber(),
      status: finalInvoice?.status ?? (state === 'Paid' ? 'paid' : state === 'Partial' ? 'partial' : 'unpaid'),
      state,
      dueDate: target.invoice.dueDate ? target.invoice.dueDate.toISOString() : null,
    };
  });

  const payments = createdPayments.map((payment) => ({
    id: payment.id,
    invoiceId: payment.invoiceId,
    paymentNo: payment.paymentNo,
    amount: roundMoney(payment.amount).toNumber(),
    creditAmount: roundMoney(payment.creditAmount ?? 0).toNumber(),
    method: payment.method,
    transactionRef: payment.transactionRef,
    date: payment.date.toISOString(),
    receivedBy: payment.receivedBy,
    status: payment.status,
    collectionId: payment.collectionId,
  }));

  const amountDue = roundMoney(actualTotal.minus(paymentAmount));
  const receipt: CollectFeeRecordsResult['receipt'] = {
    collectionId,
    batchId,
    studentId: student.id,
    studentName: student.name,
    totalAmount: actualTotal.toNumber(),
    amountPaid: paymentAmount.toNumber(),
    amountDue: amountDue.toNumber(),
    method: methodNormalized,
    transactionRef,
    date: paymentDate ? paymentDate.toISOString() : null,
    receivedBy: input.actor,
    paymentCount: payments.length,
    paymentNos: payments.map((payment) => payment.paymentNo).filter((no): no is string => Boolean(no)),
    invoiceCount: invoices.length,
  };

  const result: CollectFeeRecordsResult = {
    collectionId,
    batchId,
    studentId: student.id,
    student: {
      id: student.id,
      name: student.name,
      admissionNo: student.admissionNo,
      class: student.class,
      section: student.section,
    },
    total: actualTotal.toNumber(),
    amountPaid: paymentAmount.toNumber(),
    amountDue: amountDue.toNumber(),
    records,
    skipped,
    invoices,
    payments,
    receipt,
  };

  await tx.feeCollection.create({
    data: {
      id: collectionId,
      idempotencyKey,
      requestHash,
      studentId: student.id,
      batchId,
      totalAmount: actualTotal,
      response: result as unknown as Prisma.InputJsonValue,
    },
  });

  await logAudit(tx, {
    action: 'fee_collection.create',
    entity: 'FeeCollection',
    entityId: collectionId,
    actor: input.actor ?? undefined,
    reason: input.notes?.trim() || undefined,
    meta: {
      batchId,
      studentId: student.id,
      total: actualTotal.toNumber(),
      amountPaid: paymentAmount.toNumber(),
      amountDue: amountDue.toNumber(),
      createdRecords: records.length,
      skippedRecords: skipped.length,
      invoiceCount: invoices.length,
      paymentCount: payments.length,
    },
  });

  return result;
}
