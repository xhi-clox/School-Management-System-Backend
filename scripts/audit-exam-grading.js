/**
 * Read-only audit of exam grading consistency.
 *
 * For every exam it checks that:
 *   1. each schedule's grading template (gradingTypeId, or the exam type when
 *      null) is on the SAME mark scale as the schedule's fullMarks;
 *   2. each schedule carries a grading snapshot on that same scale;
 *   3. no result exceeds its subject's full marks (marks or component sum).
 *
 * Usage (inside School-Management-System-Backend):
 *   node scripts/audit-exam-grading.js
 *   node scripts/audit-exam-grading.js --exam-name "Annual Examination 2026"
 *
 * Exit code is 1 when any inconsistency is found, so this can gate a deploy.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const examNameIndex = process.argv.indexOf('--exam-name');
const examName = examNameIndex >= 0 ? process.argv[examNameIndex + 1] : null;

(async () => {
  const [types, bands] = await Promise.all([
    prisma.examType.findMany(),
    prisma.gradingSystem.findMany(),
  ]);
  const typeName = new Map(types.map((t) => [t.id, t.name]));
  const templateFull = new Map();
  for (const band of bands) {
    if (Number(band.totalFull) > 0 && !templateFull.has(band.examTypeId)) {
      templateFull.set(band.examTypeId, Number(band.totalFull));
    }
  }

  const exams = await prisma.exam.findMany({
    where: examName ? { name: { contains: examName, mode: 'insensitive' } } : {},
    include: { type: true },
    orderBy: { startDate: 'asc' },
  });
  if (!exams.length) throw new Error(`No exam matching "${examName || '*'}"`);

  let problems = 0;
  for (const exam of exams) {
    const schedules = await prisma.examSchedule.findMany({
      where: { examId: exam.id },
      include: { subject: true, class: true },
    });
    const results = await prisma.result.findMany({
      where: { examId: exam.id },
      include: { student: true },
    });
    const byClassSubject = new Map(
      schedules.map((s) => [`${s.class?.name}|${s.class?.section}|${s.subjectId}`, s])
    );

    const rowProblems = [];
    for (const s of schedules) {
      const label = `${s.class?.name || 'GLOBAL'}${s.class?.section ? ' ' + s.class.section : ''}/${s.subject?.name}`;
      const effectiveTypeId = s.gradingTypeId || exam.typeId;
      const effectiveFull = templateFull.get(effectiveTypeId);
      const snapshot = s.gradingSnapshot && typeof s.gradingSnapshot === 'string'
        ? JSON.parse(s.gradingSnapshot)
        : s.gradingSnapshot;
      const snapshotFull = Number(snapshot?.totalFull) || null;

      if (Number(effectiveFull) !== Number(s.fullMarks)) {
        rowProblems.push(
          `TEMPLATE SCALE ${label}: full=${s.fullMarks} but template "${typeName.get(effectiveTypeId) || effectiveTypeId}" is ${effectiveFull ?? 'unknown'}`
        );
      }
      if (!snapshot) {
        rowProblems.push(`NO SNAPSHOT ${label}`);
      } else if (snapshotFull !== Number(s.fullMarks)) {
        rowProblems.push(`SNAPSHOT SCALE ${label}: full=${s.fullMarks} but snapshot=${snapshotFull}`);
      }
    }

    const resultProblems = [];
    for (const r of results) {
      const label = `${r.student?.name} ${r.student?.class}-${r.student?.section}`;
      const s = byClassSubject.get(`${r.student?.class}|${r.student?.section}|${r.subjectId}`);
      if (!s) {
        resultProblems.push(`NO SCHEDULE for result ${label} subject=${r.subjectId}`);
        continue;
      }
      if (Number(r.totalMarks) > Number(s.fullMarks) + 0.001) {
        resultProblems.push(`OVER FULL ${label}/${s.subject?.name}: ${r.totalMarks}/${s.fullMarks}`);
      }
      const componentSum = (Number(r.written) || 0) + (Number(r.mcq) || 0) + (Number(r.practical) || 0);
      if (componentSum > Number(s.fullMarks) + 0.001) {
        resultProblems.push(`COMPONENTS OVER FULL ${label}/${s.subject?.name}: ${componentSum}/${s.fullMarks}`);
      }
    }

    if (rowProblems.length || resultProblems.length) {
      problems += rowProblems.length + resultProblems.length;
      console.log(`\n=== ${exam.name} (${exam.status}, ${exam.type.name}) — problems ===`);
      for (const p of rowProblems) console.log('  ' + p);
      for (const p of resultProblems) console.log('  ' + p);
    } else {
      console.log(`${exam.name}: OK (${schedules.length} schedules, ${results.length} results)`);
    }
  }

  console.log(`\n${problems === 0 ? 'All exams consistent.' : `${problems} problem(s) found.`}`);
  if (problems > 0) process.exitCode = 1;
})().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
