import { Prisma, PrismaClient } from '@prisma/client';
import {
  academicYearForMonth,
  academicYearForBillingPeriod,
  academicYearForDate,
  dhakaDateKey,
  dhakaDateParts,
  dueDateForBillingPeriod,
  DEFAULT_FEE_DUE_DAY,
  enrollmentForBillingPeriod,
  getAcademicYearStartMonth,
  invoiceBalance,
  logAudit,
  money,
  netPaid,
  nextInvoiceNumber,
  recalcInvoiceTx,
  roundMoney,
  type EnrollmentContext,
} from './shared';
import type { Tx } from './shared';

/**
 * Single source of truth for the category-driven fee system.
 *
 * Both "Add Fee Record" (manual) and "Generate Monthly Fees" (bulk) call the
 * functions in this module, so category validation, class-assignment lookup,
 * amount resolution, duplicate detection and ledger integration can never drift
 * apart between the two entry points.
 */

export type Db = PrismaClient | Prisma.TransactionClient;

export class FeeError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'FeeError';
  }
}

/** Billing period is YYYY-MM today; the shape stays string-based so term periods can be added later. */
export const BILLING_PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
export const ADMISSION_PERIOD_RE = /^(\d{4})-ADM$/;

export function assertBillingPeriod(period: string): string {
  if (!BILLING_PERIOD_RE.test(period) && !ADMISSION_PERIOD_RE.test(period)) {
    throw new FeeError(400, `Invalid billing period "${period}". Expected YYYY-MM (e.g. 2026-10).`);
  }
  return period;
}

export function isBillingPeriodBeforeAdmission(admissionDate: Date | string, billingPeriod: string): boolean {
  const period = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(billingPeriod);
  if (!period) return false;
  const admission = new Date(admissionDate);
  if (Number.isNaN(admission.getTime())) {
    throw new FeeError(400, 'Student admission date is invalid; billing cannot be calculated safely.');
  }
  const admitted = dhakaDateParts(admission);
  const billingYear = Number(period[1]);
  const billingMonth = Number(period[2]);
  return billingYear < admitted.year || (billingYear === admitted.year && billingMonth < admitted.month);
}

export type DiscountType = 'percentage' | 'fixed' | null;

/** How a FeeRecord's amount was chosen. Stored on the record for reporting/audit. */
export type AmountSource = 'manual' | 'override' | 'default';

/** Per-student policy for monthly fees in the month the student is admitted. */
export type AdmissionProrationMode = 'prorate' | 'full' | 'next_month';
export const ADMISSION_PRORATION_MODES: readonly AdmissionProrationMode[] = [
  'prorate',
  'full',
  'next_month',
];
export function normalizeAdmissionProrationMode(value: unknown): AdmissionProrationMode {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return s === 'full' || s === 'next_month' ? s : 'prorate';
}

export interface OverrideLike {
  id?: string;
  billingPeriod?: string | null;
  overrideAmount: Prisma.Decimal | null;
  overrideDiscount: Prisma.Decimal | null;
  discountType: DiscountType;
  isWaiver: boolean;
  overrideReason: string;
}

/** Maps a StudentFeeOverride row to the shape the resolver expects. */
export function toOverrideInput(override: {
  id?: string;
  billingPeriod?: string | null;
  overrideAmount: Prisma.Decimal | null;
  overrideDiscount: Prisma.Decimal | null;
  discountType: string | null;
  isWaiver: boolean;
  overrideReason: string;
}): OverrideLike {
  return {
    id: override.id,
    billingPeriod: override.billingPeriod ?? null,
    overrideAmount: override.overrideAmount,
    overrideDiscount: override.overrideDiscount,
    discountType: (override.discountType as DiscountType) ?? null,
    isWaiver: override.isWaiver,
    overrideReason: override.overrideReason,
  };
}

/** The override that a manual ad-hoc adjustment bypassed; snapshotted for UI + audit. */
export interface BypassedOverrideInfo {
  id: string | null;
  scope: 'standing' | 'period';
  billingPeriod: string | null;
  isWaiver: boolean;
  overrideAmount: Prisma.Decimal | null;
  overrideDiscount: Prisma.Decimal | null;
  discountType: DiscountType;
  overrideReason: string;
}

/** JSON-friendly (number) version of BypassedOverrideInfo for preview responses. */
export interface BypassedOverrideSummary {
  id: string | null;
  scope: 'standing' | 'period';
  billingPeriod: string | null;
  isWaiver: boolean;
  overrideAmount: number | null;
  overrideDiscount: number | null;
  discountType: DiscountType;
  overrideReason: string;
}

function bypassedFromOverride(override: OverrideLike): BypassedOverrideInfo {
  return {
    id: override.id ?? null,
    scope: override.billingPeriod ? 'period' : 'standing',
    billingPeriod: override.billingPeriod ?? null,
    isWaiver: override.isWaiver,
    overrideAmount: override.overrideAmount ?? null,
    overrideDiscount: override.overrideDiscount ?? null,
    discountType: override.discountType ?? null,
    overrideReason: override.overrideReason,
  };
}

export function toBypassedOverrideSummary(
  info: BypassedOverrideInfo | null | undefined,
): BypassedOverrideSummary | null {
  if (!info) return null;
  return {
    id: info.id,
    scope: info.scope,
    billingPeriod: info.billingPeriod,
    isWaiver: info.isWaiver,
    overrideAmount: info.overrideAmount != null ? money(info.overrideAmount).toNumber() : null,
    overrideDiscount: info.overrideDiscount != null ? money(info.overrideDiscount).toNumber() : null,
    discountType: info.discountType,
    overrideReason: info.overrideReason,
  };
}

/**
 * Only isWaiver or an explicit zero override amount waives a fee. A null amount
 * alone means "no amount override" (e.g. a discount-only override).
 */
export function isWaivingOverride(
  override: Pick<OverrideLike, 'isWaiver' | 'overrideAmount'> | null | undefined,
): boolean {
  if (!override) return false;
  if (override.isWaiver) return true;
  return override.overrideAmount != null && money(override.overrideAmount).lte(0);
}

export interface AmountInput {
  /** Amount from the class/category assignment. */
  assignmentAmount: Prisma.Decimal;
  /** Explicit per-record override supplied by an authorised admin. */
  manualOverride?: Prisma.Decimal | null;
  /** Explicit discount supplied by an authorised admin. */
  manualDiscountType?: DiscountType;
  manualDiscountValue?: Prisma.Decimal | null;
  /** Active StudentFeeOverride (period-specific or standing). */
  override?: OverrideLike | null;
  /** Proration is explicit and traceable, never implicit. */
  proration?: { type: string; days: number; totalDays: number } | null;
}

export interface AmountResolution {
  /** Assignment amount, preserved on the record for audit. */
  assignmentAmount: Prisma.Decimal;
  /** Chosen base before proration/discount (assignment, override or manual amount). */
  baseAmount: Prisma.Decimal;
  /** Amount after proration but before discount. */
  subtotal: Prisma.Decimal;
  discountType: DiscountType;
  discountValue: Prisma.Decimal | null;
  discountAmount: Prisma.Decimal;
  /** What the student is actually charged. */
  finalAmount: Prisma.Decimal;
  wasOverridden: boolean;
  overrideReason: string | null;
  /** Where the base charge came from. */
  amountSource: AmountSource;
  /** True only when a StudentFeeOverride actually produced the charge. */
  overrideApplied: boolean;
  /** The active override ignored because a manual adjustment won. */
  bypassedOverride: BypassedOverrideInfo | null;
  /** True when admission-month billing is deferred to the next month. */
  billingDeferred: boolean;
  prorationType: string | null;
  proratedDays: number | null;
  totalDays: number | null;
}

function computeDiscount(
  subtotal: Prisma.Decimal,
  type: DiscountType,
  value: Prisma.Decimal | null | undefined,
): Prisma.Decimal {
  if (!type || value == null) return money(0);
  if (type === 'percentage') {
    const pct = money(value);
    if (pct.lte(0)) return money(0);
    // Clamp so a bad value can never produce negative money.
    if (pct.gte(100)) return roundMoney(subtotal);
    return roundMoney(subtotal.times(pct).dividedBy(100));
  }
  // fixed
  const fixed = money(value);
  if (fixed.lte(0)) return money(0);
  return fixed.gt(subtotal) ? roundMoney(subtotal) : roundMoney(fixed);
}

/**
 * Resolve the chargeable amount. Precedence:
 *   1. Explicit per-record manual amount/discount supplied by an admin
 *   2. StudentFeeOverride (period-specific beats standing; only waiver / zero waives)
 *   3. Class assignment amount
 * A manual adjustment deliberately replaces the student's override for that one
 * record (including a waiver), so an ad-hoc charge is never silently zeroed by a
 * standing override. The ignored override is returned as `bypassedOverride` so
 * the caller can require a reason and write it to the audit log. Proration is
 * applied to the base first, then discount.
 */
export function resolveFeeAmount(input: AmountInput): AmountResolution {
  const assignmentAmount = roundMoney(input.assignmentAmount);
  if (assignmentAmount.lt(0)) {
    throw new FeeError(400, 'Fee assignment amounts cannot be negative. Correct the assignment before billing.');
  }
  if (input.manualOverride != null && money(input.manualOverride).lt(0)) {
    throw new FeeError(400, 'Fee amounts cannot be negative.');
  }
  if (input.override?.overrideAmount != null && money(input.override.overrideAmount).lt(0)) {
    throw new FeeError(400, 'Student fee overrides cannot contain a negative amount.');
  }
  const hasManualAmount = input.manualOverride != null;
  const hasManualDiscount = input.manualDiscountType != null && input.manualDiscountValue != null;
  const hasManualAdjustment = hasManualAmount || hasManualDiscount;
  const override = hasManualAdjustment ? null : (input.override ?? null);
  const bypassedOverride =
    hasManualAdjustment && input.override ? bypassedFromOverride(input.override) : null;

  if (override && isWaivingOverride(override)) {
    // Explicit waiver: keep the assignment identifiable but charge nothing.
    return {
      assignmentAmount,
      baseAmount: money(0),
      subtotal: money(0),
      discountType: null,
      discountValue: null,
      discountAmount: money(0),
      finalAmount: money(0),
      wasOverridden: true,
      overrideReason: override.overrideReason || 'Waived',
      amountSource: 'override',
      overrideApplied: true,
      bypassedOverride: null,
      billingDeferred: false,
      prorationType: null,
      proratedDays: null,
      totalDays: null,
    };
  }

  let base = assignmentAmount;
  let overrideReason: string | null = null;
  let overrideApplied = false;
  let manualApplied = false;

  if (override?.overrideAmount != null) {
    base = roundMoney(override.overrideAmount);
    overrideApplied = true;
    overrideReason = override.overrideReason || 'Student override';
  } else if (hasManualAmount) {
    base = roundMoney(input.manualOverride!);
    manualApplied = true;
    overrideReason = 'Manual override';
  }

  let subtotal = base;
  let prorationType: string | null = null;
  let proratedDays: number | null = null;
  let totalDays: number | null = null;

  if (input.proration && input.proration.totalDays > 0) {
    const days = Math.min(Math.max(1, Math.trunc(input.proration.days)), input.proration.totalDays);
    prorationType = input.proration.type;
    proratedDays = days;
    totalDays = Math.trunc(input.proration.totalDays);
    subtotal = roundMoney(base.times(days).dividedBy(totalDays));
  }

  // An override discount applies when the override is active; manual discounts
  // only apply when no override replaced the manual input.
  const overrideDiscountActive = override?.overrideDiscount != null;
  if (overrideDiscountActive) overrideApplied = true;
  const discountType: DiscountType = overrideDiscountActive
    ? (override!.discountType ?? null)
    : hasManualDiscount
      ? (input.manualDiscountType ?? null)
      : null;
  const discountValue = overrideDiscountActive
    ? override!.overrideDiscount
    : hasManualDiscount
      ? (input.manualDiscountValue ?? null)
      : null;
  if (!overrideDiscountActive && hasManualDiscount) manualApplied = true;
  const discountAmount = computeDiscount(subtotal, discountType, discountValue);
  const finalAmount = roundMoney(subtotal.minus(discountAmount));
  if (finalAmount.lt(0)) {
    throw new FeeError(400, 'The resolved fee amount cannot be negative.');
  }

  // A discount-only override still changed the charge, so it must be traceable
  // on the record (not only on the mutable override row).
  if (override && (override.overrideAmount != null || override.overrideDiscount != null)) {
    overrideApplied = true;
    overrideReason = overrideReason ?? (override.overrideReason || 'Student override');
  }

  if (manualApplied && !overrideReason) {
    // A manual amount already set its own reason; a manual discount-only
    // adjustment still needs a traceable reason on the record.
    overrideReason = 'Manual override';
  }

  const amountSource: AmountSource = overrideApplied
    ? 'override'
    : manualApplied
      ? 'manual'
      : 'default';

  return {
    assignmentAmount,
    baseAmount: base,
    subtotal,
    discountType,
    discountValue,
    discountAmount,
    finalAmount,
    wasOverridden: overrideApplied || manualApplied,
    overrideReason,
    amountSource,
    overrideApplied,
    bypassedOverride,
    billingDeferred: false,
    prorationType,
    proratedDays,
    totalDays,
  };
}

/** True when the billing period is the Dhaka calendar month of the admission date. */
export function isAdmissionMonth(admissionDate: Date, period: string): boolean {
  const parsed = BILLING_PERIOD_RE.exec(period);
  if (!parsed) return false;
  const admission = dhakaDateParts(new Date(admissionDate));
  return admission.year === Number(parsed[1]) && admission.month === Number(parsed[2]);
}

/**
 * Admission-date proration: charge only the days of the billing month the student
 * was enrolled, counting the admission day itself. Explicit and traceable via
 * prorationType='admission_date'. Calendar facts use Asia/Dhaka so the result is
 * identical regardless of the server's timezone.
 */
export function prorationForAdmissionDate(admissionDate: Date, period: string): { type: string; days: number; totalDays: number } | null {
  const parsed = BILLING_PERIOD_RE.exec(period);
  if (!parsed) return null;
  const year = Number(parsed[1]);
  const month = Number(parsed[2]);
  if (!isAdmissionMonth(admissionDate, period)) return null;
  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = dhakaDateParts(new Date(admissionDate)).day;
  return { type: 'admission_date', days: Math.max(1, totalDays - day + 1), totalDays };
}

export interface ProrationPolicyInput {
  admissionDate: Date;
  billingPeriod: string;
  /** Category frequency; automatic admission proration is monthly-only. */
  categoryFrequency?: string | null;
  /**
   * Per-category switch. When omitted it defaults on for monthly categories and
   * off for everything else. Proration is always off for non-monthly categories.
   */
  categoryProratesOnAdmission?: boolean | null;
  /** Per-student admission-month preference: prorate (default), full, or next_month. */
  studentProrationMode?: AdmissionProrationMode | string | null;
  /** `false` explicitly opts out of automatic admission-month proration. */
  prorate?: boolean;
  manualAmountOverride?: Prisma.Decimal | null;
  /** True when any manual amount OR discount was supplied (deliberate one-off). */
  manualAdjustment?: boolean;
  waived?: boolean;
  /** Internal callers may pass an explicit proration (or null to disable). */
  explicit?: { type: string; days: number; totalDays: number } | null;
}

export type ProrationDecision =
  | { kind: 'prorate'; type: string; days: number; totalDays: number }
  | { kind: 'deferred' }
  | { kind: 'none' };

/**
 * Decide what admission-month policy does for a charge:
 *  - explicit proration wins (internal callers)
 *  - waivers and explicit manual amounts are never prorated/deferred
 *  - non-monthly categories (one-time, annual, term) are always charged in full
 *  - category setting `prorateOnAdmission=false` charges the full month
 *  - student mode 'full' charges the full month; 'next_month' defers the
 *    admission month's recurring charge; 'prorate' charges remaining days.
 */
export function resolveProrationDecision(input: ProrationPolicyInput): ProrationDecision {
  if (input.explicit !== undefined) {
    return input.explicit
      ? { kind: 'prorate', ...input.explicit }
      : { kind: 'none' };
  }
  if (input.waived) return { kind: 'none' };
  if (input.manualAmountOverride != null) return { kind: 'none' };
  if (input.prorate === false) return { kind: 'none' };

  const monthly = input.categoryFrequency === 'monthly';
  const proratesOnAdmission = input.categoryProratesOnAdmission ?? monthly;
  if (!monthly || !proratesOnAdmission) return { kind: 'none' };

  const inAdmissionMonth = isAdmissionMonth(input.admissionDate, input.billingPeriod);
  if (!inAdmissionMonth) return { kind: 'none' };

  const mode = normalizeAdmissionProrationMode(input.studentProrationMode);
  if (mode === 'full') return { kind: 'none' };
  if (mode === 'next_month') {
    // A deliberate manual adjustment still creates a charge; only automatic
    // billing for the admission month is deferred.
    return input.manualAdjustment ? { kind: 'none' } : { kind: 'deferred' };
  }

  const proration = prorationForAdmissionDate(input.admissionDate, input.billingPeriod);
  return proration ? { kind: 'prorate', ...proration } : { kind: 'none' };
}

/**
 * Backwards-compatible helper returning only the day-based proration (null for
 * deferred or full-charge decisions).
 */
export function resolveProration(
  input: ProrationPolicyInput,
): { type: string; days: number; totalDays: number } | null {
  const decision = resolveProrationDecision(input);
  return decision.kind === 'prorate'
    ? { type: decision.type, days: decision.days, totalDays: decision.totalDays }
    : null;
}

export interface ChargeInput {
  categoryFrequency?: string | null;
  /** Per-category setting `FeeCategory.prorateOnAdmission`. */
  categoryProratesOnAdmission?: boolean | null;
  /** Per-student setting `Student.admissionProrationMode`. */
  studentAdmissionProrationMode?: AdmissionProrationMode | string | null;
  admissionDate: Date;
  billingPeriod: string;
  assignmentAmount: Prisma.Decimal | null;
  manualAmount?: Prisma.Decimal | null;
  manualDiscountType?: DiscountType;
  manualDiscountValue?: Prisma.Decimal | null;
  override?: OverrideLike | null;
  prorate?: boolean;
  explicitProration?: { type: string; days: number; totalDays: number } | null;
}

/**
 * The single amount-resolution entry point shared by manual creation, bulk
 * generation, server previews and persistence. Keeping this one function means
 * the preview a user confirms cannot disagree with what is written.
 */
export function computeCharge(input: ChargeInput): AmountResolution {
  const hasManualAmount = input.manualAmount != null;
  const hasManualDiscount = input.manualDiscountType != null && input.manualDiscountValue != null;
  const hasManualAdjustment = hasManualAmount || hasManualDiscount;
  // Manual per-record input replaces a standing override for this record, so
  // an ignored waiver/discount must not influence proration either. The raw
  // override is still passed to resolveFeeAmount so it can report the ignored
  // override as `bypassedOverride` for the warning and audit log.
  const activeOverride = input.override ?? null;
  const effectiveOverride = hasManualAdjustment ? null : activeOverride;
  const waived = isWaivingOverride(effectiveOverride);
  const decision = resolveProrationDecision({
    admissionDate: input.admissionDate,
    billingPeriod: input.billingPeriod,
    categoryFrequency: input.categoryFrequency,
    categoryProratesOnAdmission: input.categoryProratesOnAdmission,
    studentProrationMode: input.studentAdmissionProrationMode,
    prorate: input.prorate,
    manualAmountOverride: input.manualAmount ?? null,
    manualAdjustment: hasManualAdjustment,
    waived,
    explicit: input.explicitProration,
  });
  const proration =
    decision.kind === 'prorate'
      ? { type: decision.type, days: decision.days, totalDays: decision.totalDays }
      : null;
  const resolution = resolveFeeAmount({
    // With no assignment the explicit amount becomes the base; the stored
    // assignmentAmount stays NULL so the audit trail shows there was no rule.
    assignmentAmount: input.assignmentAmount ?? money(input.manualAmount ?? 0),
    manualOverride: input.manualAmount ?? null,
    manualDiscountType: input.manualDiscountType ?? null,
    manualDiscountValue: input.manualDiscountValue ?? null,
    // resolveFeeAmount itself ignores the override when a manual adjustment is
    // supplied, and records it in `bypassedOverride`.
    override: activeOverride,
    proration,
  });
  return { ...resolution, billingDeferred: decision.kind === 'deferred' };
}

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/** First and last Dhaka calendar day (YYYY-MM-DD) of a billing period. */
export function periodRangeForBillingPeriod(period: string): { startKey: string; endKey: string } | null {
  const monthly = BILLING_PERIOD_RE.exec(period);
  if (monthly) {
    const year = Number(monthly[1]);
    const month = Number(monthly[2]);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return { startKey: `${period}-01`, endKey: `${period}-${String(lastDay).padStart(2, '0')}` };
  }
  const admission = ADMISSION_PERIOD_RE.exec(period);
  if (admission) {
    return { startKey: `${admission[1]}-01-01`, endKey: `${admission[1]}-12-31` };
  }
  return null;
}

/** The instant a billing period starts in Asia/Dhaka (UTC+6 year-round). */
export function billingPeriodStartDate(period: string): Date | null {
  const range = periodRangeForBillingPeriod(period);
  if (!range) return null;
  const [year, month, day] = range.startKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day) - DHAKA_OFFSET_MS);
}

function safeDhakaDateKey(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return dhakaDateKey(d);
}

/**
 * An override is valid for a billing period when its [validFrom, validTo] range
 * overlaps that period on Dhaka calendar dates — not based on whether "now"
 * happens to fall inside it. Charging a past or future month therefore uses the
 * override that was actually in effect for that month.
 */
export function isOverrideValidForPeriod(
  override: { validFrom?: Date | string | null; validTo?: Date | string | null },
  billingPeriod: string,
): boolean {
  const range = periodRangeForBillingPeriod(billingPeriod);
  if (!range) return false;
  const fromKey = safeDhakaDateKey(override.validFrom);
  const toKey = safeDhakaDateKey(override.validTo);
  if (fromKey && fromKey > range.endKey) return false;
  if (toKey && toKey < range.startKey) return false;
  return true;
}

/**
 * Pick the override that applies to a billing period from candidates already
 * ordered deterministically (newest first). A period-scoped override beats a
 * standing (billingPeriod null) one.
 */
export function pickActiveOverride<
  T extends {
    billingPeriod: string | null;
    validFrom?: Date | string | null;
    validTo?: Date | string | null;
  },
>(candidates: T[], billingPeriod: string): T | null {
  const active = candidates.filter((o) => isOverrideValidForPeriod(o, billingPeriod));
  return (
    active.find((o) => o.billingPeriod === billingPeriod) ??
    active.find((o) => o.billingPeriod === null) ??
    null
  );
}

export interface DuplicateCheck {
  isDuplicate: boolean;
  existingRecordId?: string;
  reason?: string;
}

/**
 * Duplicate rule: Student + Fee Category + Billing Period among non-voided
 * records. Backed by the partial unique index
 * FeeRecord_studentId_categoryId_billingPeriod_key (WHERE status <> 'voided'),
 * so this check is a UX affordance and the database remains the final authority.
 * Voided records stay visible for audits but do not block re-billing.
 */
export async function checkDuplicate(db: Db, studentId: string, categoryId: string, billingPeriod: string): Promise<DuplicateCheck> {
  const existing = await db.feeRecord.findFirst({
    where: {
      studentId,
      categoryId,
      billingPeriod,
      status: { not: 'voided' },
    },
    include: { category: true },
  });
  if (!existing) return { isDuplicate: false };
  return {
    isDuplicate: true,
    existingRecordId: existing.id,
    reason: `Already has a ${existing.category.name} record for ${billingPeriod}.`,
  };
}

/** Standing override (period NULL) and period-scoped override, most specific wins. */
export async function findActiveOverride(db: Db, studentId: string, categoryId: string, billingPeriod: string) {
  const candidates = await db.studentFeeOverride.findMany({
    where: {
      studentId,
      categoryId,
      OR: [{ billingPeriod }, { billingPeriod: null }],
    },
    // Deterministic tie-breaker if legacy duplicate standing overrides exist.
    orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });
  return pickActiveOverride(candidates, billingPeriod);
}

export interface CreateFeeRecordInput {
  studentId: string;
  categoryId: string;
  billingPeriod: string;
  source: 'manual' | 'bulk_generation' | 'package';
  notes?: string | null;
  /** Manual override of the assignment amount (authorised admin only). */
  amountOverride?: Prisma.Decimal | null;
  discountType?: DiscountType;
  discountValue?: Prisma.Decimal | null;
  /**
   * Explicit proration. When omitted, automatic admission-month proration is
   * derived for monthly categories unless `prorate` is false, the record is
   * waived, or a manual amount override is supplied. Pass `null` to force off.
   */
  proration?: { type: string; days: number; totalDays: number } | null;
  /** Set false to opt out of automatic admission-month proration. */
  prorate?: boolean;
  /** Set false only for flows that already validated assignment presence. */
  allowMissingAssignment?: boolean;
  /** Email/id of the user creating the record; written to the audit log. */
  actor?: string | null;
  /** Shared id for bills created together by a create-and-collect request. */
  batchId?: string | null;
  /**
   * Default true preserves existing behaviour (advance credit auto-applies to a
   * new invoice). Create-and-collect passes false so new bills stay due unless
   * the collection request explicitly pays them.
   */
  applyCredit?: boolean;
}

export interface CreateFeeRecordResult {
  record: {
    id: string;
    studentId: string;
    categoryId: string;
    billingPeriod: string;
    amount: Prisma.Decimal;
    assignmentAmount: Prisma.Decimal | null;
    status: string;
    source: string;
    amountSource: string;
    batchId: string | null;
  };
  invoiceId: string | null;
  resolution: AmountResolution;
  duplicate: DuplicateCheck;
}

const FEE_TX_OPTIONS = { timeout: 30000, maxWait: 15000 };

async function resolveBillingStudent<T extends EnrollmentContext & { id: string }>(
  db: Db,
  student: T,
  billingPeriod: string,
): Promise<(T & { section: string; roll: number }) | null> {
  const academicYear = await academicYearForBillingPeriod(db, billingPeriod);
  if (!academicYear) {
    return { ...student, section: student.section ?? '', roll: student.roll ?? 0 };
  }
  const startMonth = await getAcademicYearStartMonth(db);
  const records = await db.studentAcademicRecord.findMany({
    where: { studentId: student.id },
    select: { academicYear: true, class: true, section: true, roll: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  const enrollment = enrollmentForBillingPeriod(
    student,
    records,
    billingPeriod,
    academicYear,
    academicYearForDate(new Date(), startMonth),
  );
  return enrollment
    ? {
        ...student,
        class: enrollment.class,
        section: enrollment.section ?? '',
        roll: enrollment.roll ?? student.roll ?? 0,
      }
    : null;
}

/**
 * The one and only place a FeeRecord is created.
 * Manual creation and bulk generation both go through here so the duplicate rule,
 * amount resolution and ledger integration are identical.
 *
 * The record and its bridge Invoice are written in one transaction: a crash between
 * the two used to leave an uncollectable FeeRecord that no payment flow could reach.
 */
export async function createFeeRecord(db: Db, input: CreateFeeRecordInput): Promise<CreateFeeRecordResult> {
  if (typeof (db as any).$transaction === 'function') {
    return (db as PrismaClient).$transaction(
      (tx) => createFeeRecordCore(tx, input),
      FEE_TX_OPTIONS,
    );
  }
  return createFeeRecordCore(db, input);
}

async function createFeeRecordCore(db: Db, input: CreateFeeRecordInput): Promise<CreateFeeRecordResult> {
  const billingPeriod = assertBillingPeriod(input.billingPeriod);

  const [category, student, institute] = await Promise.all([
    db.feeCategory.findUnique({ where: { id: input.categoryId } }),
    db.student.findUnique({ where: { id: input.studentId } }),
    db.institute.findFirst({ select: { dueDay: true } }),
  ]);

  if (!category) throw new FeeError(404, 'Fee category not found.');
  if (!student) throw new FeeError(404, 'Student not found.');
  if (!category.isActive) throw new FeeError(400, `Fee category "${category.name}" is inactive.`);
  if (isBillingPeriodBeforeAdmission(student.admissionDate, billingPeriod)) {
    throw new FeeError(400, `Cannot bill ${billingPeriod}: the student was admitted after that billing month.`);
  }

  if (category.code.toUpperCase() === 'TUITION' && BILLING_PERIOD_RE.test(billingPeriod)) {
    const legacyInvoice = await db.invoice.findFirst({
      where: { studentId: input.studentId, type: 'tuition', billingMonth: billingPeriod },
      select: { id: true, invoiceNo: true },
    });
    if (legacyInvoice) {
      throw new FeeError(409, legacyTuitionConflictMessage(billingPeriod, legacyInvoice.invoiceNo));
    }
  }

  const duplicate = await checkDuplicate(db, input.studentId, input.categoryId, billingPeriod);
  if (duplicate.isDuplicate) {
    throw new FeeError(409, duplicate.reason ?? 'A fee record already exists for this student, category and period.');
  }

  // One-time categories can only ever be charged once per student, regardless
  // of the billing-period label entered. Backed by the partial unique index on
  // FeeRecord.oneTimeKey, this pre-check gives a clearer message.
  if (category.frequency === 'once') {
    const existingOneTime = await db.feeRecord.findFirst({
      where: {
        studentId: input.studentId,
        categoryId: input.categoryId,
        status: { not: 'voided' },
      },
      select: { id: true, billingPeriod: true },
    });
    if (existingOneTime) {
      throw new FeeError(
        409,
        `This student already has a one-time ${category.name} charge (${existingOneTime.billingPeriod}).`,
      );
    }
  }

  const billingStudent = await resolveBillingStudent(db, student, billingPeriod);
  if (!billingStudent) {
    const academicYear = await academicYearForBillingPeriod(db, billingPeriod);
    throw new FeeError(400, `No enrollment history for ${academicYear}; this fee cannot be safely back-billed.`);
  }

  // Resolve the student's class so the correct assignment is used.
  const classRow = await resolveStudentClass(db, billingStudent);

  let assignment = null as { id: string; amount: Prisma.Decimal } | null;
  if (classRow) {
    assignment = await db.feeAssignment.findFirst({
      where: { categoryId: input.categoryId, classId: classRow.id, isActive: true },
    });
  }

  // A class assignment is the default source of the amount. It is only optional when the
  // caller supplies an explicit amount (e.g. a one-time Fine added by hand).
  if (!assignment && !input.allowMissingAssignment && input.amountOverride == null) {
    throw new FeeError(400, missingAssignmentMessage(category.name, classRow));
  }

  const override = await findActiveOverride(db, input.studentId, input.categoryId, billingPeriod);
  const resolution = computeCharge({
    categoryFrequency: category.frequency,
    categoryProratesOnAdmission: category.prorateOnAdmission,
    studentAdmissionProrationMode: student.admissionProrationMode,
    admissionDate: student.admissionDate,
    billingPeriod,
    assignmentAmount: assignment?.amount ?? null,
    manualAmount: input.amountOverride ?? null,
    manualDiscountType: input.discountType ?? null,
    manualDiscountValue: input.discountValue ?? null,
    override: override ? toOverrideInput(override) : null,
    prorate: input.prorate,
    explicitProration: input.proration,
  });

  if (resolution.billingDeferred) {
    throw new FeeError(
      400,
      `Billing for "${category.name}" starts next month for this student (admission-month setting).`,
    );
  }

  const trimmedNotes = input.notes?.trim() ?? '';
  if (resolution.bypassedOverride && !trimmedNotes) {
    throw new FeeError(
      400,
      `A short reason or note is required when a manual adjustment overrides the student's ${resolution.bypassedOverride.scope} "${category.name}" override.`,
    );
  }

  const appliedOverrideId = resolution.overrideApplied ? (override?.id ?? null) : null;
  const oneTimeKey = category.frequency === 'once' ? `${input.studentId}:${input.categoryId}` : null;

  let record;
  try {
    record = await db.feeRecord.create({
      data: {
        studentId: input.studentId,
        categoryId: input.categoryId,
        billingPeriod,
        assignmentId: assignment?.id ?? null,
        overrideId: appliedOverrideId,
        assignmentAmount: assignment?.amount ?? null,
        amount: resolution.finalAmount,
        amountSource: resolution.amountSource,
        oneTimeKey,
        overrideReason: resolution.overrideReason,
        discountType: resolution.discountType,
        discountValue: resolution.discountValue,
        discountAmount: resolution.discountAmount,
        prorationType: resolution.prorationType,
        proratedDays: resolution.proratedDays,
        totalDays: resolution.totalDays,
        notes: trimmedNotes || null,
        source: input.source,
        batchId: input.batchId ?? null,
        status: resolution.finalAmount.lte(0) ? 'waived' : 'due',
      },
      include: { category: true },
    });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      throw new FeeError(
        409,
        category.frequency === 'once'
          ? `This student already has a one-time ${category.name} charge.`
          : `A ${category.name} record already exists for this student and ${billingPeriod}.`,
      );
    }
    throw error;
  }

  if (category.code.toUpperCase() === 'ADMISSION') {
    await db.student.update({
      where: { id: input.studentId },
      data: { admissionFeeRecordId: record.id },
    });
  }

  const invoice = await ensureInvoiceForRecord(db, {
    feeRecordId: record.id,
    studentId: record.studentId,
    amount: record.amount,
    billingPeriod,
    categoryName: category.name,
    itemName: buildInvoiceItemName(category.name, resolution),
    dueDate: dueDateForBillingPeriod(billingPeriod, institute?.dueDay ?? DEFAULT_FEE_DUE_DAY),
    applyCredit: input.applyCredit,
  });

  const bypassSummary = toBypassedOverrideSummary(resolution.bypassedOverride);
  const auditMeta = {
    studentId: input.studentId,
    categoryId: input.categoryId,
    categoryCode: category.code,
    categoryName: category.name,
    billingPeriod,
    source: input.source,
    amountSource: resolution.amountSource,
    amount: resolution.finalAmount.toFixed(2),
    assignmentAmount: resolution.assignmentAmount.toFixed(2),
    baseAmount: resolution.baseAmount.toFixed(2),
    subtotal: resolution.subtotal.toFixed(2),
    discountType: resolution.discountType,
    discountValue: resolution.discountValue != null ? resolution.discountValue.toFixed(2) : null,
    discountAmount: resolution.discountAmount.toFixed(2),
    overrideId: appliedOverrideId,
    overrideApplied: resolution.overrideApplied,
    overrideReason: resolution.overrideReason,
    bypassedOverride: bypassSummary,
    prorationType: resolution.prorationType,
    proratedDays: resolution.proratedDays,
    totalDays: resolution.totalDays,
    studentAdmissionProrationMode: student.admissionProrationMode,
    categoryProratesOnAdmission: category.prorateOnAdmission,
    notes: trimmedNotes || null,
    invoiceId: invoice?.id ?? null,
    invoiceNo: invoice?.invoiceNo ?? null,
  };
  await logAudit(db as Tx, {
    action: 'fee_record.create',
    entity: 'FeeRecord',
    entityId: record.id,
    actor: input.actor ?? undefined,
    reason: trimmedNotes || resolution.overrideReason || undefined,
    meta: auditMeta,
  });
  if (bypassSummary) {
    await logAudit(db as Tx, {
      action: 'fee_record.override_bypass',
      entity: 'FeeRecord',
      entityId: record.id,
      actor: input.actor ?? undefined,
      reason: trimmedNotes || bypassSummary.overrideReason,
      meta: {
        studentId: input.studentId,
        categoryId: input.categoryId,
        categoryName: category.name,
        billingPeriod,
        amountSource: resolution.amountSource,
        amount: resolution.finalAmount.toFixed(2),
        bypassedOverride: bypassSummary,
      },
    });
  }

  return {
    record: {
      id: record.id,
      studentId: record.studentId,
      categoryId: record.categoryId,
      billingPeriod: record.billingPeriod,
      amount: record.amount,
      assignmentAmount: record.assignmentAmount,
      status: record.status,
      source: record.source,
      amountSource: record.amountSource,
      batchId: record.batchId,
    },
    invoiceId: invoice?.id ?? null,
    resolution,
    duplicate,
  };
}

function legacyTuitionConflictMessage(billingPeriod: string, invoiceNo?: string | null): string {
  return `A legacy tuition invoice${invoiceNo ? ` (${invoiceNo})` : ''} already exists for ${billingPeriod}. Collect or void it before generating a category tuition fee.`;
}

function missingAssignmentMessage(
  categoryName: string,
  classRow: { name: string; section?: string | null } | null,
): string {
  const classLabel = classRow ? `${classRow.name}${classRow.section ? ` - ${classRow.section}` : ''}` : 'their class';
  return `No fee assignment for "${categoryName}" in ${classLabel}. Assign an amount on the Fee Assignments page first.`;
}

export interface PreviewBulkFeeRecordsInput {
  studentId: string;
  categoryIds: string[];
  billingPeriods: string[];
  amount?: Prisma.Decimal | null;
  discountType?: DiscountType;
  discountValue?: Prisma.Decimal | null;
  prorate?: boolean;
}

export interface BulkFeePreviewRow {
  categoryId: string;
  categoryName: string | null;
  billingPeriod: string;
  /** What the save action would do with this combination. */
  outcome: 'create' | 'duplicate' | 'error' | 'deferred';
  /** Existing FeeRecord when the combination is already billed. */
  feeRecordId?: string | null;
  /** Bridged invoice for an already-billed combination (id + current balance). */
  invoiceId?: string | null;
  invoiceNo?: string | null;
  paidAmount?: number | null;
  invoiceBalance?: number | null;
  invoiceState?: 'paid' | 'partial' | 'due' | null;
  amount: number | null;
  assignmentAmount: number | null;
  /** Base before proration/discount (assignment, override or manual amount). */
  baseAmount: number | null;
  subtotal: number | null;
  discountType: DiscountType;
  discountValue: number | null;
  discountAmount: number | null;
  wasOverridden: boolean;
  overrideReason: string | null;
  amountSource: AmountSource | null;
  /** Active override ignored by the manual adjustment (if any). */
  bypassedOverride: BypassedOverrideSummary | null;
  /** True when the manual adjustment bypasses an override, so a note is required. */
  requiresNote: boolean;
  /** True when admission-month billing is deferred to next month. */
  billingDeferred: boolean;
  prorationType: string | null;
  proratedDays: number | null;
  totalDays: number | null;
  reason?: string;
}

type PreviewInvoiceLike = {
  id: string;
  invoiceNo: string | null;
  totalAmount: any;
  status: string | null;
  payments: Array<{ amount: any; creditAmount?: any; status?: string | null }>;
};

function previewInvoiceSnapshot(inv: PreviewInvoiceLike | null | undefined) {
  if (!inv) {
    return {
      invoiceId: null,
      invoiceNo: null,
      paidAmount: null,
      invoiceBalance: null,
      invoiceState: null,
    };
  }
  const paid = roundMoney(netPaid(inv.payments));
  const balance = roundMoney(invoiceBalance(inv, inv.payments));
  const voided = String(inv.status ?? '').toLowerCase() === 'voided';
  const invoiceState: 'paid' | 'partial' | 'due' | null = voided
    ? null
    : balance.lte(0)
      ? 'paid'
      : paid.gt(0)
        ? 'partial'
        : 'due';
  return {
    invoiceId: inv.id,
    invoiceNo: inv.invoiceNo,
    paidAmount: paid.toNumber(),
    invoiceBalance: balance.toNumber(),
    invoiceState,
  };
}

export interface BulkFeePreviewResult {
  rows: BulkFeePreviewRow[];
  summary: {
    total: number;
    toCreate: number;
    duplicates: number;
    errors: number;
    deferred: number;
    totalAmount: number;
  };
}

/**
 * Dry-run for POST /fees/records/bulk. Applies the same validation order,
 * override selection, proration policy and amount resolution as
 * createFeeRecordCore, so the figures shown before saving are exactly what the
 * save will write (or the exact reason it will be skipped/rejected).
 */
export async function previewBulkFeeRecords(
  db: Db,
  input: PreviewBulkFeeRecordsInput,
): Promise<BulkFeePreviewResult> {
  const uniqueCategoryIds = [...new Set(input.categoryIds)];
  const uniquePeriods = [...new Set(input.billingPeriods)];

  const [categories, student] = await Promise.all([
    db.feeCategory.findMany({ where: { id: { in: uniqueCategoryIds } } }),
    db.student.findUnique({ where: { id: input.studentId } }),
  ]);
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const oneTimeCategoryIds = categories.filter((c) => c.frequency === 'once').map((c) => c.id);

  const billingYearByPeriod = new Map<string, string | null>();
  const billingStudentByPeriod = new Map<string, typeof student>();
  const classRowByPeriod = new Map<string, Awaited<ReturnType<typeof resolveStudentClass>>>();
  for (const billingPeriod of uniquePeriods) {
    const billingYear = await academicYearForBillingPeriod(db, billingPeriod);
    billingYearByPeriod.set(billingPeriod, billingYear);
    const billingStudent = student
      ? await resolveBillingStudent(db, student, billingPeriod)
      : null;
    billingStudentByPeriod.set(billingPeriod, billingStudent);
    classRowByPeriod.set(
      billingPeriod,
      billingStudent ? await resolveStudentClass(db, billingStudent) : null,
    );
  }
  const classIds = [...new Set(
    [...classRowByPeriod.values()].flatMap((classRow) => classRow ? [classRow.id] : []),
  )];
  const [assignments, existingRecords, overrides, legacyInvoices] = await Promise.all([
    classIds.length
      ? db.feeAssignment.findMany({
          where: { categoryId: { in: uniqueCategoryIds }, classId: { in: classIds }, isActive: true },
        })
      : Promise.resolve([]),
    student
      ? db.feeRecord.findMany({
          where: {
            studentId: student.id,
            status: { not: 'voided' },
            OR: [
              {
                categoryId: { in: uniqueCategoryIds },
                billingPeriod: { in: uniquePeriods },
              },
              ...(oneTimeCategoryIds.length > 0
                ? [{ categoryId: { in: oneTimeCategoryIds } }]
                : []),
            ],
          },
          select: {
            id: true,
            categoryId: true,
            billingPeriod: true,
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
        })
      : Promise.resolve([]),
    student
      ? db.studentFeeOverride.findMany({
          where: {
            studentId: student.id,
            categoryId: { in: uniqueCategoryIds },
            OR: [{ billingPeriod: { in: uniquePeriods } }, { billingPeriod: null }],
          },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        })
      : Promise.resolve([]),
    student
      ? db.invoice.findMany({
          where: { studentId: student.id, type: 'tuition', billingMonth: { in: uniquePeriods } },
          select: {
            id: true,
            invoiceNo: true,
            billingMonth: true,
            totalAmount: true,
            status: true,
            payments: { select: { amount: true, creditAmount: true, status: true } },
          },
        })
      : Promise.resolve([]),
  ]);

  const assignmentByClassCategory = new Map(
    assignments.map((assignment) => [`${assignment.classId}::${assignment.categoryId}`, assignment]),
  );
  const existingByKey = new Map(
    existingRecords.map((r) => [`${r.categoryId}::${r.billingPeriod}`, r]),
  );
  const existingOneTimeByCategory = new Map<string, (typeof existingRecords)[number]>();
  for (const record of existingRecords) {
    if (oneTimeCategoryIds.includes(record.categoryId) && !existingOneTimeByCategory.has(record.categoryId)) {
      existingOneTimeByCategory.set(record.categoryId, record);
    }
  }
  const overridesByCategory = new Map<string, typeof overrides>();
  for (const o of overrides) {
    const list = overridesByCategory.get(o.categoryId) ?? [];
    list.push(o);
    overridesByCategory.set(o.categoryId, list);
  }
  const legacyByPeriod = new Map<string, PreviewInvoiceLike>();
  for (const inv of legacyInvoices) {
    if (inv.billingMonth && !legacyByPeriod.has(inv.billingMonth)) {
      legacyByPeriod.set(inv.billingMonth, inv);
    }
  }

  const rows: BulkFeePreviewRow[] = [];
  const pushRow = (
    partial: Partial<BulkFeePreviewRow> &
      Pick<BulkFeePreviewRow, 'categoryId' | 'billingPeriod' | 'outcome'>,
  ) => {
    rows.push({
      categoryName: null,
      feeRecordId: null,
      invoiceId: null,
      invoiceNo: null,
      paidAmount: null,
      invoiceBalance: null,
      invoiceState: null,
      amount: null,
      assignmentAmount: null,
      baseAmount: null,
      subtotal: null,
      discountType: null,
      discountValue: null,
      discountAmount: null,
      wasOverridden: false,
      overrideReason: null,
      amountSource: null,
      bypassedOverride: null,
      requiresNote: false,
      billingDeferred: false,
      prorationType: null,
      proratedDays: null,
      totalDays: null,
      ...partial,
    });
  };

  let toCreate = 0;
  let duplicates = 0;
  let errors = 0;
  let deferred = 0;
  let totalAmount = money(0);

  for (const categoryId of input.categoryIds) {
    const category = categoryById.get(categoryId);
    for (const billingPeriod of input.billingPeriods) {
      const base = { categoryId, categoryName: category?.name ?? null, billingPeriod };

      if (!student) {
        errors += 1;
        pushRow({ ...base, outcome: 'error', reason: 'Student not found.' });
        continue;
      }
      const billingStudent = billingStudentByPeriod.get(billingPeriod) ?? null;
      const classRow = classRowByPeriod.get(billingPeriod) ?? null;
      if (!category) {
        errors += 1;
        pushRow({ ...base, outcome: 'error', reason: 'Fee category not found.' });
        continue;
      }
      if (!category.isActive) {
        errors += 1;
        pushRow({ ...base, outcome: 'error', reason: `Fee category "${category.name}" is inactive.` });
        continue;
      }
      if (category.code.toUpperCase() === 'TUITION' && BILLING_PERIOD_RE.test(billingPeriod)) {
        const legacy = legacyByPeriod.get(billingPeriod);
        if (legacy) {
          errors += 1;
          pushRow({
            ...base,
            outcome: 'error',
            reason: legacyTuitionConflictMessage(billingPeriod, legacy.invoiceNo),
            ...previewInvoiceSnapshot(legacy),
          });
          continue;
        }
      }
      if (category.frequency === 'once') {
        const existingOneTime = existingOneTimeByCategory.get(categoryId);
        if (existingOneTime) {
          duplicates += 1;
          pushRow({
            ...base,
            outcome: 'duplicate',
            reason: `Already has a one-time ${category.name} charge (${existingOneTime.billingPeriod}).`,
            feeRecordId: existingOneTime.id,
            ...previewInvoiceSnapshot(existingOneTime.invoice),
          });
          continue;
        }
      }
      const existingRecord = existingByKey.get(`${categoryId}::${billingPeriod}`);
      if (existingRecord) {
        duplicates += 1;
        pushRow({
          ...base,
          outcome: 'duplicate',
          reason: `Already has a ${category.name} record for ${billingPeriod}.`,
          feeRecordId: existingRecord.id,
          ...previewInvoiceSnapshot(existingRecord.invoice),
        });
        continue;
      }
      if (!billingStudent) {
        errors += 1;
        pushRow({
          ...base,
          outcome: 'error',
          reason: `No enrollment history for ${billingYearByPeriod.get(billingPeriod)}; this fee cannot be safely back-billed.`,
        });
        continue;
      }
      if (isBillingPeriodBeforeAdmission(student.admissionDate, billingPeriod)) {
        errors += 1;
        pushRow({
          ...base,
          outcome: 'error',
          reason: `Cannot bill ${billingPeriod}: the student was admitted after that billing month.`,
        });
        continue;
      }
      const assignment = classRow
        ? assignmentByClassCategory.get(`${classRow.id}::${categoryId}`) ?? null
        : null;
      if (!assignment && input.amount == null) {
        errors += 1;
        pushRow({ ...base, outcome: 'error', reason: missingAssignmentMessage(category.name, classRow) });
        continue;
      }

      const override = pickActiveOverride(overridesByCategory.get(categoryId) ?? [], billingPeriod);
      const resolution = computeCharge({
        categoryFrequency: category.frequency,
        categoryProratesOnAdmission: category.prorateOnAdmission,
        studentAdmissionProrationMode: billingStudent.admissionProrationMode,
        admissionDate: billingStudent.admissionDate,
        billingPeriod,
        assignmentAmount: assignment?.amount ?? null,
        manualAmount: input.amount ?? null,
        manualDiscountType: input.discountType ?? null,
        manualDiscountValue: input.discountValue ?? null,
        override: override ? toOverrideInput(override) : null,
        prorate: input.prorate,
      });

      if (resolution.billingDeferred) {
        deferred += 1;
        pushRow({
          ...base,
          outcome: 'deferred',
          reason: `Billing for ${category.name} starts next month per the student's admission setting.`,
          baseAmount: resolution.baseAmount.toNumber(),
          subtotal: resolution.subtotal.toNumber(),
          amountSource: resolution.amountSource,
          wasOverridden: resolution.wasOverridden,
          overrideReason: resolution.overrideReason,
          billingDeferred: true,
        });
        continue;
      }

      const bypassSummary = toBypassedOverrideSummary(resolution.bypassedOverride);
      toCreate += 1;
      totalAmount = totalAmount.plus(resolution.finalAmount);
      pushRow({
        ...base,
        outcome: 'create',
        amount: resolution.finalAmount.toNumber(),
        assignmentAmount: resolution.assignmentAmount.toNumber(),
        baseAmount: resolution.baseAmount.toNumber(),
        subtotal: resolution.subtotal.toNumber(),
        discountType: resolution.discountType,
        discountValue: resolution.discountValue != null ? money(resolution.discountValue).toNumber() : null,
        discountAmount: resolution.discountAmount.toNumber(),
        wasOverridden: resolution.wasOverridden,
        overrideReason: resolution.overrideReason,
        amountSource: resolution.amountSource,
        bypassedOverride: bypassSummary,
        requiresNote: Boolean(bypassSummary),
        prorationType: resolution.prorationType,
        proratedDays: resolution.proratedDays,
        totalDays: resolution.totalDays,
      });
    }
  }

  return {
    rows,
    summary: {
      total: rows.length,
      toCreate,
      duplicates,
      errors,
      deferred,
      totalAmount: roundMoney(totalAmount).toNumber(),
    },
  };
}

/**
 * Human-readable invoice line label. Proration and discounts are shown as a
 * calculation so the invoice itself explains how the charge was derived.
 */
export function buildInvoiceItemName(categoryName: string, resolution: AmountResolution): string {
  const parts: string[] = [];
  if (
    resolution.prorationType &&
    resolution.proratedDays != null &&
    resolution.totalDays != null
  ) {
    parts.push(
      `${resolution.proratedDays}/${resolution.totalDays} days: ${resolution.baseAmount.toFixed(2)} × ${resolution.proratedDays}/${resolution.totalDays} = ${resolution.subtotal.toFixed(2)}`,
    );
  }
  if (resolution.discountAmount.gt(0)) {
    const discountLabel =
      resolution.discountType === 'percentage' && resolution.discountValue != null
        ? `${money(resolution.discountValue).toString()}%`
        : resolution.discountType === 'fixed'
          ? 'fixed'
          : '';
    parts.push(
      `discount${discountLabel ? ` ${discountLabel}` : ''}: -${resolution.discountAmount.toFixed(2)}`,
    );
  }
  return parts.length > 0 ? `${categoryName} (${parts.join('; ')})` : categoryName;
}

/**
 * Draw down a student's advance credit against an invoice. Creates an internal
 * 'advance_credit' Payment (no new ledger income: the cash was already booked
 * when the credit was deposited) and reduces the StudentCredit balance.
 */
export async function applyStudentCreditToInvoice(db: Db, invoiceId: string) {
  const tx = db as Tx;
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true,
      studentId: true,
      totalAmount: true,
      status: true,
      migrationFeeRecordId: true,
    },
  });
  if (!invoice || String(invoice.status ?? '').toLowerCase() === 'voided') return null;

  const creditRows = await tx.$queryRaw<Array<{ id: string; balance: Prisma.Decimal | string | number }>>(
    Prisma.sql`SELECT id, balance FROM "StudentCredit" WHERE "studentId" = ${invoice.studentId} FOR UPDATE`,
  );
  if (!creditRows.length) return null;
  const balance = money(creditRows[0].balance);
  if (balance.lte(0)) return null;

  const paidRows = await tx.$queryRaw<Array<{ total: string | number }>>(
    Prisma.sql`SELECT COALESCE(SUM(amount - "creditAmount"), 0) AS total FROM "Payment" WHERE "invoiceId" = ${invoiceId} AND (status IS NULL OR status = 'active')`,
  );
  const remaining = money(invoice.totalAmount).minus(money(paidRows[0]?.total ?? 0));
  if (remaining.lte(0)) return null;

  const applied = balance.gt(remaining) ? remaining : balance;
  if (applied.lt('0.01')) return null;

  const idempotencyKey = `credit-apply:${invoiceId}`;
  const existing = await tx.payment.findUnique({ where: { idempotencyKey } });
  if (existing) return existing;

  const payment = await tx.payment.create({
    data: {
      invoiceId,
      amount: applied,
      creditAmount: money(0),
      method: 'advance_credit',
      receivedBy: null,
      idempotencyKey,
      date: new Date(),
      feeRecordId: invoice.migrationFeeRecordId ?? null,
    },
  });
  await tx.studentCredit.update({
    where: { studentId: invoice.studentId },
    data: { balance: { decrement: applied } },
  });
  await recalcInvoiceTx(tx, invoiceId);
  if (invoice.migrationFeeRecordId) await refreshRecordStatus(tx, invoice.migrationFeeRecordId);
  return payment;
}

/**
 * Give a FeeRecord its collectable Invoice (1:1).
 *
 * Payment.invoiceId is required, so a FeeRecord with no Invoice can never take money
 * and never shows up on the Student Fees page, which is built entirely from invoices.
 * Creating this here — rather than in each caller — means manual creation and bulk
 * generation are both collectable through the existing payment, receipt and
 * void/refund flow with no second implementation of any of it.
 *
 * Idempotent: a record can only have one bridge (enforced by a unique index), and a
 * record with no balance is waived, so it gets no Invoice and never looks collectable.
 */
export async function ensureInvoiceForRecord(
  db: Db,
  args: {
    feeRecordId: string;
    studentId: string;
    amount: Prisma.Decimal;
    billingPeriod: string;
    categoryName: string;
    /** Invoice line item label; defaults to the category name. */
    itemName?: string;
    dueDate?: Date | null;
    /** Default true; collect passes false so new bills stay due unless paid. */
    applyCredit?: boolean;
  },
) {
  const total = roundMoney(money(args.amount));
  // Waived/zero charges must not become an invoice: the collect list would show a
  // $0 row and the "due" total would be polluted by a fee that is not owed.
  if (total.lte(0)) return null;

  const existing = await db.invoice.findFirst({ where: { migrationFeeRecordId: args.feeRecordId } });
  if (existing) return existing;

  const year = Number(args.billingPeriod.slice(0, 4)) || new Date().getFullYear();
  const isAdmission = ADMISSION_PERIOD_RE.test(args.billingPeriod);
  const academicYear = isAdmission
    ? `${year}-ADM`
    : academicYearForMonth(
        year,
        Number(args.billingPeriod.slice(5, 7)) || 1,
        await getAcademicYearStartMonth(db),
      );

  const created = await db.invoice.create({
    data: {
      studentId: args.studentId,
      // 'fee' keeps these out of the legacy tuition generator's dedupe scope.
      type: 'fee',
      totalAmount: total,
      paidAmount: money(0),
      status: 'unpaid',
      // Monthly fees keep YYYY-MM so the existing billing-month filter works;
      // admission keeps YYYY-ADM, which the UI renders as "Admission".
      billingMonth: args.billingPeriod,
      academicYear,
      dueDate: args.dueDate ?? null,
      invoiceNo: (await nextInvoiceNumber(db as Tx, academicYear)).invoiceNo,
      migrationFeeRecordId: args.feeRecordId,
      items: { create: [{ name: args.itemName ?? args.categoryName, amount: total }] },
    },
    include: { items: true },
  });
  if (args.applyCredit !== false) {
    await applyStudentCreditToInvoice(db, created.id);
  }
  const refreshed = await db.invoice.findUnique({
    where: { id: created.id },
    include: { items: true },
  });
  return refreshed ?? created;
}

async function resolveStudentClass(db: Db, student: { id: string; class: string; section: string }) {
  const exact = await db.schoolClass.findFirst({
    where: { name: student.class, section: student.section },
  });
  if (exact) return exact;

  // Match generation preview's fallback only when this class has one section;
  // never guess between multiple sections.
  const classRows = await db.schoolClass.findMany({
    where: { name: student.class },
    orderBy: { id: 'asc' },
  });
  return classRows.length === 1 ? classRows[0] : null;
}

/** Payments are money that has already been received, so the record status is derived from them. */
export function deriveRecordStatus(
  amount: Prisma.Decimal,
  payments: Array<{ amount: any; creditAmount?: any; status?: string | null }>,
): string {
  const paid = (payments ?? [])
    .filter((p) => !isVoidedPayment(p))
    .reduce((s, p) => s.plus(money(p.amount).minus(money(p.creditAmount ?? 0))), money(0));
  const net = roundMoney(money(amount).minus(paid));
  if (money(amount).lte(0) || net.lte(0)) return money(amount).lte(0) ? 'waived' : 'paid';
  return paid.gt(0) ? 'partial' : 'due';
}

function isVoidedPayment(p: { status?: string | null }): boolean {
  const status = p.status == null ? '' : String(p.status).toLowerCase();
  return status === 'voided' || status === 'refunded';
}

/** Recompute a record's status from its payments. Call after any payment/void change. */
export async function refreshRecordStatus(db: Db, feeRecordId: string) {
  const record = await db.feeRecord.findUnique({
    where: { id: feeRecordId },
    include: { payments: { select: { amount: true, creditAmount: true, status: true } } },
  });
  if (!record) return null;
  // A voided record is archived: payment recalculation must never revive it.
  if (record.status === 'voided') return record;
  const status = deriveRecordStatus(record.amount, record.payments);
  return db.feeRecord.update({ where: { id: feeRecordId }, data: { status } });
}

/**
 * Only free-text notes are editable here. Amount, discount and status are
 * derived (amount is fixed at creation; status comes from real payments /
 * voids), so direct edits can never make the record disagree with its
 * bridged invoice and the ledger.
 */
export async function updateFeeRecord(
  db: Db,
  id: string,
  updates: { notes?: string | null },
) {
  const data: Record<string, unknown> = {};
  if (updates.notes !== undefined) data.notes = updates.notes;
  if (Object.keys(data).length === 0) {
    throw new FeeError(400, 'No editable fields supplied.');
  }
  try {
    return await db.feeRecord.update({ where: { id }, data: data as any });
  } catch (error: any) {
    if (error?.code === 'P2025') throw new FeeError(404, 'Fee record not found.');
    throw error;
  }
}

export interface VoidFeeRecordInput {
  reason: string;
  actor?: string | null;
}

/**
 * Void/archive a fee record instead of deleting it.
 *
 * Rules:
 *  - A reason is mandatory and the action is written to AuditLog.
 *  - Active payments block voiding; they must be voided/refunded first via the
 *    payment flow (which writes its own audit).
 *  - The record and its bridged invoice are retained forever (financial history);
 *    the invoice is marked 'voided' so balances/due totals exclude it while
 *    reports/lists keep it visible.
 *  - Partial unique indexes ignore `status = 'voided'`, so re-billing the same
 *    student/category/period succeeds after a void.
 */
export async function voidFeeRecord(db: Db, id: string, input: VoidFeeRecordInput) {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) throw new FeeError(400, 'A reason is required to void a fee record.');
  if (reason.length > 500) throw new FeeError(400, 'Void reason must be at most 500 characters.');

  const run = async (tx: Db) => {
    const record = await tx.feeRecord.findUnique({
      where: { id },
      include: {
        category: { select: { name: true, code: true } },
        payments: { select: { id: true, status: true, amount: true } },
        invoice: {
          select: {
            id: true,
            status: true,
            totalAmount: true,
            payments: { select: { id: true, status: true, amount: true } },
          },
        },
      },
    });
    if (!record) throw new FeeError(404, 'Fee record not found.');
    if (record.status === 'voided') throw new FeeError(409, 'Fee record is already voided.');

    const activePayments = [...record.payments, ...(record.invoice?.payments ?? [])].filter(
      (p) => !isVoidedPayment(p),
    );
    if (activePayments.length > 0) {
      throw new FeeError(
        409,
        'This fee record has active payments against it. Void or refund the payments before voiding the record.',
      );
    }

    const now = new Date();
    const voided = await tx.feeRecord.update({
      where: { id },
      data: {
        status: 'voided',
        voidedAt: now,
        voidedBy: input.actor?.trim() || null,
        voidReason: reason,
      },
    });

    if (record.category?.code.toUpperCase() === 'ADMISSION') {
      await tx.student.updateMany({
        where: { id: record.studentId, admissionFeeRecordId: id },
        data: { admissionFeeRecordId: null },
      });
    }

    // Keep the bridged invoice for audit history, but mark it voided so it leaves
    // balances/due totals and can never accept another payment.
    if (record.invoice) {
      await tx.invoice.update({
        where: { id: record.invoice.id },
        data: { status: 'voided' },
      });
    }

    // With no active payments left, an unreversed income row linked to this record
    // would be a data inconsistency; reverse it so voided income is never counted.
    const reversed = await tx.ledgerEntry.updateMany({
      where: {
        type: 'income',
        reversedAt: null,
        OR: [
          { feeRecordId: id },
          ...(record.invoice ? [{ referenceInvoice: record.invoice.id }] : []),
        ],
      },
      data: { reversedAt: now },
    });

    await logAudit(tx as Tx, {
      action: 'fee_record.void',
      entity: 'FeeRecord',
      entityId: id,
      actor: input.actor ?? undefined,
      reason,
      meta: {
        studentId: record.studentId,
        categoryId: record.categoryId,
        categoryName: record.category?.name ?? null,
        billingPeriod: record.billingPeriod,
        amount: money(record.amount).toFixed(2),
        priorStatus: record.status,
        paymentsOnRecord: record.payments.length,
        invoiceId: record.invoice?.id ?? null,
        invoiceStatus: record.invoice?.status ?? null,
        reversedLedgerEntries: reversed.count,
        voidedAt: now.toISOString(),
      },
    });

    return {
      record: voided,
      invoice: record.invoice ? { id: record.invoice.id, status: 'voided' } : null,
      reversedLedgerEntries: reversed.count,
    };
  };

  if (typeof (db as any).$transaction === 'function') {
    return (db as PrismaClient).$transaction(run, FEE_TX_OPTIONS);
  }
  return run(db);
}