import { db, sql } from "../lib/db.js";

/**
 * Money, recorded. Never taken.
 *
 * Nothing in this file moves a franc. Fees are paid at the bursary, into the
 * bank, or by Mobile Money to WIPEG's own number; this records that it
 * happened. There is no gateway, no webhook and no column anywhere that
 * could hold a card number.
 *
 * The ledger is append-only. A receipt entered wrongly is corrected by
 * adding a negative row that points at it, never by editing or deleting the
 * original. "We took 50,000 and then reversed it" is the truth; "we never
 * took it" is not.
 */

// -------------------------------------------------------- fee schedules

export function listSchedules(yearId?: string | null) {
  let q = db
    .selectFrom("fee_schedules as fs")
    .innerJoin("departments as d", "d.id", "fs.department_id")
    .innerJoin("academic_years as ay", "ay.id", "fs.academic_year_id")
    .leftJoin("specialisations as sp", "sp.id", "fs.specialisation_id")
    .select([
      "fs.id",
      "fs.level",
      "fs.tuition_total",
      "fs.is_active",
      "d.name as department",
      "ay.label as academic_year",
      sql<string>`coalesce(sp.name, 'Level 1 (shared)')`.as("specialisation"),
      sql<number>`(
        SELECT coalesce(sum(i.amount), 0)::bigint
          FROM fee_schedule_installments i
         WHERE i.fee_schedule_id = fs.id
      )`.as("instalments_total"),
      sql<number>`(
        SELECT count(*)::int FROM fee_schedule_installments i
         WHERE i.fee_schedule_id = fs.id
      )`.as("instalments"),
    ])
    .orderBy("ay.label", "desc")
    .orderBy("d.name")
    .orderBy("fs.level");

  if (yearId) q = q.where("fs.academic_year_id", "=", yearId);
  return q.execute();
}

/**
 * Create a schedule and its instalments together.
 *
 * One transaction, because the schema has a view that reports any schedule
 * whose instalments do not add up to the total. Creating the header alone
 * would leave a row that is, correctly, flagged as broken.
 */
export async function createSchedule(input: {
  academicYearId: string;
  departmentId: string;
  specialisationId: string | null;
  level: number;
  tuitionTotal: number;
  instalments: { label: string; amount: number; dueOn: string }[];
}) {
  return db.transaction().execute(async (trx) => {
    const schedule = await trx
      .insertInto("fee_schedules")
      .values({
        academic_year_id: input.academicYearId,
        department_id: input.departmentId,
        specialisation_id: input.specialisationId,
        level: input.level,
        tuition_total: input.tuitionTotal,
      })
      .returning(["id", "tuition_total"])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto("fee_schedule_installments")
      .values(
        input.instalments.map((i, index) => ({
          fee_schedule_id: schedule.id,
          sequence: index + 1,
          label: i.label,
          amount: i.amount,
          due_on: i.dueOn,
        })),
      )
      .execute();

    return schedule;
  });
}

/** Schedules whose instalments do not add up. Should always be empty. */
export function unbalancedSchedules() {
  return db.selectFrom("fee_schedules_unbalanced").selectAll().execute();
}

// ------------------------------------------------------------- receipts

export function listReceipts(filters: {
  enrolmentId?: string | null;
  from?: string | null;
  to?: string | null;
  limit: number;
}) {
  let q = db
    .selectFrom("fee_receipts as r")
    .innerJoin("enrolments as e", "e.id", "r.enrolment_id")
    .innerJoin("students as s", "s.person_id", "e.student_id")
    .innerJoin("persons as p", "p.id", "s.person_id")
    .leftJoin("persons as rec", "rec.id", "r.recorded_by")
    .select([
      "r.id",
      "r.receipt_no",
      "r.amount",
      "r.method",
      "r.bank_reference",
      "r.received_on",
      "r.reverses_id",
      "r.reversal_reason",
      "r.notes",
      "s.matricule",
      "p.surname",
      "p.given_names",
      sql<string | null>`rec.given_names || ' ' || rec.surname`.as("recorded_by"),
    ])
    .orderBy("r.received_on", "desc")
    .orderBy("r.created_at", "desc")
    .limit(filters.limit);

  if (filters.enrolmentId) q = q.where("r.enrolment_id", "=", filters.enrolmentId);
  if (filters.from) q = q.where("r.received_on", ">=", new Date(filters.from));
  if (filters.to) q = q.where("r.received_on", "<=", new Date(filters.to));
  return q.execute();
}

export function createReceipt(input: {
  enrolmentId: string;
  receiptNo: string;
  amount: number;
  method: string;
  bankReference: string | null;
  receivedOn: string;
  recordedBy: string;
  notes: string | null;
}) {
  return db
    .insertInto("fee_receipts")
    .values({
      enrolment_id: input.enrolmentId,
      receipt_no: input.receiptNo,
      amount: input.amount,
      method: input.method,
      bank_reference: input.bankReference,
      received_on: input.receivedOn,
      recorded_by: input.recordedBy,
      notes: input.notes,
    })
    .returning(["id", "receipt_no", "amount"])
    .executeTakeFirstOrThrow();
}

/**
 * Reverse a receipt by adding its negative.
 *
 * The original stays exactly as it was. `reverses_id` is UNIQUE in the
 * schema, so the same receipt cannot be reversed twice even if two clerks
 * press the button at the same moment — the database refuses the second,
 * rather than the balance quietly going wrong.
 */
export function reverseReceipt(input: {
  originalId: string;
  enrolmentId: string;
  amount: number;
  method: string;
  receivedOn: string;
  reason: string;
  recordedBy: string;
}) {
  return db
    .insertInto("fee_receipts")
    .values({
      enrolment_id: input.enrolmentId,
      receipt_no: null,
      amount: -Math.abs(input.amount),
      method: input.method,
      received_on: input.receivedOn,
      reverses_id: input.originalId,
      reversal_reason: input.reason,
      recorded_by: input.recordedBy,
    })
    .returning(["id", "amount"])
    .executeTakeFirstOrThrow();
}

export function findReceipt(id: string) {
  return db
    .selectFrom("fee_receipts")
    .select([
      "id",
      "enrolment_id",
      "receipt_no",
      "amount",
      "method",
      "received_on",
      "reverses_id",
    ])
    .where("id", "=", id)
    .executeTakeFirst();
}

// -------------------------------------------------------------- reports

/** Who owes what, worst first, with a phone number to call. */
export function arrears(limit = 200) {
  return db
    .selectFrom("fee_arrears")
    .selectAll()
    .orderBy("balance", "desc")
    .limit(limit)
    .execute();
}

/** What came in, by day and method. Reconciles against the bank statement. */
export function collectionsByDay(from?: string | null, to?: string | null) {
  let q = db
    .selectFrom("fee_collections_by_day")
    .selectAll()
    .orderBy("received_on", "desc");

  if (from) q = q.where("received_on", ">=", new Date(from));
  if (to) q = q.where("received_on", "<=", new Date(to));
  return q.execute();
}

export function feeStatusFor(enrolmentId: string) {
  return db
    .selectFrom("fee_status")
    .selectAll()
    .where("enrolment_id", "=", enrolmentId)
    .executeTakeFirst();
}
