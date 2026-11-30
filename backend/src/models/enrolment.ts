import { db, sql } from "../lib/db.js";

/**
 * Enrolment: putting a student into a class, and charging them for it.
 *
 * The spine of the whole system. One transaction does three things that
 * must all happen or none of them:
 *
 *   1. the enrolment row
 *   2. a matricule, if they do not have one yet
 *   3. a SNAPSHOT of what they owe, copied from the fee schedule
 *
 * The snapshot is the part worth understanding. The charges are COPIED, not
 * referenced. If WIPEG raises next year's fees in March, a student enrolled
 * in September still owes what they agreed to in September. A reference
 * would quietly rewrite their debt; a copy cannot.
 */

export type EnrolInput = {
  studentId: string;
  classId: string;
  deliveryMode: "on_campus" | "online";
};

export type EnrolResult = {
  enrolmentId: string;
  matricule: string | null;
  matriculeIssued: boolean;
  charges: { label: string; amount_due: number; due_on: Date | string }[];
  totalCharged: number;
  feeScheduleFound: boolean;
};

/**
 * The fee schedule that applies to a class.
 *
 * Matched on year, department, level and specialisation. At Level 1 the
 * specialisation is null on both sides, which is the department-wide rule
 * showing up again.
 */
/**
 * Kysely does not export the transaction handle's type in a usable form, so
 * these two helpers take it loosely. They are only ever called from inside
 * `db.transaction()` a few lines below, where it is the real thing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Trx = any;

async function scheduleForClass(trx: Trx, classId: string) {
  const cls = await trx
    .selectFrom("classes")
    .select(["academic_year_id", "department_id", "specialisation_id", "level"])
    .where("id", "=", classId)
    .executeTakeFirstOrThrow();

  let q = trx
    .selectFrom("fee_schedules")
    .select(["id", "tuition_total"])
    .where("academic_year_id", "=", cls.academic_year_id)
    .where("department_id", "=", cls.department_id)
    .where("level", "=", cls.level)
    .where("is_active", "=", true);

  q = cls.specialisation_id
    ? q.where("specialisation_id", "=", cls.specialisation_id)
    : q.where("specialisation_id", "is", null);

  return { cls, schedule: await q.executeTakeFirst() };
}

/**
 * Build a matricule: WIP + two-digit year + department code + a running
 * number inside that department and year.
 *
 * PROVISIONAL. WIPEG has not supplied its real format, and when it does
 * this is the one function to change. Existing matricules are never
 * rewritten — a student's number is on their certificates.
 */
async function nextMatricule(trx: Trx, classId: string): Promise<string> {
  const row = await trx
    .selectFrom("classes as cl")
    .innerJoin("departments as d", "d.id", "cl.department_id")
    .innerJoin("academic_years as ay", "ay.id", "cl.academic_year_id")
    .select(["d.code as dept_code", "ay.label as year_label"])
    .where("cl.id", "=", classId)
    .executeTakeFirstOrThrow();

  // "2026/27" -> "26"
  const yy = String(row.year_label).replace(/\D/g, "").slice(0, 4).slice(2, 4);
  const prefix = `WIP${yy}${row.dept_code}`;

  const last = await trx
    .selectFrom("students")
    .select("matricule")
    .where("matricule", "like", `${prefix}%`)
    .orderBy("matricule", "desc")
    .limit(1)
    .executeTakeFirst();

  const n = last?.matricule
    ? Number.parseInt(String(last.matricule).slice(prefix.length), 10) + 1
    : 1;

  return `${prefix}${String(Number.isFinite(n) ? n : 1).padStart(3, "0")}`;
}

export async function enrol(input: EnrolInput): Promise<EnrolResult> {
  return db.transaction().execute(async (trx) => {
    const { schedule } = await scheduleForClass(trx, input.classId);

    const enrolment = await trx
      .insertInto("enrolments")
      .values({
        student_id: input.studentId,
        class_id: input.classId,
        delivery_mode: input.deliveryMode,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // A matricule is issued at enrolment, not at registration: it is the
    // number WIPEG puts on a certificate, and it should not exist for
    // somebody who only filled in a form.
    const student = await trx
      .selectFrom("students")
      .select("matricule")
      .where("person_id", "=", input.studentId)
      .executeTakeFirstOrThrow();

    let matricule = student.matricule;
    let matriculeIssued = false;
    if (!matricule) {
      matricule = await nextMatricule(trx, input.classId);
      await trx
        .updateTable("students")
        .set({ matricule })
        .where("person_id", "=", input.studentId)
        .execute();
      matriculeIssued = true;
    }

    // The snapshot. Copied, never referenced.
    let charges: { label: string; amount_due: number; due_on: Date | string }[] = [];
    let totalCharged = 0;

    if (schedule) {
      const instalments = await trx
        .selectFrom("fee_schedule_installments")
        .select(["sequence", "label", "amount", "due_on"])
        .where("fee_schedule_id", "=", schedule.id)
        .orderBy("sequence")
        .execute();

      if (instalments.length > 0) {
        charges = await trx
          .insertInto("student_charges")
          .values(
            instalments.map((i: any) => ({
              enrolment_id: enrolment.id,
              sequence: i.sequence,
              label: i.label,
              amount_due: i.amount,
              due_on: i.due_on,
            })),
          )
          .returning(["label", "amount_due", "due_on"])
          .execute();

        totalCharged = charges.reduce((sum, c) => sum + Number(c.amount_due), 0);
      }
    }

    return {
      enrolmentId: enrolment.id,
      matricule,
      matriculeIssued,
      charges,
      totalCharged,
      feeScheduleFound: Boolean(schedule),
    };
  });
}

/** Everyone in a class, for the registry. */
export function classRoll(classId: string) {
  return db
    .selectFrom("enrolments as e")
    .innerJoin("students as s", "s.person_id", "e.student_id")
    .innerJoin("persons as p", "p.id", "s.person_id")
    .leftJoin("fee_status as fs", "fs.enrolment_id", "e.id")
    .select([
      "e.id as enrolment_id",
      "s.person_id as student_id",
      "s.matricule",
      "p.surname",
      "p.given_names",
      "p.phone",
      "e.delivery_mode",
      "e.status",
      "e.started_on",
      "fs.total_charged",
      "fs.total_paid",
      "fs.balance",
      "fs.status as fee_status",
    ])
    .where("e.class_id", "=", classId)
    .orderBy("p.surname")
    .execute();
}

/** Move a student to a different class, keeping the charges they agreed to. */
export async function transfer(
  enrolmentId: string,
  newClassId: string,
): Promise<void> {
  await db
    .updateTable("enrolments")
    .set({ class_id: newClassId })
    .where("id", "=", enrolmentId)
    .execute();
}

export function findEnrolment(enrolmentId: string) {
  return db
    .selectFrom("enrolments as e")
    .innerJoin("students as s", "s.person_id", "e.student_id")
    .innerJoin("persons as p", "p.id", "s.person_id")
    .select([
      "e.id",
      "e.student_id",
      "e.class_id",
      "e.status",
      "s.matricule",
      "p.surname",
      "p.given_names",
    ])
    .where("e.id", "=", enrolmentId)
    .executeTakeFirst();
}

export async function endEnrolment(
  enrolmentId: string,
  status: string,
): Promise<void> {
  await db
    .updateTable("enrolments")
    .set({ status, ended_on: sql`CURRENT_DATE` })
    .where("id", "=", enrolmentId)
    .execute();
}
