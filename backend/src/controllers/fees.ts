import type { Request, Response } from "express";
import { z } from "zod";

import { PG, pgConstraint, pgErrorCode } from "../lib/db.js";
import { conflict, notFound } from "../lib/errors.js";
import { created, ok } from "../lib/http.js";
import { identityOf } from "../middleware/auth.js";
import { queryOf } from "../middleware/validate.js";
import * as audit from "../models/auditLog.js";
import * as fees from "../models/fees.js";

/**
 * Fees. Recorded, never taken.
 *
 * No money moves through this system. Students pay at the bursary, into the
 * bank, or by Mobile Money to WIPEG's own number, and the bursar records
 * that it happened. There is no gateway and no card data anywhere.
 *
 * The ledger is append-only. A mistake is corrected by adding a negative
 * row that points at the original, never by editing or deleting it.
 */

// ------------------------------------------------------------- schedules

export const schedulesQuery = z.object({ yearId: z.string().uuid().optional() });

export async function listSchedules(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof schedulesQuery>>(req);
  const rows = await fees.listSchedules(q.yearId ?? null);
  ok(res, {
    schedules: rows,
    currency: "XAF",
    note:
      rows.length === 0
        ? "No fee schedules yet. A student enrolled now would be charged nothing."
        : null,
  });
}

export const scheduleBody = z
  .object({
    academicYearId: z.string().uuid(),
    departmentId: z.string().uuid(),
    specialisationId: z.string().uuid().nullish(),
    level: z.number().int().min(1).max(5),
    tuitionTotal: z.number().int().positive(),
    instalments: z
      .array(
        z.object({
          label: z.string().trim().min(2).max(60),
          amount: z.number().int().positive(),
          dueOn: z.string().date(),
        }),
      )
      .min(1)
      .max(6),
  })
  .refine(
    (v) => v.instalments.reduce((s, i) => s + i.amount, 0) === v.tuitionTotal,
    {
      message:
        "The instalments must add up to the total exactly. The database checks this too.",
      path: ["instalments"],
    },
  );

export async function createSchedule(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof scheduleBody>;
  try {
    const row = await fees.createSchedule({
      academicYearId: body.academicYearId,
      departmentId: body.departmentId,
      specialisationId: body.specialisationId ?? null,
      level: body.level,
      tuitionTotal: body.tuitionTotal,
      instalments: body.instalments,
    });

    await audit.record(req.actor, {
      action: "fee_schedule_created",
      entity: "fee_schedules",
      entityId: row.id,
      summary: `Created a Level ${body.level} fee schedule of ${body.tuitionTotal} XAF in ${body.instalments.length} instalment(s).`,
    });
    created(res, { ...row, currency: "XAF" });
  } catch (error) {
    const code = pgErrorCode(error);
    if (code === PG.UNIQUE_VIOLATION) {
      throw conflict("A fee schedule already exists for that year, department and level.");
    }
    if (code === PG.CHECK_VIOLATION) {
      throw conflict(
        "That breaks the Level 1 rule: Level 1 is department-wide and must not name a specialisation; Levels 2 and above must name one.",
      );
    }
    throw error;
  }
}

/** Should always be empty. If it is not, somebody's instalments do not add up. */
export async function unbalanced(_req: Request, res: Response): Promise<void> {
  const rows = await fees.unbalancedSchedules();
  ok(res, {
    schedules: rows,
    note: rows.length === 0 ? "All fee schedules add up." : "THESE DO NOT ADD UP.",
  });
}

// -------------------------------------------------------------- receipts

export const receiptsQuery = z.object({
  enrolmentId: z.string().uuid().optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export async function listReceipts(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof receiptsQuery>>(req);
  ok(res, {
    receipts: await fees.listReceipts({
      enrolmentId: q.enrolmentId ?? null,
      from: q.from ?? null,
      to: q.to ?? null,
      limit: q.limit,
    }),
    currency: "XAF",
  });
}

export const receiptBody = z.object({
  enrolmentId: z.string().uuid(),
  /** The number on the paper receipt the student was handed. */
  receiptNo: z.string().trim().min(1).max(40),
  amount: z.number().int().positive(),
  method: z.enum([
    "cash",
    "bank_deposit",
    "mtn_momo",
    "orange_money",
    "cheque",
    "other",
  ]),
  bankReference: z.string().trim().max(80).nullish(),
  receivedOn: z.string().date(),
  notes: z.string().trim().max(500).nullish(),
});

/**
 * Record a payment that has already happened somewhere else.
 *
 * The receipt number is unique in the database, which is what makes this
 * safe to retry: a clerk pressing save twice gets a clear refusal rather
 * than crediting the student twice.
 */
export async function recordReceipt(req: Request, res: Response): Promise<void> {
  const me = identityOf(req);
  const body = req.body as z.infer<typeof receiptBody>;

  try {
    const row = await fees.createReceipt({
      enrolmentId: body.enrolmentId,
      receiptNo: body.receiptNo,
      amount: body.amount,
      method: body.method,
      bankReference: body.bankReference ?? null,
      receivedOn: body.receivedOn,
      recordedBy: me.personId,
      notes: body.notes ?? null,
    });

    const status = await fees.feeStatusFor(body.enrolmentId);

    await audit.record(req.actor, {
      action: "receipt_recorded",
      entity: "fee_receipts",
      entityId: row.id,
      summary: `Recorded receipt ${body.receiptNo} for ${body.amount} XAF by ${body.method}.`,
      after: { receiptNo: body.receiptNo, amount: body.amount, method: body.method },
    });

    created(res, {
      receipt: row,
      balanceNow: status?.balance ?? null,
      currency: "XAF",
    });
  } catch (error) {
    if (pgErrorCode(error) === PG.UNIQUE_VIOLATION) {
      throw conflict(
        `Receipt ${body.receiptNo} has already been recorded. Check before entering it again.`,
      );
    }
    throw error;
  }
}

export const reverseBody = z.object({
  reason: z.string().trim().min(5).max(300),
});

/**
 * Reverse a receipt by adding its negative.
 *
 * The original row is never touched. "We took 50,000 and reversed it" is
 * the truth; "we never took it" is not, and a bursary that can erase its
 * own history cannot be audited.
 */
export async function reverseReceipt(req: Request, res: Response): Promise<void> {
  const me = identityOf(req);
  const id = String(req.params.id ?? "");
  const { reason } = req.body as z.infer<typeof reverseBody>;

  const original = await fees.findReceipt(id);
  if (!original) throw notFound("That receipt");
  if (original.reverses_id) {
    throw conflict("That row is itself a reversal. It cannot be reversed again.");
  }

  try {
    const row = await fees.reverseReceipt({
      originalId: id,
      enrolmentId: original.enrolment_id,
      amount: Number(original.amount),
      method: original.method,
      receivedOn: new Date().toISOString().slice(0, 10),
      reason,
      recordedBy: me.personId,
    });

    const status = await fees.feeStatusFor(original.enrolment_id);

    await audit.record(req.actor, {
      action: "receipt_reversed",
      entity: "fee_receipts",
      entityId: row.id,
      summary: `REVERSED receipt ${original.receipt_no ?? id} of ${original.amount} XAF: ${reason}`,
      before: { receiptNo: original.receipt_no, amount: original.amount },
    });

    ok(res, {
      reversal: row,
      balanceNow: status?.balance ?? null,
      currency: "XAF",
      note: "The original receipt is kept. Both rows show in the ledger.",
    });
  } catch (error) {
    if (pgErrorCode(error) === PG.UNIQUE_VIOLATION) {
      const constraint = pgConstraint(error) ?? "";
      if (constraint.includes("reverses_id")) {
        throw conflict("That receipt has already been reversed.");
      }
    }
    throw error;
  }
}

// --------------------------------------------------------------- reports

export async function arrears(_req: Request, res: Response): Promise<void> {
  ok(res, {
    students: await fees.arrears(),
    currency: "XAF",
    note: "Worst first. Phone numbers are included so the bursary can call.",
  });
}

export const collectionsQuery = z.object({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

export async function collections(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof collectionsQuery>>(req);
  ok(res, {
    days: await fees.collectionsByDay(q.from ?? null, q.to ?? null),
    currency: "XAF",
    note: "Reversals carry a negative amount, so each total is already net.",
  });
}
