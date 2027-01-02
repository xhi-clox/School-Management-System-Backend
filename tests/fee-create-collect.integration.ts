import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { Prisma, PrismaClient } from '@prisma/client';
import { collectFeeRecords } from '../src/fees/collect';
import { createFeeRecord } from '../src/fees/records';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL must point to the disposable local fee test database.');
const database = new URL(databaseUrl);
if (
  database.hostname !== '127.0.0.1' ||
  !database.pathname.endsWith('_test')
) {
  throw new Error('Refusing to run destructive integration tests: use a local 127.0.0.1 database ending in _test.');
}

const prisma = new PrismaClient();
const paymentDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
let fixtureNumber = 0;

interface Fixture {
  studentId: string;
  categories: [string, string];
  userId: string;
}

async function createFixture(label: string): Promise<Fixture> {
  fixtureNumber += 1;
  const suffix = `${fixtureNumber}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const className = `Test Grade ${suffix}`;
  const schoolClass = await prisma.schoolClass.create({
    data: { name: className, section: 'A' },
  });
  const student = await prisma.student.create({
    data: {
      name: `${label} Student`,
      admissionNo: `FEE-${suffix}`,
      class: className,
      section: 'A',
      roll: 1,
      gender: 'Other',
      academicYear: '2027',
      admissionDate: new Date('2025-01-01T00:00:00.000Z'),
      admissionStatus: 'completed',
      admissionProrationMode: 'full',
      status: 'Active',
    },
  });
  const categories = await Promise.all([
    prisma.feeCategory.create({
      data: { name: `A Fee ${suffix}`, code: `A_${suffix.toUpperCase()}` },
    }),
    prisma.feeCategory.create({
      data: { name: `B Fee ${suffix}`, code: `B_${suffix.toUpperCase()}` },
    }),
  ]);
  await Promise.all([
    prisma.feeAssignment.create({
      data: { categoryId: categories[0].id, classId: schoolClass.id, amount: new Prisma.Decimal(100) },
    }),
    prisma.feeAssignment.create({
      data: { categoryId: categories[1].id, classId: schoolClass.id, amount: new Prisma.Decimal(50) },
    }),
  ]);
  const user = await prisma.user.create({
    data: {
      email: `fee-test-${suffix}@example.test`,
      password: 'not-used-by-integration-test',
      name: 'Fee Test Admin',
      role: 'Admin',
    },
  });
  return { studentId: student.id, categories: [categories[0].id, categories[1].id], userId: user.id };
}

function request(
  fixture: Fixture,
  options: {
    categories?: string[];
    periods?: string[];
    existingInvoiceIds?: string[];
    expectedTotal: number;
    paymentAmount?: number;
    key?: string;
    method?: string;
    date?: Date;
  },
) {
  return {
    studentId: fixture.studentId,
    categoryIds: options.categories ?? [],
    billingPeriods: options.periods ?? [],
    existingInvoiceIds: options.existingInvoiceIds ?? [],
    expectedTotal: new Prisma.Decimal(options.expectedTotal),
    idempotencyKey: options.key ?? randomUUID(),
    actor: 'fee-test-admin@example.test',
    ...(options.paymentAmount !== undefined
      ? {
          payment: {
            amount: new Prisma.Decimal(options.paymentAmount),
            method: options.method ?? 'cash',
            date: options.date ?? paymentDate,
          },
        }
      : {}),
  };
}

async function createExistingInvoice(fixture: Fixture, categoryId = fixture.categories[0], period = '2027-01') {
  return createFeeRecord(prisma, {
    studentId: fixture.studentId,
    categoryId,
    billingPeriod: period,
    source: 'manual',
    actor: 'fee-test-admin@example.test',
  });
}

async function testFullPaymentAcrossMonthsAndCategories() {
  const fixture = await createFixture('full');
  const result = await collectFeeRecords(prisma, request(fixture, {
    categories: fixture.categories,
    periods: ['2027-01', '2027-02'],
    expectedTotal: 300,
    paymentAmount: 300,
  }));
  assert.equal(result.records.length, 4);
  assert.equal(result.invoices.length, 4);
  assert.equal(result.payments.length, 4);
  assert.equal(result.amountPaid, 300);
  assert.equal(result.amountDue, 0);
  assert(result.payments.every((payment) => payment.collectionId === result.collectionId));
  const records = await prisma.feeRecord.findMany({
    where: { studentId: fixture.studentId },
    select: { batchId: true },
  });
  assert(records.every((record) => record.batchId === result.batchId));
  assert.equal(
    await prisma.ledgerEntry.count({ where: { studentId: fixture.studentId, type: 'income' } }),
    4,
  );
  console.log('PASS full payment across months and fee types');
}

async function testPartialPaymentOldestFirst() {
  const fixture = await createFixture('partial');
  const result = await collectFeeRecords(prisma, request(fixture, {
    categories: fixture.categories,
    periods: ['2027-01', '2027-02'],
    expectedTotal: 300,
    paymentAmount: 175,
  }));
  assert.deepEqual(
    result.invoices.map((invoice) => invoice.appliedAmount),
    [100, 50, 25, 0],
  );
  assert.equal(result.amountDue, 125);
  assert.equal(result.payments.length, 3);
  console.log('PASS partial payment allocates oldest billing period first');
}

async function testKeepBillsDue() {
  const fixture = await createFixture('due');
  const result = await collectFeeRecords(prisma, request(fixture, {
    categories: fixture.categories,
    periods: ['2027-01'],
    expectedTotal: 150,
  }));
  assert.equal(result.records.length, 2);
  assert.equal(result.amountPaid, 0);
  assert.equal(result.amountDue, 150);
  assert.equal(result.payments.length, 0);
  assert.equal(
    await prisma.ledgerEntry.count({ where: { studentId: fixture.studentId } }),
    0,
  );
  console.log('PASS no-payment creation leaves bills due without payments or ledger entries');
}

async function testExistingDueWithNewBills() {
  const fixture = await createFixture('existing');
  const previous = await createExistingInvoice(fixture);
  assert(previous.invoiceId);
  const result = await collectFeeRecords(prisma, request(fixture, {
    categories: [fixture.categories[1]],
    periods: ['2027-02'],
    existingInvoiceIds: [previous.invoiceId],
    expectedTotal: 150,
    paymentAmount: 150,
  }));
  assert.equal(result.records.length, 1);
  assert(result.invoices.some((invoice) => invoice.invoiceId === previous.invoiceId));
  assert.equal(result.amountDue, 0);
  assert.equal(
    await prisma.feeRecord.count({ where: { studentId: fixture.studentId } }),
    2,
  );
  console.log('PASS selected older unpaid invoice collects with newly created bill');
}

async function testIdempotencyAndConcurrentSameInvoice() {
  const fixture = await createFixture('idempotent');
  const base = request(fixture, {
    categories: [fixture.categories[0]],
    periods: ['2027-01'],
    expectedTotal: 100,
    paymentAmount: 100,
    key: `same-key-${randomUUID()}`,
  });
  const [first, retry] = await Promise.all([
    collectFeeRecords(prisma, base),
    collectFeeRecords(prisma, base),
  ]);
  assert.equal(first.collectionId, retry.collectionId);
  assert.equal(
    await prisma.payment.count({ where: { collectionId: first.collectionId } }),
    1,
  );
  await assert.rejects(
    collectFeeRecords(prisma, { ...base, payment: { ...base.payment!, amount: new Prisma.Decimal(50) } }),
    (error: any) => error?.status === 409,
  );
  console.log('PASS simultaneous duplicate submission replays one collection and rejects key/body mismatch');

  const racingFixture = await createFixture('race');
  const invoice = await createExistingInvoice(racingFixture);
  assert(invoice.invoiceId);
  const competing = (key: string) => collectFeeRecords(prisma, request(racingFixture, {
    existingInvoiceIds: [invoice.invoiceId!],
    expectedTotal: 100,
    paymentAmount: 100,
    key,
  }));
  const raced = await Promise.allSettled([
    competing(`race-a-${randomUUID()}`),
    competing(`race-b-${randomUUID()}`),
  ]);
  assert.equal(raced.filter((entry) => entry.status === 'fulfilled').length, 1);
  assert.equal(
    await prisma.payment.count({ where: { invoiceId: invoice.invoiceId } }),
    1,
  );
  console.log('PASS concurrent collections on one invoice cannot overpay');
}

async function testLastPaymentFailureRollsBackEverything() {
  const fixture = await createFixture('rollback');
  await prisma.$executeRawUnsafe('CREATE SEQUENCE fee_collect_failure_sequence START 1');
  await prisma.$executeRawUnsafe(`
    CREATE FUNCTION fail_second_fee_collection_payment() RETURNS trigger AS $$
    BEGIN
      IF NEW."collectionId" IS NOT NULL AND nextval('fee_collect_failure_sequence') = 2 THEN
        RAISE EXCEPTION 'injected last-bill payment failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER fail_second_fee_collection_payment
      BEFORE INSERT ON "Payment"
      FOR EACH ROW EXECUTE FUNCTION fail_second_fee_collection_payment()
  `);
  try {
    await assert.rejects(
      collectFeeRecords(prisma, request(fixture, {
        categories: [fixture.categories[0]],
        periods: ['2027-01', '2027-02'],
        expectedTotal: 200,
        paymentAmount: 200,
      })),
      /injected last-bill payment failure/,
    );
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_second_fee_collection_payment ON "Payment"');
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS fail_second_fee_collection_payment()');
    await prisma.$executeRawUnsafe('DROP SEQUENCE IF EXISTS fee_collect_failure_sequence');
  }
  assert.equal(await prisma.feeRecord.count({ where: { studentId: fixture.studentId } }), 0);
  assert.equal(await prisma.invoice.count({ where: { studentId: fixture.studentId } }), 0);
  assert.equal(await prisma.payment.count({ where: { invoice: { studentId: fixture.studentId } } }), 0);
  assert.equal(await prisma.ledgerEntry.count({ where: { studentId: fixture.studentId } }), 0);
  assert.equal(await prisma.feeCollection.count({ where: { studentId: fixture.studentId } }), 0);
  console.log('PASS failure on last payment rolls back created records, invoices, payments and ledger rows');
}

async function testValidationGuards() {
  const fixture = await createFixture('validation');
  const invoice = await createExistingInvoice(fixture);
  assert(invoice.invoiceId);

  await assert.rejects(
    collectFeeRecords(prisma, request(fixture, {
      categories: [fixture.categories[0], fixture.categories[0]],
      periods: ['2027-01'],
      expectedTotal: 0,
    })),
    (error: any) => error?.status === 400,
  );
  await assert.rejects(
    collectFeeRecords(prisma, request(fixture, {
      existingInvoiceIds: [invoice.invoiceId],
      expectedTotal: 99,
    })),
    (error: any) => error?.status === 409,
  );
  await assert.rejects(
    collectFeeRecords(prisma, request(fixture, {
      existingInvoiceIds: [invoice.invoiceId],
      expectedTotal: 100,
      paymentAmount: 101,
    })),
    (error: any) => error?.status === 400,
  );
  await assert.rejects(
    collectFeeRecords(prisma, request(fixture, {
      existingInvoiceIds: [invoice.invoiceId],
      expectedTotal: 100,
      paymentAmount: 100,
      date: new Date('2035-01-01T00:00:00.000Z'),
    })),
    (error: any) => error?.status === 400,
  );

  const otherStudent = await createFixture('foreign');
  await assert.rejects(
    collectFeeRecords(prisma, request(otherStudent, {
      existingInvoiceIds: [invoice.invoiceId],
      expectedTotal: 100,
    })),
    (error: any) => error?.status === 400,
  );

  const paid = await collectFeeRecords(prisma, request(fixture, {
    existingInvoiceIds: [invoice.invoiceId],
    expectedTotal: 100,
    paymentAmount: 100,
  }));
  await assert.rejects(
    collectFeeRecords(prisma, request(fixture, {
      existingInvoiceIds: [invoice.invoiceId],
      expectedTotal: 0,
    })),
    (error: any) => error?.status === 409,
  );
  await prisma.invoice.update({
    where: { id: invoice.invoiceId },
    data: { status: 'voided' },
  });
  await assert.rejects(
    collectFeeRecords(prisma, request(fixture, {
      existingInvoiceIds: [invoice.invoiceId],
      expectedTotal: 0,
    })),
    (error: any) => error?.status === 400,
  );
  assert.equal(paid.amountDue, 0);
  console.log('PASS duplicate, stale total, overpayment, future date, foreign, paid and voided bill guards');
}

async function startApiServer(userId: string): Promise<{ child: ChildProcess; token: string; port: number }> {
  const port = 44381;
  const secret = `integration-only-${randomUUID()}`;
  const token = jwt.sign({ userId, role: 'Admin' }, secret);
  const child = spawn(process.execPath, [path.join(process.cwd(), 'dist', 'index.js')], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      DIRECT_URL: databaseUrl,
      JWT_SECRET: secret,
      PORT: String(port),
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (data) => { logs = `${logs}${data}`.slice(-8000); });
  child.stderr?.on('data', (data) => { logs = `${logs}${data}`.slice(-8000); });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test API exited early: ${logs}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return { child, token, port };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  child.kill();
  throw new Error(`Test API did not become ready: ${logs}`);
}

async function testPaymentVoidAndRefundRoutes() {
  const fixture = await createFixture('reverse');
  const api = await startApiServer(fixture.userId);
  const headers = {
    Authorization: `Bearer ${api.token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': `api-payment-${randomUUID()}`,
  };
  const postPayment = async (invoiceId: string, amount: number) => {
    const response = await fetch(`http://127.0.0.1:${api.port}/payments`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': `api-payment-${randomUUID()}` },
      body: JSON.stringify({ invoiceId, amount, method: 'cash' }),
    });
    const body = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  try {
    const voidTarget = await createExistingInvoice(fixture, fixture.categories[0], '2027-01');
    assert(voidTarget.invoiceId);
    const voidPayment = await postPayment(voidTarget.invoiceId, 100);
    const voidResponse = await fetch(`http://127.0.0.1:${api.port}/payments/${voidPayment.id}/void`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'integration test void' }),
    });
    assert.equal(voidResponse.status, 200, await voidResponse.text());
    assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: voidPayment.id } })).status, 'voided');

    const refundTarget = await createExistingInvoice(fixture, fixture.categories[1], '2027-02');
    assert(refundTarget.invoiceId);
    const refundPayment = await postPayment(refundTarget.invoiceId, 50);
    const refundResponse = await fetch(`http://127.0.0.1:${api.port}/payments/${refundPayment.id}/refund`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': `refund-${randomUUID()}` },
      body: JSON.stringify({ reason: 'integration test refund' }),
    });
    assert.equal(refundResponse.status, 200, await refundResponse.text());
    assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: refundPayment.id } })).status, 'refunded');
    assert(
      await prisma.ledgerEntry.count({
        where: { paymentId: refundPayment.id, type: 'expense', reversedAt: null },
      }) > 0,
    );
    console.log('PASS existing POST /payments, /payments/:id/void and /payments/:id/refund routes');
  } finally {
    api.child.kill();
  }
}

async function main() {
  try {
    await prisma.institute.create({
      data: {
        email: `fee-test-institute-${randomUUID()}@example.test`,
        name: 'Isolated fee collection test',
        academicYearStartMonth: 1,
      },
    });
    await testFullPaymentAcrossMonthsAndCategories();
    await testPartialPaymentOldestFirst();
    await testKeepBillsDue();
    await testExistingDueWithNewBills();
    await testIdempotencyAndConcurrentSameInvoice();
    await testLastPaymentFailureRollsBackEverything();
    await testValidationGuards();
    await testPaymentVoidAndRefundRoutes();
    console.log('ALL FEE CREATE-AND-COLLECT INTEGRATION TESTS PASSED');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
