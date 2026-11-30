import type { Request, Response } from "express";
import { z } from "zod";

import { PG, pgErrorCode } from "../lib/db.js";
import { conflict, notFound } from "../lib/errors.js";
import { created, ok } from "../lib/http.js";
import { queryOf } from "../middleware/validate.js";
import * as audit from "../models/auditLog.js";
import * as registry from "../models/registry.js";

/**
 * Setting up the year: terms, subjects, the curriculum, classes, and who
 * teaches what. Admin only.
 *
 * Dull, and nothing else works until it is done. A student cannot be
 * enrolled into a class that does not exist, and cannot be marked for a
 * subject nobody opened.
 */

/** Turns a database complaint into something a registrar can act on. */
function explain(error: unknown, what: string): never {
  const code = pgErrorCode(error);
  if (code === PG.UNIQUE_VIOLATION) throw conflict(`That ${what} already exists.`);
  if (code === PG.CHECK_VIOLATION) {
    throw conflict(
      `That ${what} breaks one of WIPEG's rules — most often the Level 1 rule: Level 1 is department-wide and must not name a specialisation, and Levels 2 and above must name one.`,
    );
  }
  if (code === PG.FOREIGN_KEY_VIOLATION) {
    throw conflict(`Something that ${what} refers to does not exist.`);
  }
  throw error;
}

// ---------------------------------------------------------------- years

export async function listYears(_req: Request, res: Response): Promise<void> {
  ok(res, await registry.listYears());
}

export const yearBody = z.object({
  label: z.string().trim().min(4).max(20),
  startsOn: z.string().date(),
  endsOn: z.string().date(),
  isCurrent: z.boolean().default(false),
});

export async function createYear(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof yearBody>;
  try {
    const row = await registry.createYear(body);
    await audit.record(req.actor, {
      action: "academic_year_created",
      entity: "academic_years",
      entityId: row.id,
      summary: `Created academic year ${body.label}${body.isCurrent ? " and made it current" : ""}.`,
    });
    created(res, row);
  } catch (error) {
    explain(error, "academic year");
  }
}

export async function makeCurrent(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id ?? "");
  await registry.makeYearCurrent(id);
  await audit.record(req.actor, {
    action: "academic_year_made_current",
    entity: "academic_years",
    entityId: id,
    summary: "Made this the current academic year.",
  });
  ok(res, { id, is_current: true });
}

export const termsQuery = z.object({ yearId: z.string().uuid().optional() });

export async function listTerms(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof termsQuery>>(req);
  ok(res, await registry.listTerms(q.yearId ?? null));
}

export const termBody = z.object({
  academicYearId: z.string().uuid(),
  termNo: z.number().int().min(1).max(3),
  name: z.string().trim().min(2).max(60),
  startsOn: z.string().date(),
  endsOn: z.string().date(),
});

export async function createTerm(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof termBody>;
  try {
    const row = await registry.createTerm(body);
    await audit.record(req.actor, {
      action: "term_created",
      entity: "terms",
      entityId: row.id,
      summary: `Created term ${body.termNo}: ${body.name}.`,
    });
    created(res, row);
  } catch (error) {
    explain(error, "term");
  }
}

// -------------------------------------------------------------- subjects

export const coursesQuery = z.object({
  search: z.string().trim().min(1).max(80).optional(),
});

export async function listCourses(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof coursesQuery>>(req);
  const rows = await registry.listCourses(q.search ?? null);
  ok(res, {
    courses: rows,
    note:
      rows.length === 0
        ? "No subjects yet. Nothing can be taught, marked or examined until the registry supplies the course list."
        : null,
  });
}

export const courseBody = z.object({
  code: z.string().trim().min(2).max(20),
  title: z.string().trim().min(2).max(200),
  creditHours: z.number().int().min(1).max(30).nullish(),
  description: z.string().trim().max(1000).nullish(),
});

export async function createCourse(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof courseBody>;
  try {
    const row = await registry.createCourse({
      code: body.code,
      title: body.title,
      creditHours: body.creditHours ?? null,
      description: body.description ?? null,
    });
    await audit.record(req.actor, {
      action: "course_created",
      entity: "courses",
      entityId: row.id,
      summary: `Added subject ${row.code} ${row.title}.`,
    });
    created(res, row);
  } catch (error) {
    explain(error, "subject code");
  }
}

export const courseBatchBody = z.object({
  courses: z
    .array(
      z.object({
        code: z.string().trim().min(2).max(20),
        title: z.string().trim().min(2).max(200),
        creditHours: z.number().int().min(1).max(30).nullish(),
      }),
    )
    .min(1)
    .max(500),
});

/** The registry's course list arrives as a list. Existing codes are skipped. */
export async function createCourses(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof courseBatchBody>;
  const result = await registry.createCourses(
    body.courses.map((c) => ({
      code: c.code,
      title: c.title,
      creditHours: c.creditHours ?? null,
    })),
  );

  await audit.record(req.actor, {
    action: "courses_imported",
    entity: "courses",
    summary: `Imported ${result.added} subject(s); ${result.skipped} already existed.`,
  });

  ok(res, {
    ...result,
    note:
      result.skipped > 0
        ? `${result.skipped} already existed and were left alone.`
        : null,
  });
}

export const coursePatchBody = z
  .object({
    code: z.string().trim().min(2).max(20).optional(),
    title: z.string().trim().min(2).max(200).optional(),
    creditHours: z.number().int().min(1).max(30).nullish(),
    description: z.string().trim().max(1000).nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Nothing to change." });

export async function updateCourse(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id ?? "");
  const body = req.body as z.infer<typeof coursePatchBody>;

  const patch: Record<string, unknown> = {};
  if (body.code !== undefined) patch.code = body.code.toUpperCase();
  if (body.title !== undefined) patch.title = body.title;
  if (body.creditHours !== undefined) patch.credit_hours = body.creditHours ?? null;
  if (body.description !== undefined) patch.description = body.description ?? null;
  if (body.isActive !== undefined) patch.is_active = body.isActive;

  const row = await registry.updateCourse(id, patch);
  if (!row) throw notFound("That subject");

  await audit.record(req.actor, {
    action: "course_updated",
    entity: "courses",
    entityId: id,
    summary: `Updated subject ${row.code}: ${Object.keys(body).join(", ")}`,
  });
  ok(res, row);
}

// ------------------------------------------------------------ curriculum

export const curriculumQuery = z.object({
  departmentId: z.string().uuid().optional(),
  specialisationId: z.string().uuid().optional(),
  level: z.coerce.number().int().min(1).max(5).optional(),
});

export async function curriculum(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof curriculumQuery>>(req);
  ok(
    res,
    await registry.curriculum({
      departmentId: q.departmentId ?? null,
      specialisationId: q.specialisationId ?? null,
      level: q.level ?? null,
    }),
  );
}

export const curriculumBody = z.object({
  departmentId: z.string().uuid(),
  specialisationId: z.string().uuid().nullish(),
  level: z.number().int().min(1).max(5),
  termNo: z.number().int().min(1).max(3).nullish(),
  courseId: z.string().uuid(),
  isCore: z.boolean().default(true),
});

export async function addCurriculum(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof curriculumBody>;
  try {
    const row = await registry.addCurriculumEntry({
      departmentId: body.departmentId,
      specialisationId: body.specialisationId ?? null,
      level: body.level,
      termNo: body.termNo ?? null,
      courseId: body.courseId,
      isCore: body.isCore,
    });
    await audit.record(req.actor, {
      action: "curriculum_entry_added",
      entity: "curriculum_entries",
      entityId: row.id,
      summary: `Added a subject to the Level ${body.level} curriculum.`,
    });
    created(res, row);
  } catch (error) {
    explain(error, "curriculum entry");
  }
}

export async function removeCurriculum(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id ?? "");
  await registry.removeCurriculumEntry(id);
  await audit.record(req.actor, {
    action: "curriculum_entry_removed",
    entity: "curriculum_entries",
    entityId: id,
    summary: "Removed a subject from a curriculum.",
  });
  ok(res, { id, removed: true });
}

// --------------------------------------------------------------- classes

export const classesQuery = z.object({ yearId: z.string().uuid().optional() });

export async function listClasses(req: Request, res: Response): Promise<void> {
  const q = queryOf<z.infer<typeof classesQuery>>(req);
  ok(res, await registry.listClasses(q.yearId ?? null));
}

export const classBody = z.object({
  campusId: z.string().uuid(),
  departmentId: z.string().uuid(),
  specialisationId: z.string().uuid().nullish(),
  level: z.number().int().min(1).max(5),
  academicYearId: z.string().uuid(),
});

export async function createClass(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof classBody>;
  try {
    const row = await registry.createClass({
      campusId: body.campusId,
      departmentId: body.departmentId,
      specialisationId: body.specialisationId ?? null,
      level: body.level,
      academicYearId: body.academicYearId,
    });
    await audit.record(req.actor, {
      action: "class_created",
      entity: "classes",
      entityId: row.id,
      summary: `Created a Level ${body.level} class.`,
    });
    created(res, row);
  } catch (error) {
    explain(error, "class");
  }
}

export async function listOfferings(req: Request, res: Response): Promise<void> {
  const classId = String(req.params.id ?? "");
  const cls = await registry.findClass(classId);
  if (!cls) throw notFound("That class");
  ok(res, { class: cls, subjects: await registry.listOfferings(classId) });
}

export const offeringBody = z.object({
  courseId: z.string().uuid(),
  termId: z.string().uuid(),
});

export async function createOffering(req: Request, res: Response): Promise<void> {
  const classId = String(req.params.id ?? "");
  const body = req.body as z.infer<typeof offeringBody>;
  try {
    const row = await registry.createOffering({
      classId,
      courseId: body.courseId,
      termId: body.termId,
    });
    await audit.record(req.actor, {
      action: "offering_created",
      entity: "course_offerings",
      entityId: row.id,
      summary: "Opened a subject for a class.",
    });
    created(res, row);
  } catch (error) {
    explain(error, "subject for this class and term");
  }
}

export const assignBody = z.object({
  staffId: z.string().uuid(),
  role: z.enum(["lead", "assistant"]).default("lead"),
});

export async function assignLecturer(req: Request, res: Response): Promise<void> {
  const offeringId = String(req.params.id ?? "");
  const body = req.body as z.infer<typeof assignBody>;
  try {
    const row = await registry.assignLecturer({
      offeringId,
      staffId: body.staffId,
      role: body.role,
    });
    await audit.record(req.actor, {
      action: "lecturer_assigned",
      entity: "teaching_assignments",
      entityId: row.id,
      summary: `Assigned a lecturer as ${body.role}.`,
    });
    created(res, row);
  } catch (error) {
    explain(error, "teaching assignment");
  }
}

export async function unassignLecturer(req: Request, res: Response): Promise<void> {
  const offeringId = String(req.params.id ?? "");
  const staffId = String(req.params.staffId ?? "");
  await registry.unassignLecturer(offeringId, staffId);
  await audit.record(req.actor, {
    action: "lecturer_unassigned",
    entity: "teaching_assignments",
    entityId: offeringId,
    summary: "Removed a lecturer from a subject.",
  });
  ok(res, { removed: true });
}
