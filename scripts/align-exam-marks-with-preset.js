/**
 * Align an exam's schedule mark scales with a schedule preset.
 *
 * Why this exists: the bulk schedule endpoint used to treat the exam's grading
 * template totalFull as authoritative even for percentage-style (100-mark)
 * templates, which upgraded every preset subject to 100 marks. This script
 * restores the per-subject full/pass marks defined in the preset directly in
 * the database.
 *
 * Usage:
 *   node scripts/align-exam-marks-with-preset.js
 *   node scripts/align-exam-marks-with-preset.js --exam-name "Annual Examination 2026" \
 *     --preset-name "SECOND SEMESTER EXAMINATION 2026" --apply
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
const examName = valueFor('--exam-name', 'Annual Examination 2026');
const presetName = valueFor('--preset-name', 'SECOND SEMESTER EXAMINATION 2026');

(async () => {
  const exam = await prisma.exam.findFirst({ where: { name: examName }, include: { type: true } });
  if (!exam) throw new Error(`Exam not found: ${examName}`);

  const preset = await prisma.examPreset.findFirst({
    where: { name: presetName },
    include: { classes: { include: { subjects: { orderBy: { position: 'asc' } } } } },
  });
  if (!preset) throw new Error(`Preset not found: ${presetName}`);

  const [classes, subjects, schedules, resultCount] = await Promise.all([
    prisma.schoolClass.findMany(),
    prisma.subject.findMany(),
    prisma.examSchedule.findMany({ where: { examId: exam.id }, include: { subject: true, class: true } }),
    prisma.result.count({ where: { examId: exam.id } }),
  ]);
  if (resultCount > 0 && !process.argv.includes('--force')) {
    throw new Error(`Exam has ${resultCount} result(s). Changing the mark scale would invalidate them. Re-run with --force if you are sure.`);
  }

  const subjectName = new Map(subjects.map((s) => [s.id, s.name]));
  const presetClassKey = (className, section) => `${className}|${section || ''}`;
  const presetByClass = new Map(preset.classes.map((c) => [presetClassKey(c.className, c.section), c]));

  const rows = schedules
    .map((schedule) => {
      const cls = schedule.class
        ? classes.find((c) => c.id === schedule.classId)
        : null;
      if (!cls) {
        // Global schedule (no class): only safe when the preset has a single
        // class entry defining this subject; otherwise leave untouched.
        return null;
      }
      const pc = presetByClass.get(presetClassKey(cls.name, cls.section));
      if (!pc) return null;
      const ps = pc.subjects.find((s) => s.subjectId === schedule.subjectId);
      if (!ps) return null;
      const fullMarks = Number(ps.fullMarks) || null;
      const passMarks = fullMarks
        ? (Number(ps.passMarks) || Math.round(fullMarks * 0.33))
        : null;
      if (!fullMarks) return null;
      return {
        id: schedule.id,
        classLabel: `${cls.name} ${cls.section}`,
        subject: schedule.subject.name,
        from: { full: schedule.fullMarks, pass: schedule.passMarks, written: schedule.writtenFullMarks },
        to: {
          fullMarks,
          passMarks,
          writtenFullMarks: fullMarks,
          writtenPassMarks: passMarks,
          mcqFullMarks: 0,
          mcqPassMarks: 0,
          practicalFullMarks: 0,
          practicalPassMarks: 0,
        },
      };
    })
    .filter(Boolean);

  const changed = rows.filter((r) => Number(r.from.full) !== r.to.fullMarks || Number(r.from.pass) !== r.to.passMarks);

  console.log(`Exam:   ${exam.name} (${exam.id}) — template ${exam.type.name}`);
  console.log(`Preset: ${preset.name} (${preset.id})`);
  console.log(`Schedules examined: ${schedules.length}, mapped: ${rows.length}, need change: ${changed.length}`);
  console.log('\nPreset mark scales by class:');
  for (const pc of preset.classes.sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }))) {
    const halves = pc.subjects.filter((s) => Number(s.fullMarks) === 50).map((s) => subjectName.get(s.subjectId));
    const hundreds = pc.subjects.filter((s) => Number(s.fullMarks) === 100).map((s) => subjectName.get(s.subjectId));
    console.log(`  ${pc.className} ${pc.section || ''}: 50 → [${halves.join(', ') || '—'}] | 100 → [${hundreds.join(', ') || '—'}]`);
  }

  if (changed.length) {
    console.log('\nPending changes:');
    for (const r of changed) {
      console.log(`  ${r.classLabel} / ${r.subject}: full ${r.from.full ?? '—'} → ${r.to.fullMarks}, pass ${r.from.pass ?? '—'} → ${r.to.passMarks} (written full ${r.from.written ?? '—'} → ${r.to.writtenFullMarks})`);
    }
  } else {
    console.log('\nAll mapped schedules already match the preset.');
  }

  if (!apply) {
    console.log('\nDry run. Re-run with --apply to write these changes.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    for (const r of changed) {
      await tx.examSchedule.update({ where: { id: r.id }, data: r.to });
    }
  }, { timeout: 120000, maxWait: 10000 });

  console.log(`\nApplied ${changed.length} schedule update(s).`);
})().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
