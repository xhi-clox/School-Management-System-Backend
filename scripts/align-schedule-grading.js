/**
 * Align every exam schedule with the grading template that matches its mark
 * scale, and refresh the frozen grading snapshot to match.
 *
 * Rule: a 50-mark paper is graded by the "50 Marks" template (bands stored as
 * raw marks, e.g. A+ 46-50 / 50), a 100-mark paper by the "100 Marks" template.
 * Templates are matched by their own totalFull. A schedule that already points
 * at a template on the same scale is left alone.
 *
 * Usage (inside School-Management-System-Backend):
 *   node scripts/align-schedule-grading.js                    # dry run, all exams
 *   node scripts/align-schedule-grading.js --exam-name "Annual Examination 2026" --apply
 *   node scripts/align-schedule-grading.js --apply
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

function valueFor(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const apply = process.argv.includes('--apply');
const examName = valueFor('--exam-name', null);

function templateScale(bands) {
  const full = bands.find((b) => Number(b.totalFull) > 0)?.totalFull;
  return Number(full) || null;
}

(async () => {
  const [types, allBands, classes] = await Promise.all([
    prisma.examType.findMany(),
    prisma.gradingSystem.findMany({ orderBy: { minPercent: 'asc' } }),
    prisma.schoolClass.findMany(),
  ]);
  const typeName = new Map(types.map((t) => [t.id, t.name]));
  const className = new Map(classes.map((c) => [c.id, `${c.name} ${c.section}`]));

  const bandsByType = new Map();
  for (const band of allBands) {
    if (!band.examTypeId) continue;
    if (!bandsByType.has(band.examTypeId)) bandsByType.set(band.examTypeId, []);
    bandsByType.get(band.examTypeId).push(band);
  }
  const scaleOf = new Map();
  const scaleIndex = new Map(); // scale -> [examTypeId]
  for (const [typeId, bands] of bandsByType) {
    const scale = templateScale(bands);
    if (!scale) continue;
    scaleOf.set(typeId, scale);
    if (!scaleIndex.has(scale)) scaleIndex.set(scale, []);
    if (!scaleIndex.get(scale).includes(typeId)) scaleIndex.get(scale).push(typeId);
  }

  console.log('Grading templates by scale:');
  for (const [scale, typeIds] of [...scaleIndex.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`  ${scale} marks → ${typeIds.map((id) => `${typeName.get(id)} (${id})`).join(', ')}`);
  }

  const pick = (fullMarks, preferred, examTypeId) => {
    const candidates = (Number(fullMarks) > 0 ? scaleIndex.get(Number(fullMarks)) : null) || [];
    if (preferred && candidates.includes(preferred)) return preferred;
    if (examTypeId && candidates.includes(examTypeId)) return examTypeId;
    if (candidates.length) return candidates[0];
    return preferred || examTypeId || null;
  };

  const exams = await prisma.exam.findMany({
    where: examName ? { name: { contains: examName, mode: 'insensitive' } } : {},
    include: { type: true },
    orderBy: { startDate: 'asc' },
  });
  if (!exams.length) throw new Error(`No exam matching "${examName || '*'}"`);

  let totalChanged = 0;
  const updates = [];

  for (const exam of exams) {
    const schedules = await prisma.examSchedule.findMany({
      where: { examId: exam.id },
      include: { subject: true },
      orderBy: [{ classId: 'asc' }, { sortOrder: 'asc' }],
    });
    const examChanges = [];

    for (const s of schedules) {
      const currentTypeId = s.gradingTypeId || null;
      const preferred = currentTypeId || exam.typeId;
      const recommended = pick(s.fullMarks, currentTypeId, exam.typeId);
      if (!recommended) continue;

      const recommendedScale = scaleOf.get(recommended) ?? null;
      const storedTypeId = recommended === exam.typeId ? null : recommended;
      const snapshot = s.gradingSnapshot && typeof s.gradingSnapshot === 'string'
        ? JSON.parse(s.gradingSnapshot)
        : s.gradingSnapshot;
      const snapshotTypeId = snapshot?.templateId || null;
      const snapshotScale = Number(snapshot?.totalFull) || null;
      const needsType = storedTypeId !== currentTypeId;
      const needsSnapshot = recommendedScale && (!snapshot || snapshotTypeId !== recommended || snapshotScale !== recommendedScale);

      if (!needsType && !needsSnapshot) continue;

      const bands = bandsByType.get(recommended) || [];
      const nextSnapshot = {
        templateId: recommended,
        templateName: typeName.get(recommended) || 'Grading Template',
        snapshotDate: new Date().toISOString(),
        totalFull: recommendedScale,
        bands: bands.map((b) => ({
          grade: b.grade,
          minPercent: b.minPercent,
          maxPercent: b.maxPercent,
          gp: b.gp,
          status: b.status,
          totalFull: b.totalFull,
        })),
      };
      examChanges.push({
        id: s.id,
        subject: s.subject?.name || s.subjectId,
        classLabel: s.classId ? className.get(s.classId) : 'GLOBAL',
        fullMarks: s.fullMarks,
        from: `${currentTypeId ? typeName.get(currentTypeId) : '(null→' + exam.type.name + ')'}${snapshotScale ? ` snapshot=${snapshotScale}` : ' no-snapshot'}`,
        to: `${typeName.get(recommended)} snapshot=${recommendedScale}`,
        data: {
          gradingTypeId: storedTypeId,
          gradingSnapshot: nextSnapshot,
        },
      });
    }

    if (examChanges.length) {
      console.log(`\n=== ${exam.name} (${exam.id}) — ${examChanges.length} row(s) to align ===`);
      for (const change of examChanges) {
        console.log(`  ${change.classLabel}/${change.subject} (full=${change.fullMarks}) ${change.from} → ${change.to}`);
      }
      updates.push(...examChanges.map((c) => ({ id: c.id, data: c.data })));
      totalChanged += examChanges.length;
    } else {
      console.log(`\n=== ${exam.name} (${exam.id}) — already aligned ===`);
    }
  }

  if (!totalChanged) {
    console.log('\nAll schedules already use a grading template that matches their scale.');
    return;
  }
  console.log(`\nTotal: ${totalChanged} schedule row(s) need alignment.`);

  if (!apply) {
    console.log('Dry run. Re-run with --apply to write these changes.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    for (const update of updates) {
      await tx.examSchedule.update({ where: { id: update.id }, data: update.data });
    }
  }, { timeout: 120000, maxWait: 10000 });

  console.log(`Applied ${updates.length} schedule update(s).`);
  console.log('Next: regrade affected exams so stored result grades follow the new template, e.g.');
  console.log('  node scripts/regrade-exam.js --exam="SECOND SEMESTER EXAMINATION 2026" --apply');
})().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
