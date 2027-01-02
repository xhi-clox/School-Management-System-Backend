import { Prisma, PrismaClient } from '@prisma/client';

export type Tx = Prisma.TransactionClient;

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const money = (v: any): Prisma.Decimal => new Prisma.Decimal(v ?? 0);
export const roundMoney = (v: any): Prisma.Decimal => money(v).toDecimalPlaces(2);
export const toNumber = (v: any): number => money(v).toNumber();

export const PAYMENT_METHODS = ['cash', 'bank_transfer', 'bkash', 'nagad', 'card', 'cheque'] as const;

/**
 * Canonicalise a payment method. Accepts case/space/hyphen variants and the
 * legacy `bank` alias (used by older UI code) as `bank_transfer`. Returns null
 * for anything unsupported so callers can reject it instead of silently
 * recording it as cash.
 */
export function normalizePaymentMethod(method: unknown): string | null {
  if (typeof method !== 'string') return null;
  const raw = method.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const canonical = raw === 'bank' ? 'bank_transfer' : raw;
  return (PAYMENT_METHODS as readonly string[]).includes(canonical) ? canonical : null;
}

export const DHAKA_TIME_ZONE = 'Asia/Dhaka';

/**
 * Calendar day in Asia/Dhaka as 'YYYY-MM-DD'. The server may run in UTC or any
 * other zone, so date-only decisions (due/overdue, academic year, "today") must
 * be made in the school's timezone instead of the host's local zone.
 */
export const dhakaDateKey = (d: Date = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: DHAKA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);

export const dhakaDateParts = (d: Date = new Date()): { year: number; month: number; day: number } => {
  const [year, month, day] = dhakaDateKey(d).split('-').map(Number);
  return { year, month, day };
};

/** Date-only values are persisted as UTC midnight so they do not drift. */
export const utcMidnight = (d: Date = new Date()): Date => {
  const { year, month, day } = dhakaDateParts(d);
  return new Date(Date.UTC(year, month - 1, day));
};

/** A void and a refund both remove money from the active total, but keep history. */
export const isVoided = (p: { status?: string | null }): boolean => {
  const status = p.status == null ? '' : String(p.status).toLowerCase();
  return status === 'voided' || status === 'refunded';
};

export const netPaid = (
  payments?: Array<{ amount: any; creditAmount?: any }>,
): Prisma.Decimal =>
  (payments ?? [])
    .filter((p: any) => !isVoided(p))
    // Only the part applied to the invoice counts as paid here; an overpayment
    // portion lives in StudentCredit until it is applied to another invoice.
    .reduce((s, p) => s.plus(money(p.amount).minus(money(p.creditAmount ?? 0))), money(0));

export const invoiceBalance = (
  inv: { totalAmount: any; status?: string | null },
  payments?: Array<{ amount: any }>,
): Prisma.Decimal => {
  // Voided invoices are retained for reports/audit but owe nothing.
  if (String(inv.status ?? '').toLowerCase() === 'voided') return money(0);
  return money(inv.totalAmount).minus(netPaid(payments));
};

/** Derived collection/aging state — NEVER persisted. status tells payment state, this tells aging. */
export type FeeState = 'PAID' | 'DUE' | 'OVERDUE';

export const getFeeState = (
  balance: any,
  dueDate?: Date | string | null,
  today: Date = new Date(),
): FeeState => {
  if (money(balance).lte(0)) return 'PAID';
  if (!dueDate) return 'DUE';
  const due = dueDate instanceof Date ? dueDate : new Date(dueDate);
  return dhakaDateKey(due) < dhakaDateKey(today) ? 'OVERDUE' : 'DUE';
};

/** Single-year session label based on the configured first month (July by default). */
export const academicYearForMonth = (year: number, month: number, startMonth = 7): string => {
  const firstMonth = Number.isInteger(startMonth) && startMonth >= 1 && startMonth <= 12 ? startMonth : 7;
  const start = month >= firstMonth ? year : year - 1;
  return String(start);
};

export const academicYearForDate = (d: Date, startMonth = 7): string => {
  const { year, month } = dhakaDateParts(d);
  return academicYearForMonth(year, month, startMonth);
};

export const academicYearForBillingPeriod = async (
  db: PrismaClient | Tx,
  billingPeriod: string,
): Promise<string | null> => {
  const match = billingPeriod.match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return academicYearForMonth(year, month, await getAcademicYearStartMonth(db));
};

export const getAcademicYearStartMonth = async (db: PrismaClient | Tx): Promise<number> => {
  const settings = await db.institute.findFirst({ select: { academicYearStartMonth: true } });
  const month = settings?.academicYearStartMonth ?? 7;
  return Number.isInteger(month) && month >= 1 && month <= 12 ? month : 7;
};

/**
 * Canonicalise accepted academic-year labels to the stored 'YYYY' form.
 * Legacy consecutive ranges such as '2026-27' map to their starting year.
 */
export const normalizeAcademicYear = (label?: string | null): string | null => {
  if (!label) return null;
  const s = String(label).trim().replace(/[০-৯]/g, (digit) => String('০১২৩৪৫৬৭৮৯'.indexOf(digit)));
  const m = s.match(/^(\d{4})\s*[-/–]\s*(\d{2,4})$/);
  if (m) {
    const start = Number(m[1]);
    let end = Number(m[2]);
    if (String(m[2]).length === 2) {
      end += Math.floor(start / 100) * 100;
      if (end <= start) end += 100;
    }
    if (end === start + 1) return String(start);
    return null;
  }
  const just = s.match(/^(\d{4})$/);
  if (just) return just[1];
  return null;
};

export interface EnrollmentContext {
  academicYear?: string | null;
  class: string;
  section?: string | null;
  roll?: number | null;
}

export interface AcademicEnrollment {
  academicYear: string;
  class: string;
  section?: string | null;
  roll?: number | null;
}

export const enrollmentForAcademicYear = <T extends AcademicEnrollment & { createdAt?: Date }>(
  student: EnrollmentContext,
  records: T[],
  academicYear?: string | null,
  examDate?: Date | string | null,
): T | EnrollmentContext | null => {
  const targetYear = normalizeAcademicYear(academicYear);
  if (!targetYear) return student;

  const recordsForYear = records
    .filter((record) => normalizeAcademicYear(record.academicYear) === targetYear)
    .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  if (examDate) {
    const asOf = examDate instanceof Date ? examDate : new Date(examDate);
    if (!Number.isNaN(asOf.getTime())) {
      const examEnrollment = recordsForYear.find(
        (record) => record.createdAt && record.createdAt >= asOf,
      );
      if (examEnrollment) return examEnrollment;

      const currentYear = normalizeAcademicYear(student.academicYear);
      if (currentYear === targetYear) return student;
      return recordsForYear[recordsForYear.length - 1] ?? null;
    }
  }

  const historical = recordsForYear[0];
  if (historical) return historical;

  const currentYear = normalizeAcademicYear(student.academicYear);
  return !currentYear || currentYear === targetYear ? student : null;
};

export const enrollmentForBillingPeriod = <
  T extends EnrollmentContext,
  R extends AcademicEnrollment & { createdAt: Date },
>(
  student: T,
  records: R[],
  billingPeriod: string,
  targetYear: string | null,
  currentAcademicYear: string,
): T | R | null => {
  if (!targetYear) return student;
  const period = billingPeriod.match(/^(\d{4})-(\d{2})$/);
  if (!period) return student;
  const periodStart = new Date(Date.UTC(Number(period[1]), Number(period[2]) - 1, 1));
  const recordsForYear = records
    .filter((record) => normalizeAcademicYear(record.academicYear) === targetYear)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const nextChange = recordsForYear.find((record) => record.createdAt >= periodStart);
  if (nextChange) return nextChange;

  if (normalizeAcademicYear(student.academicYear) === targetYear) return student;
  const lastChange = recordsForYear[recordsForYear.length - 1];
  if (lastChange) return lastChange;

  return !normalizeAcademicYear(student.academicYear) && targetYear === currentAcademicYear
    ? student
    : null;
};

export const billingMonthStr = (year: number, month: number): string =>
  `${year}-${String(month).padStart(2, '0')}`;

export const DEFAULT_FEE_DUE_DAY = 10;

/**
 * Due date for a billing period. Monthly fees fall due on the configured day of
 * that month (clamped to its last day); admission fees are due immediately.
 */
export const dueDateForBillingPeriod = (
  billingPeriod: string,
  dueDay: number = DEFAULT_FEE_DUE_DAY,
  now: Date = new Date(),
): Date | null => {
  if (/^\d{4}-ADM$/.test(billingPeriod)) {
    return utcMidnight(now);
  }
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(billingPeriod);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(Math.max(1, Math.trunc(dueDay || DEFAULT_FEE_DUE_DAY)), lastDay);
  return new Date(Date.UTC(year, month - 1, day));
};

export const parseBillingMonth = (value: string): { year: number; month: number } | null => {
  const m = /^(\d{4})-(\d{2})$/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
};

/**
 * Tuition resolution precedence:
 *   customAmount  >  discountPercent  >  FeeStructure.amount
 */
export const computeTuition = (
  baseAmount: any,
  customAmount?: any,
  discountPercent: number | null | undefined = 0,
): Prisma.Decimal => {
  if (customAmount != null && money(customAmount).gt(0)) return roundMoney(customAmount);
  const base = money(baseAmount);
  if (!base.gt(0)) return base;
  const pct = Number(discountPercent ?? 0);
  if (pct <= 0) return roundMoney(base);
  return base.times(1 - pct / 100).toDecimalPlaces(2);
};

const isAssignedApplicable = (
  a: { startMonth: number; startYear: number; endMonth?: number | null; endYear?: number | null },
  year: number,
  month: number,
): boolean => {
  const startsOk = a.startYear < year || (a.startYear === year && a.startMonth <= month);
  const endsOk = !a.endYear || a.endYear > year || (a.endYear === year && (!a.endMonth || a.endMonth >= month));
  return startsOk && endsOk;
};

export interface FeeStructureLike {
  id: string;
  amount: any;
  frequency?: string | null;
  isActive?: boolean;
  classId?: string | null;
  class?: { name: string; section: string } | null;
}

export interface AssignmentLike {
  id: string;
  studentId: string;
  discountPercent: number;
  customAmount?: any;
  startMonth: number;
  startYear: number;
  endMonth?: number | null;
  endYear?: number | null;
  feeStructure?: { amount: any } | null;
}

/** Best monthly fee structure for a student's class/section; prefers exact, falls back to global. */
export const findStructureForClass = (
  structures: FeeStructureLike[],
  className: string,
  section: string,
): FeeStructureLike | null => {
  const active = structures.filter((s) => s.isActive !== false && (!s.frequency || s.frequency === 'monthly'));
  const exact = active.find((s) => s.class && s.class.name === className && s.class.section === section);
  if (exact) return exact;
  const classOnly = active.find((s) => s.class && s.class.name === className && !s.classId);
  if (classOnly) return classOnly;
  return active.find((s) => !s.class && !s.classId) ?? null;
};

export interface TuitionResolution {
  finalAmount: Prisma.Decimal | null;
  reason: 'OK' | 'NO_STRUCTURE';
  base: Prisma.Decimal | null;
  customAmount: Prisma.Decimal | null;
  discountPercent: number;
  structureId: string | null;
  assignmentId: string | null;
}

export const resolveStudentTuition = (
  student: { id: string; class: string; section: string },
  structures: FeeStructureLike[],
  assignments: AssignmentLike[],
  year: number,
  month: number,
): TuitionResolution => {
  const structure = findStructureForClass(structures, student.class, student.section);
  const assignment = assignments.find(
    (a) => a.studentId === student.id && isAssignedApplicable(a, year, month),
  );

  const hasBase = !!structure || !!assignment?.feeStructure;
  if (!hasBase) {
    return {
      finalAmount: null,
      reason: 'NO_STRUCTURE',
      base: null,
      customAmount: null,
      discountPercent: 0,
      structureId: null,
      assignmentId: null,
    };
  }

  const customAmount = assignment?.customAmount != null ? money(assignment.customAmount) : null;
  const discountPercent = assignment ? Number(assignment.discountPercent ?? 0) : 0;
  const base = money(
    assignment ? (assignment.feeStructure?.amount ?? structure?.amount ?? 0) : structure!.amount,
  );
  const finalAmount = computeTuition(base, customAmount, discountPercent);

  return {
    finalAmount,
    reason: 'OK',
    base,
    customAmount,
    discountPercent,
    structureId: structure?.id ?? (assignment?.feeStructure as { id?: string } | null)?.id ?? null,
    assignmentId: assignment?.id ?? null,
  };
};

export const nextInvoiceNumber = async (
  tx: Tx,
  academicYear: string,
): Promise<{ invoiceNo: string; seq: number }> => {
  const scope = `invoice-${academicYear}`;
  const seq = await tx.numberSequence.upsert({
    where: { scope },
    update: { last: { increment: 1 } },
    create: { scope, last: 1 },
  });
  return { invoiceNo: `INV-${academicYear}-${String(seq.last).padStart(5, '0')}`, seq: seq.last };
};

/**
 * Allocate `count` consecutive invoice numbers in one round trip.
 *
 * Bulk generation would otherwise spend one upsert per student just to number its
 * invoice, which is hundreds of extra queries to Postgres. A single increment by
 * `count` hands out the whole block; the caller consumes it in order.
 */
export const nextInvoiceNumberBlock = async (
  tx: Tx,
  academicYear: string,
  count: number,
): Promise<{ invoiceNos: string[]; start: number }> => {
  if (count <= 0) return { invoiceNos: [], start: 0 };
  const scope = `invoice-${academicYear}`;
  const seq = await tx.numberSequence.upsert({
    where: { scope },
    update: { last: { increment: count } },
    create: { scope, last: count },
  });
  const end = seq.last;
  const start = end - count + 1;
  const invoiceNos: string[] = [];
  for (let n = start; n <= end; n += 1) {
    invoiceNos.push(`INV-${academicYear}-${String(n).padStart(5, '0')}`);
  }
  return { invoiceNos, start };
};

export const nextPaymentNumber = async (
  tx: Tx,
  academicYear: string,
): Promise<{ paymentNo: string; seq: number }> => {
  const scope = `payment-${academicYear}`;
  const seq = await tx.numberSequence.upsert({
    where: { scope },
    update: { last: { increment: 1 } },
    create: { scope, last: 1 },
  });
  return { paymentNo: `REC-${academicYear}-${String(seq.last).padStart(5, '0')}`, seq: seq.last };
};

/** Row lock on an invoice via SELECT ... FOR UPDATE. Throws 'Invoice not found'. */
export const lockInvoice = async (tx: Tx, invoiceId: string): Promise<void> => {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`,
  );
  if (!rows.length) throw new Error('Invoice not found');
};

/**
 * THE single writer of paidAmount/status. Recomputes from active (non-voided) payments.
 * Always passes running totals the amount is recomputed — never stored as an offset.
 */
export const recalcInvoiceTx = async (tx: Tx, invoiceId: string) => {
  const rows = await tx.$queryRaw<Array<{ total: string | number }>>(
    Prisma.sql`SELECT COALESCE(SUM(amount - "creditAmount"), 0) AS total FROM "Payment" WHERE "invoiceId" = ${invoiceId} AND (status IS NULL OR status = 'active')`,
  );
  const total = money(rows[0]?.total ?? 0);
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { totalAmount: true, status: true },
  });
  // A voided invoice stays voided; recalculation must never make it collectable again.
  const status =
    inv?.status === 'voided'
      ? 'voided'
      : total.gte(money(inv?.totalAmount ?? 0))
        ? 'paid'
        : total.gt(0)
          ? 'partial'
          : 'unpaid';
  return tx.invoice.update({
    where: { id: invoiceId },
    data: { paidAmount: total.toDecimalPlaces(2), status },
  });
};

export const logAudit = async (
  tx: Tx,
  entry: { action: string; entity?: string; entityId?: string; actor?: string; reason?: string; meta?: any },
): Promise<void> => {
  await tx.auditLog.create({
    data: {
      action: entry.action,
      entity: entry.entity ?? null,
      entityId: entry.entityId ?? null,
      actor: entry.actor ?? null,
      reason: entry.reason ?? null,
      meta: entry.meta ?? undefined,
    },
  });
};