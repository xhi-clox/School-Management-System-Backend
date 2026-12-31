import {
  academicYearForBillingPeriod,
  academicYearForDate,
  enrollmentForBillingPeriod,
  getAcademicYearStartMonth,
  money,
  roundMoney,
} from './shared';
import {
  Db,
  FeeError,
  createFeeRecord,
  checkDuplicate,
  findActiveOverride,
  computeCharge,
  isBillingPeriodBeforeAdmission,
  pickActiveOverride,
  toOverrideInput,
  type AmountSource,
} from './records';

/**
 * Bulk generation for any generatable fee category.
 *
 * The preview is the same computation the create step performs, so the numbers the
 * admin confirms are exactly what gets written. Creation goes through createFeeRecord,
 * which is the same function used by manual "Add Fee Record".
 */

export interface GenerationRequest {
  categoryId: string;
  billingPeriod: string;
  classId?: string | null;
}

export interface PreviewRow {
  studentId: string;
  studentName: string;
  admissionNo: string | null;
  className: string | null;
  section: string | null;
  roll: number | null;
  assignmentAmount: number;
  baseAmount: number;
  discountAmount: number;
  amount: number;
  overrideReason: string | null;
  amountSource: AmountSource;
  prorated: boolean;
  prorationType: string | null;
  proratedDays: number | null;
  totalDays: number | null;
}

/** A student not billed because their admission date or policy makes this month ineligible. */
export interface DeferredRow {
  studentId: string;
  studentName: string;
  admissionNo: string | null;
  className: string | null;
  section: string | null;
  reason: string;
}

export interface MissingRow {
  studentId: string;
  studentName: string;
  admissionNo: string | null;
  className: string | null;
  section: string | null;
  reason: string;
}

/** A student not billed because they are not Active. */
export interface InactiveRow {
  studentId: string;
  studentName: string;
  admissionNo: string | null;
  className: string | null;
  section: string | null;
  status: string;
  reason: string;
}

export interface AlreadyRecordedRow {
  studentId: string;
  studentName: string;
  admissionNo: string | null;
  className: string | null;
  section: string | null;
  recordId: string;
  amount: number;
  reason: string;
}

export interface GenerationPreview {
  categoryId: string;
  categoryName: string;
  billingPeriod: string;
  totalStudents: number;
  toGenerate: number;
  alreadyRecorded: number;
  missingAssignments: number;
  /** Students excluded because they are not Active. */
  inactive: number;
  /** Students not billed because they were not admitted yet or their policy defers billing. */
  deferred: number;
  totalAmount: number;
  students: PreviewRow[];
  alreadyRecordedRows: AlreadyRecordedRow[];
  missingRows: MissingRow[];
  inactiveRows: InactiveRow[];
  deferredRows: DeferredRow[];
}

async function loadEligibleStudents(db: Db) {
  return db.student.findMany({
    orderBy: [{ class: 'asc' }, { roll: 'asc' }],
    select: {
      id: true,
      name: true,
      admissionNo: true,
      class: true,
      section: true,
      roll: true,
      admissionDate: true,
      admissionProrationMode: true,
      status: true,
      academicYear: true,
    },
  });
}

/**
 * classId in the request may be a SchoolClass id or a plain class name. The UI works
 * in class names, so match whichever the caller supplied.
 */
async function filterByClass<T extends { class: string; section?: string | null }>(db: Db, students: T[], classId?: string | null): Promise<T[]> {
  if (!classId) return students;
  const classRow = await db.schoolClass.findFirst({ where: { id: classId } });
  if (!classRow) return students.filter((s) => s.class === classId);
  // A SchoolClass row is a specific class + section, so selecting "Class 1 - A"
  // must not also bill Class 1 - B.
  return students.filter(
    (s) => s.class === classRow.name && (s.section ?? '') === (classRow.section ?? ''),
  );
}

export async function buildGenerationPreview(db: Db, request: GenerationRequest): Promise<GenerationPreview> {
  const category = await db.feeCategory.findUnique({ where: { id: request.categoryId } });
  if (!category) throw new FeeError(404, 'Fee category not found.');
  // Preview must reject the same categories the execute path would: checking only
  // at execute time let the UI offer a run that was guaranteed to fail (or, for an
  // inactive category, fail row by row after showing a full preview).
  if (!category.isActive) {
    throw new FeeError(400, `Fee category "${category.name}" is inactive.`);
  }
  if (!category.isGeneratable) {
    throw new FeeError(
      400,
      `"${category.name}" is not generatable in bulk. Add it as an individual fee record instead.`,
    );
  }

  const allStudents = await loadEligibleStudents(db);
  const billingAcademicYear = await academicYearForBillingPeriod(db, request.billingPeriod);
  const startMonth = await getAcademicYearStartMonth(db);
  const currentAcademicYear = academicYearForDate(new Date(), startMonth);
  const enrollmentRecords = billingAcademicYear && allStudents.length
    ? await db.studentAcademicRecord.findMany({
        where: { studentId: { in: allStudents.map((student) => student.id) } },
        select: { studentId: true, academicYear: true, class: true, section: true, roll: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      })
    : [];
  const recordsByStudent = new Map<string, typeof enrollmentRecords>();
  for (const record of enrollmentRecords) {
    const records = recordsByStudent.get(record.studentId) ?? [];
    records.push(record);
    recordsByStudent.set(record.studentId, records);
  }
  const unresolvedStudents: typeof allStudents = [];
  const billingStudents = allStudents.flatMap((student) => {
    const enrollment = enrollmentRecords.length
      ? enrollmentForBillingPeriod(
          student,
          recordsByStudent.get(student.id) ?? [],
          request.billingPeriod,
          billingAcademicYear,
          currentAcademicYear,
        )
      : billingAcademicYear
        ? enrollmentForBillingPeriod(student, [], request.billingPeriod, billingAcademicYear, currentAcademicYear)
        : student;
    if (!enrollment) {
      unresolvedStudents.push(student);
      return [];
    }
    return [{
      ...student,
      class: enrollment.class,
      section: enrollment.section ?? '',
      roll: enrollment.roll ?? student.roll,
    }];
  });
  const scoped = await filterByClass(db, billingStudents, request.classId);

  // Withdrawn, inactive and graduated students must not be billed. They are reported
  // separately rather than dropped silently, so the totals can be reconciled.
  const students = scoped.filter((s) => s.status === 'Active');
  const inactiveRows: InactiveRow[] = scoped
    .filter((s) => s.status !== 'Active')
    .map((s) => ({
      studentId: s.id,
      studentName: s.name,
      admissionNo: s.admissionNo,
      className: s.class,
      section: s.section,
      status: s.status ?? 'unknown',
      reason: `Student is ${s.status ?? 'not active'}.`,
    }));

  const classNames = [...new Set(students.map((s) => s.class))];
  const classRows = await db.schoolClass.findMany({ where: { name: { in: classNames } } });

  // className + section -> SchoolClass.id
  const classIdByKey = new Map<string, string>();
  for (const row of classRows) {
    const section = row.section ?? '';
    classIdByKey.set(`${row.name}::${section}`, row.id);
    if (!classRows.some((r) => r.name === row.name && (r.section ?? '') !== section)) {
      // Fallback for students whose section no longer matches a class row.
      classIdByKey.set(`${row.name}::*`, row.id);
    }
  }

  const assignments = await db.feeAssignment.findMany({
    where: { categoryId: category.id, isActive: true },
  });
  const assignmentByClassId = new Map(assignments.map((a) => [a.classId, a]));

  // One query for existing records so previews stay fast on large schools.
  // One-time categories are checked across ALL periods (one charge per student
  // per category); recurring categories only for this billing period.
  const existingRecords = await db.feeRecord.findMany({
    where: {
      categoryId: category.id,
      studentId: { in: students.map((s) => s.id) },
      // Voided charges do not block re-billing.
      status: { not: 'voided' },
      ...(category.frequency === 'once' ? {} : { billingPeriod: request.billingPeriod }),
    },
    select: { id: true, studentId: true, amount: true, billingPeriod: true },
  });
  const existingByStudent = new Map(existingRecords.map((r) => [r.studentId, r]));

  const overrides = await db.studentFeeOverride.findMany({
    where: {
      categoryId: category.id,
      OR: [{ billingPeriod: request.billingPeriod }, { billingPeriod: null }],
      studentId: { in: students.map((s) => s.id) },
    },
    // Deterministic (newest first) so legacy duplicate overrides resolve the same way
    // as findActiveOverride used by createFeeRecord.
    orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });
  const overridesByStudent = new Map<string, typeof overrides>();
  for (const o of overrides) {
    const list = overridesByStudent.get(o.studentId) ?? [];
    list.push(o);
    overridesByStudent.set(o.studentId, list);
  }

  const students_: PreviewRow[] = [];
  const missingRows: MissingRow[] = unresolvedStudents
    .filter((student) => student.status === 'Active')
    .map((student) => ({
      studentId: student.id,
      studentName: student.name,
      admissionNo: student.admissionNo,
      className: null,
      section: null,
      reason: `No enrollment history for ${billingAcademicYear}; this fee cannot be safely back-billed.`,
    }));
  const alreadyRecordedRows: AlreadyRecordedRow[] = [];
  const deferredRows: DeferredRow[] = [];

  for (const student of students) {
    const base = {
      studentId: student.id,
      studentName: student.name,
      admissionNo: student.admissionNo,
      className: student.class,
      section: student.section,
    };

    const existing = existingByStudent.get(student.id);
    if (existing) {
      alreadyRecordedRows.push({
        ...base,
        recordId: existing.id,
        amount: roundMoney(existing.amount).toNumber(),
        reason:
          category.frequency === 'once'
            ? `Already has a one-time ${category.name} charge (${existing.billingPeriod}).`
            : `Already has a ${category.name} record for ${request.billingPeriod}.`,
      });
      continue;
    }

    if (isBillingPeriodBeforeAdmission(student.admissionDate, request.billingPeriod)) {
      deferredRows.push({
        ...base,
        reason: `Not billed: the student was admitted after ${request.billingPeriod}.`,
      });
      continue;
    }

    const classId = classIdByKey.get(`${student.class}::${student.section}`) ?? classIdByKey.get(`${student.class}::*`);
    const assignment = classId ? assignmentByClassId.get(classId) : undefined;

    if (!assignment) {
      missingRows.push({
        ...base,
        reason: classId
          ? `No ${category.name} amount assigned for ${student.class}${student.section ? ` - ${student.section}` : ''}.`
          : `Class "${student.class}" is not configured, so no ${category.name} amount could be found.`,
      });
      continue;
    }

    const override = pickActiveOverride(
      overridesByStudent.get(student.id) ?? [],
      request.billingPeriod,
    );
    const resolution = computeCharge({
      categoryFrequency: category.frequency,
      categoryProratesOnAdmission: category.prorateOnAdmission,
      studentAdmissionProrationMode: student.admissionProrationMode,
      admissionDate: student.admissionDate,
      billingPeriod: request.billingPeriod,
      assignmentAmount: assignment.amount,
      override: override ? toOverrideInput(override) : null,
    });

    if (resolution.billingDeferred) {
      deferredRows.push({
        ...base,
        reason: `Billing for ${category.name} starts next month per the student's admission setting.`,
      });
      continue;
    }

    students_.push({
      ...base,
      roll: student.roll,
      assignmentAmount: resolution.assignmentAmount.toNumber(),
      baseAmount: resolution.baseAmount.toNumber(),
      discountAmount: resolution.discountAmount.toNumber(),
      amount: resolution.finalAmount.toNumber(),
      overrideReason: resolution.overrideReason,
      amountSource: resolution.amountSource,
      prorated: !!resolution.prorationType,
      prorationType: resolution.prorationType,
      proratedDays: resolution.proratedDays,
      totalDays: resolution.totalDays,
    });
  }

  const totalAmount = students_.reduce((sum, row) => sum.plus(money(row.amount)), money(0));

  return {
    categoryId: category.id,
    categoryName: category.name,
    billingPeriod: request.billingPeriod,
    totalStudents: students.length,
    toGenerate: students_.length,
    alreadyRecorded: alreadyRecordedRows.length,
    missingAssignments: missingRows.length,
    inactive: inactiveRows.length,
    deferred: deferredRows.length,
    totalAmount: roundMoney(totalAmount).toNumber(),
    students: students_,
    alreadyRecordedRows,
    missingRows,
    inactiveRows,
    deferredRows,
  };
}

export interface GenerationResult {
  billingPeriod: string;
  categoryId: string;
  categoryName: string;
  created: number;
  skipped: number;
  waived: number;
  missing: number;
  /** Students skipped because they are not Active. */
  inactive: number;
  /** Students deferred to next month by their admission-month setting. */
  deferred: number;
  failed: number;
  totalAmount: number;
  createdRecords: Array<{ id: string; studentId: string; amount: number }>;
  failedRows: Array<{ studentId: string; studentName: string; reason: string }>;
}

/**
 * Runs the preview again (so amounts are fresh), then writes through createFeeRecord.
 * Rows that became duplicates between preview and confirm are reported as skipped
 * instead of aborting the whole run.
 */
export async function runGeneration(
  db: Db,
  request: GenerationRequest,
  actor?: string | null,
): Promise<GenerationResult> {
  // buildGenerationPreview validates the category (exists, active, generatable)
  // and recomputes amounts fresh, so the run path has no separate validation.
  const preview = await buildGenerationPreview(db, request);

  const createdRecords: GenerationResult['createdRecords'] = [];
  const failedRows: GenerationResult['failedRows'] = [];
  let skipped = 0;
  let waived = 0;
  let totalAmount = money(0);

  for (const row of preview.students) {
    try {
      // Invoice numbers are allocated inside each record's transaction (see
      // ensureInvoiceForRecord) so a failed/skipped row rolls its number back
      // instead of leaving a gap in the sequence.
      const outcome = await createFeeRecord(db, {
        studentId: row.studentId,
        categoryId: preview.categoryId,
        billingPeriod: request.billingPeriod,
        source: 'bulk_generation',
        actor: actor ?? null,
      });
      createdRecords.push({
        id: outcome.record.id,
        studentId: row.studentId,
        amount: roundMoney(outcome.record.amount).toNumber(),
      });
      totalAmount = totalAmount.plus(outcome.record.amount);
      if (outcome.record.status === 'waived') waived += 1;
    } catch (error: any) {
      if (error?.status === 409 || error?.code === 'P2002') {
        skipped += 1;
        continue;
      }
      failedRows.push({
        studentId: row.studentId,
        studentName: row.studentName,
        reason: error?.message ?? 'Unknown error',
      });
    }
  }

  return {
    billingPeriod: request.billingPeriod,
    categoryId: preview.categoryId,
    categoryName: preview.categoryName,
    created: createdRecords.length,
    skipped,
    waived,
    missing: preview.missingRows.length,
    inactive: preview.inactiveRows.length,
    deferred: preview.deferredRows.length,
    failed: failedRows.length,
    totalAmount: roundMoney(totalAmount).toNumber(),
    createdRecords,
    failedRows,
  };
}

export { checkDuplicate, findActiveOverride };