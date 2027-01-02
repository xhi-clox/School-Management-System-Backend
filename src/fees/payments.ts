import { Prisma } from '@prisma/client';
import {
  HttpError,
  academicYearForDate,
  getAcademicYearStartMonth,
  lockInvoice,
  logAudit,
  money,
  netPaid,
  nextPaymentNumber,
  recalcInvoiceTx,
  roundMoney,
  type Tx,
} from './shared';
import { refreshRecordStatus } from './records';

/**
 * Keep the admission status in step with payments on admission / package
 * charges. Reversing a payment (void/refund) must never undo an admission that
 * already completed when `allowDemotion` is false.
 */
export async function syncAdmissionPaymentState(
  tx: Prisma.TransactionClient,
  studentId: string,
  options: { allowDemotion?: boolean } = {},
) {
  const { allowDemotion = true } = options;
  const student = await tx.student.findUnique({
    where: { id: studentId },
    select: { status: true, admissionStatus: true },
  });
  if (!student || student.admissionStatus === 'exempted') return;
  // Reversing a payment (void/refund) must never undo an admission that already
  // completed: the student remains enrolled/active regardless of the reversal.
  if (!allowDemotion && student.admissionStatus === 'completed') return;

  const admissionCategory = await tx.feeCategory.findUnique({
    where: { code: 'ADMISSION' },
    select: { id: true },
  });
  const admissionRecords = admissionCategory
    ? await tx.feeRecord.findMany({
        where: { studentId, categoryId: admissionCategory.id, status: { not: 'voided' } },
        select: { id: true, amount: true },
      })
    : [];
  const invoiceClauses: Prisma.InvoiceWhereInput[] = [{ type: { in: ['admission', 'package_fee'] } }];
  if (admissionRecords.length > 0) {
    invoiceClauses.push({ migrationFeeRecordId: { in: admissionRecords.map((record) => record.id) } });
  }
  const invoices = await tx.invoice.findMany({
    where: { studentId, status: { not: 'voided' }, OR: invoiceClauses },
    select: {
      totalAmount: true,
      payments: { select: { amount: true, creditAmount: true, status: true } },
    },
  });
  if (invoices.length === 0 && admissionRecords.length === 0) return;

  const totalDue = invoices.length > 0
    ? invoices.reduce((total, invoice) => total.plus(invoice.totalAmount), money(0))
    : admissionRecords.reduce((total, record) => total.plus(record.amount), money(0));
  const totalPaid = invoices.reduce(
    (total, invoice) => total.plus(netPaid(invoice.payments)),
    money(0),
  );
  const fullyPaid = totalPaid.gte(totalDue);
  let status = student.status;
  if (student.status === 'pending_payment' && (totalPaid.gt(0) || totalDue.lte(0))) {
    status = 'Active';
  } else if (allowDemotion && student.status === 'Active' && totalDue.gt(0) && totalPaid.lte(0)) {
    status = 'pending_payment';
  }

  await tx.student.update({
    where: { id: studentId },
    data: {
      ...(status !== student.status ? { status } : {}),
      // Payment reversals only ever upgrade admissionStatus; they never demote
      // a student who was already admitted.
      admissionStatus: fullyPaid ? 'completed' : allowDemotion ? 'pending' : student.admissionStatus,
    },
  });
}

export interface RecordPaymentTxInput {
  invoiceId: string;
  amount: Prisma.Decimal;
  /** Canonical method from normalizePaymentMethod(). */
  method: string;
  transactionRef?: string | null;
  date: Date;
  actor: string | null;
  /** Optional per-payment key (existing single POST /payments flow). */
  idempotencyKey?: string | null;
  /** Set when this payment is part of a create-and-collect request. */
  collectionId?: string | null;
  /**
   * Existing POST /payments behaviour accepts overpayments and turns the excess
   * into StudentCredit. Collections pass false: no advance payments.
   */
  allowOverpayment?: boolean;
}

const DEFAULT_IDEMPOTENCY_CONFLICT =
  'Idempotency-Key was already used for a different payment.';

/**
 * The single payment writer used by POST /payments and POST /fees/records/collect.
 * Must be called inside a transaction. Caller supplies a locked-safe flow; this
 * function also takes the invoice row lock itself (re-entrant in the same tx).
 */
export async function recordPaymentTx(
  tx: Tx,
  input: RecordPaymentTxInput,
) {
  const idempotencyKey = input.idempotencyKey ?? null;
  const allowOverpayment = input.allowOverpayment !== false;
  const amount = roundMoney(money(input.amount));
  const transactionRef = input.transactionRef ?? undefined;
  const idempotencyMatches = (existing: { invoiceId: string; amount: any }) =>
    existing.invoiceId === input.invoiceId &&
    money(existing.amount).toDecimalPlaces(2).equals(amount);

  if (idempotencyKey) {
    const existing = await tx.payment.findUnique({ where: { idempotencyKey } });
    if (existing) {
      // Same key = retry of the same request. Reusing it for another invoice
      // or amount is a client bug and must not silently return the old receipt.
      if (!idempotencyMatches(existing)) {
        throw new HttpError(409, DEFAULT_IDEMPOTENCY_CONFLICT);
      }
      return existing;
    }
  }

  await lockInvoice(tx, input.invoiceId);
  if (idempotencyKey) {
    // Re-check under the invoice lock: a concurrent duplicate request that
    // started before the first one committed would otherwise see the new
    // payment in the balance sum below and fail with "exceeds balance"
    // instead of returning the receipt it already created.
    const existingAfterLock = await tx.payment.findUnique({ where: { idempotencyKey } });
    if (existingAfterLock) {
      if (!idempotencyMatches(existingAfterLock)) {
        throw new HttpError(409, DEFAULT_IDEMPOTENCY_CONFLICT);
      }
      return existingAfterLock;
    }
  }

  const invoice = await tx.invoice.findUnique({
    where: { id: input.invoiceId },
    select: {
      id: true,
      studentId: true,
      totalAmount: true,
      paidAmount: true,
      status: true,
      type: true,
      academicYear: true,
      migrationFeeRecordId: true,
      // Joined in rather than fetched separately so the ledger entry below can be
      // attributed without another round trip inside the transaction.
      migrationFeeRecord: {
        select: {
          id: true,
          categoryId: true,
          billingPeriod: true,
          category: { select: { code: true } },
        },
      },
    },
  });
  if (!invoice) throw new HttpError(404, 'Invoice not found');
  if (String(invoice.status ?? '').toLowerCase() === 'voided') {
    throw new HttpError(409, 'This invoice is voided and cannot accept payments.');
  }

  // Sum active payments under the invoice lock rather than trusting the
  // denormalised paidAmount, which can lag behind concurrent writes.
  const paidRows = await tx.$queryRaw<Array<{ total: string | number }>>(
    Prisma.sql`SELECT COALESCE(SUM(amount - "creditAmount"), 0) AS total FROM "Payment" WHERE "invoiceId" = ${input.invoiceId} AND (status IS NULL OR status = 'active')`,
  );
  const activePaid = money(paidRows[0]?.total ?? 0);
  const remaining = roundMoney(money(invoice.totalAmount).minus(activePaid));
  if (!allowOverpayment) {
    if (remaining.lte(0)) {
      throw new HttpError(409, 'This invoice is already fully paid.');
    }
    if (amount.gt(remaining)) {
      throw new HttpError(409, 'Payment amount exceeds the remaining invoice balance.');
    }
  }
  // Overpayments are accepted: the part that settles the invoice is applied
  // immediately, and any excess becomes advance credit for the student.
  const applied = remaining.gt(0) ? roundMoney(amount.gt(remaining) ? remaining : amount) : money(0);
  const creditAdded = roundMoney(amount.minus(applied));

  const academicYear =
    invoice.academicYear ?? academicYearForDate(new Date(), await getAcademicYearStartMonth(tx));
  const { paymentNo } = await nextPaymentNumber(tx, academicYear);

  const payment = await tx.payment.create({
    data: {
      invoiceId: input.invoiceId,
      amount,
      creditAmount: creditAdded,
      method: input.method,
      transactionRef,
      receivedBy: input.actor,
      paymentNo,
      idempotencyKey: idempotencyKey || null,
      collectionId: input.collectionId ?? null,
      date: input.date,
      // Link back to the category fee record so its status can be derived.
      feeRecordId: invoice.migrationFeeRecordId ?? null,
    },
  });

  await recalcInvoiceTx(tx, input.invoiceId);

  // Keep any linked FeeRecord status in step with real payments
  // (partial vs paid vs waived) rather than assuming a full settlement.
  if (invoice.migrationFeeRecordId) {
    await refreshRecordStatus(tx, invoice.migrationFeeRecordId);
  }

  if (creditAdded.gt(0)) {
    await tx.studentCredit.upsert({
      where: { studentId: invoice.studentId },
      update: { balance: { increment: creditAdded } },
      create: { studentId: invoice.studentId, balance: creditAdded },
    });
  }

  const isAdmissionCharge =
    invoice.type === 'admission' ||
    invoice.type === 'package_fee' ||
    invoice.migrationFeeRecord?.category.code.toUpperCase() === 'ADMISSION';
  if (isAdmissionCharge) await syncAdmissionPaymentState(tx, invoice.studentId);

  // A bridged invoice is a category fee, so tag the income row the same way the
  // admission flow does; otherwise category fee reports cannot attribute it.
  const bridgedRecord = invoice.migrationFeeRecord ?? null;
  const ledgerBase = {
    referenceInvoice: input.invoiceId,
    paymentId: payment.id,
    studentId: invoice.studentId,
    feeRecordId: bridgedRecord?.id ?? null,
    feeCategoryId: bridgedRecord?.categoryId ?? null,
    billingPeriod: bridgedRecord?.billingPeriod ?? null,
    date: input.date,
  };
  if (applied.gt(0)) {
    await tx.ledgerEntry.create({
      data: {
        type: 'income',
        category: isAdmissionCharge ? 'admission_fee' : 'fee_collection',
        amount: applied,
        ...ledgerBase,
      },
    });
  }
  if (creditAdded.gt(0)) {
    await tx.ledgerEntry.create({
      data: {
        type: 'income',
        category: 'advance_payment',
        amount: creditAdded,
        ...ledgerBase,
      },
    });
  }

  await logAudit(tx, {
    action: 'payment.create',
    entity: 'Payment',
    entityId: paymentNo ?? payment.id,
    actor: input.actor ?? undefined,
    reason: `Payment of ${amount.toNumber()} on invoice ${input.invoiceId}`,
    meta: {
      invoiceId: input.invoiceId,
      amount: amount.toNumber(),
      appliedAmount: applied.toNumber(),
      creditAdded: creditAdded.toNumber(),
      method: input.method,
      ...(input.collectionId ? { collectionId: input.collectionId } : {}),
    },
  });

  return payment;
}
