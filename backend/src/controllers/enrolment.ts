import type { Request, Response } from "express";
import { z } from "zod";

import { PG, pgConstraint, pgErrorCode } from "../lib/db.js";
import { conflict, notFound } from "../lib/errors.js";
import { created, ok } from "../lib/http.js";
import * as audit from "../models/auditLog.js";
import * as enrolment from "../models/enrolment.js";
import * as registry from "../models/registry.js";

/**
 * Enrolment. The registry's central act, and the one to review carefully.
 *
 * One call does three things in a single transaction: creates the
 * enrolment, issues a matricule if the student has none, and copies the fee
 * schedule into a snapshot of what they owe.
 *
 * The snapshot matters. The charges are COPIED from the schedule, not
 * pointed at it. If WIPEG raises fees in March, a student enrolled in
 * September still owes September's figure. A reference would quietly
 * rewrite their debt; a copy cannot.
 */

export const enrolBody = z.object({
  studentId: z.string().uuid(),
  classId: z.string().uuid(),
  deliveryMode: z.enum(["on_campus", "online"]).default("on_campus"),
});

export async function enrol(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof enrolBody>;

  const cls = await registry.findClass(body.classId);
  if (!cls) throw notFound("That class");

  let result;
  try {
    result = await enrolment.enrol(body);
  } catch (error) {
    if (pgErrorCode(error) === PG.UNIQUE_VIOLATION) {
      const constraint = pgConstraint(error) ?? "";
      if (constraint.includes("one_active_per_student")) {
        throw conflict(
          "This student is already in an active class. End that enrolment first, or transfer them instead.",
        );
      }
      throw conflict("This student is already enrolled in that class.");
    }
    throw error;
  }

  await audit.record(req.actor, {
    action: "student_enrolled",
    entity: "enrolments",
    entityId: result.enrolmentId,
    summary:
      `Enrolled a student into Level ${cls.level} ${cls.department} at ${cls.campus}` +
      (result.matriculeIssued ? `, issuing matricule ${result.matricule}` : "") +
      `, charged ${result.totalCharged} XAF across ${result.charges.length} instalment(s).`,
    after: {
      matricule: result.matricule,
      totalCharged: result.totalCharged,
      instalments: result.charges.length,
    },
  });

  created(res, {
    ...result,
    currency: "XAF",
    // Said plainly rather than silently enrolling somebody who owes nothing.
    // A missing fee schedule is a setup gap, not a free place.
    note: result.feeScheduleFound
      ? null
      : "WARNING: no fee schedule exists for this class, so no charges were raised. Create the schedule, then add the charges.",
  });
}

export async function classRoll(req: Request, res: Response): Promise<void> {
  const classId = String(req.params.id ?? "");
  const cls = await registry.findClass(classId);
  if (!cls) throw notFound("That class");
  ok(res, { class: cls, students: await enrolment.classRoll(classId) });
}

export const transferBody = z.object({
  newClassId: z.string().uuid(),
  reason: z.string().trim().min(3).max(300),
});

/**
 * Move a student to another class.
 *
 * Their charges do not move with them and are not recalculated: the student
 * agreed to a figure, and a transfer between campuses is not a reason to
 * change it behind their back. If the fee genuinely differs, the registry
 * adjusts the charges deliberately and that adjustment is its own record.
 */
export async function transfer(req: Request, res: Response): Promise<void> {
  const enrolmentId = String(req.params.id ?? "");
  const body = req.body as z.infer<typeof transferBody>;

  const before = await enrolment.findEnrolment(enrolmentId);
  if (!before) throw notFound("That enrolment");

  const target = await registry.findClass(body.newClassId);
  if (!target) throw notFound("That class");

  await enrolment.transfer(enrolmentId, body.newClassId);

  await audit.record(req.actor, {
    action: "enrolment_transferred",
    entity: "enrolments",
    entityId: enrolmentId,
    summary: `Transferred ${before.given_names} ${before.surname} (${before.matricule ?? "no matricule"}) to Level ${target.level} ${target.department} at ${target.campus}: ${body.reason}`,
  });

  ok(res, {
    enrolment_id: enrolmentId,
    note: "Their charges were not changed. Adjust them deliberately if the fee differs.",
  });
}

export const endBody = z.object({
  status: z.enum(["completed", "repeating", "withdrawn", "transferred"]),
  reason: z.string().trim().min(3).max(300),
});

export async function endEnrolment(req: Request, res: Response): Promise<void> {
  const enrolmentId = String(req.params.id ?? "");
  const body = req.body as z.infer<typeof endBody>;

  const before = await enrolment.findEnrolment(enrolmentId);
  if (!before) throw notFound("That enrolment");
  if (before.status !== "active") {
    throw conflict(`That enrolment is already ${before.status}.`);
  }

  await enrolment.endEnrolment(enrolmentId, body.status);

  await audit.record(req.actor, {
    action: "enrolment_ended",
    entity: "enrolments",
    entityId: enrolmentId,
    summary: `Ended enrolment for ${before.given_names} ${before.surname} as ${body.status}: ${body.reason}`,
  });

  ok(res, {
    enrolment_id: enrolmentId,
    status: body.status,
    note: "Their results, charges and receipts are untouched.",
  });
}
