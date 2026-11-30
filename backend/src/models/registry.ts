import { db, sql } from "../lib/db.js";

/**
 * The things the registry sets up once a year, before anybody can be
 * enrolled: the academic year, its terms, the subjects, the curriculum, the
 * classes, and who teaches what.
 *
 * Layer 1 and 2 of the schema plus the delivery tables. Dull, and everything
 * else is blocked until it exists.
 */

// ------------------------------------------------------------- the year

export function listYears() {
  return db
    .selectFrom("academic_years")
    .select(["id", "label", "starts_on", "ends_on", "is_current"])
    .orderBy("starts_on", "desc")
    .execute();
}

export async function createYear(input: {
  label: string;
  startsOn: string;
  endsOn: string;
  isCurrent: boolean;
}) {
  return db.transaction().execute(async (trx) => {
    // Only one year can be current. Clearing the others first is what makes
    // "is_current" trustworthy rather than something somebody has to tidy.
    if (input.isCurrent) {
      await trx
        .updateTable("academic_years")
        .set({ is_current: false })
        .where("is_current", "=", true)
        .execute();
    }

    return trx
      .insertInto("academic_years")
      .values({
        label: input.label,
        starts_on: input.startsOn,
        ends_on: input.endsOn,
        is_current: input.isCurrent,
      })
      .returning(["id", "label", "is_current"])
      .executeTakeFirstOrThrow();
  });
}

export async function makeYearCurrent(yearId: string) {
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("academic_years")
      .set({ is_current: false })
      .where("is_current", "=", true)
      .execute();
    await trx
      .updateTable("academic_years")
      .set({ is_current: true })
      .where("id", "=", yearId)
      .execute();
  });
}

export function listTerms(yearId?: string | null) {
  let q = db
    .selectFrom("terms as t")
    .innerJoin("academic_years as ay", "ay.id", "t.academic_year_id")
    .select([
      "t.id",
      "t.term_no",
      "t.name",
      "t.starts_on",
      "t.ends_on",
      "ay.label as academic_year",
      "ay.id as academic_year_id",
    ])
    .orderBy("ay.starts_on", "desc")
    .orderBy("t.term_no");

  if (yearId) q = q.where("t.academic_year_id", "=", yearId);
  return q.execute();
}

export function createTerm(input: {
  academicYearId: string;
  termNo: number;
  name: string;
  startsOn: string;
  endsOn: string;
}) {
  return db
    .insertInto("terms")
    .values({
      academic_year_id: input.academicYearId,
      term_no: input.termNo,
      name: input.name,
      starts_on: input.startsOn,
      ends_on: input.endsOn,
    })
    .returning(["id", "name", "term_no"])
    .executeTakeFirstOrThrow();
}

// ---------------------------------------------------------- the subjects

export function listCourses(search?: string | null) {
  let q = db
    .selectFrom("courses")
    .select(["id", "code", "title", "credit_hours", "description", "is_active"])
    .orderBy("code");

  if (search) {
    const term = `%${search.trim()}%`;
    q = q.where((eb) =>
      eb.or([eb(sql`code`, "ilike", term), eb(sql`title`, "ilike", term)]),
    );
  }
  return q.execute();
}

export function createCourse(input: {
  code: string;
  title: string;
  creditHours: number | null;
  description: string | null;
}) {
  return db
    .insertInto("courses")
    .values({
      code: input.code.toUpperCase(),
      title: input.title,
      credit_hours: input.creditHours,
      description: input.description,
    })
    .returning(["id", "code", "title"])
    .executeTakeFirstOrThrow();
}

/**
 * Add several subjects at once.
 *
 * The registry's course list arrives as a list, not one at a time. An
 * existing code is skipped rather than failing the batch, so a corrected
 * spreadsheet can be re-uploaded without first working out which rows are
 * already in.
 */
export async function createCourses(
  rows: { code: string; title: string; creditHours: number | null }[],
) {
  const inserted = await db
    .insertInto("courses")
    .values(
      rows.map((r) => ({
        code: r.code.toUpperCase(),
        title: r.title,
        credit_hours: r.creditHours,
      })),
    )
    .onConflict((oc) => oc.column("code").doNothing())
    .returning(["id", "code"])
    .execute();

  return { added: inserted.length, skipped: rows.length - inserted.length };
}

export function updateCourse(
  id: string,
  patch: Partial<{
    code: string;
    title: string;
    credit_hours: number | null;
    description: string | null;
    is_active: boolean;
  }>,
) {
  return db
    .updateTable("courses")
    .set(patch)
    .where("id", "=", id)
    .returning(["id", "code", "title"])
    .executeTakeFirst();
}

// -------------------------------------------------------- the curriculum

/** Which subjects a department/specialisation studies at a given level. */
export function curriculum(filters: {
  departmentId?: string | null;
  specialisationId?: string | null;
  level?: number | null;
}) {
  let q = db
    .selectFrom("curriculum_entries as ce")
    .innerJoin("courses as c", "c.id", "ce.course_id")
    .innerJoin("departments as d", "d.id", "ce.department_id")
    .leftJoin("specialisations as sp", "sp.id", "ce.specialisation_id")
    .select([
      "ce.id",
      "ce.level",
      "ce.term_no",
      "ce.is_core",
      "c.id as course_id",
      "c.code as course_code",
      "c.title as course_title",
      "c.credit_hours",
      "d.name as department",
      "sp.name as specialisation",
    ])
    .orderBy("ce.level")
    .orderBy("ce.term_no")
    .orderBy("c.code");

  if (filters.departmentId) q = q.where("ce.department_id", "=", filters.departmentId);
  if (filters.specialisationId) q = q.where("ce.specialisation_id", "=", filters.specialisationId);
  if (filters.level) q = q.where("ce.level", "=", filters.level);
  return q.execute();
}

export function addCurriculumEntry(input: {
  departmentId: string;
  specialisationId: string | null;
  level: number;
  termNo: number | null;
  courseId: string;
  isCore: boolean;
}) {
  return db
    .insertInto("curriculum_entries")
    .values({
      department_id: input.departmentId,
      specialisation_id: input.specialisationId,
      level: input.level,
      term_no: input.termNo,
      course_id: input.courseId,
      is_core: input.isCore,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

export async function removeCurriculumEntry(id: string): Promise<void> {
  await db.deleteFrom("curriculum_entries").where("id", "=", id).execute();
}

// ------------------------------------------------------------ the classes

export function listClasses(yearId?: string | null) {
  let q = db
    .selectFrom("classes as cl")
    .innerJoin("departments as d", "d.id", "cl.department_id")
    .innerJoin("campuses as cmp", "cmp.id", "cl.campus_id")
    .innerJoin("academic_years as ay", "ay.id", "cl.academic_year_id")
    .leftJoin("specialisations as sp", "sp.id", "cl.specialisation_id")
    .select([
      "cl.id",
      "cl.level",
      "cl.is_active",
      "cl.google_group_email",
      "d.name as department",
      "cmp.name as campus",
      "ay.label as academic_year",
      sql<string>`coalesce(sp.name, 'Level 1 (shared)')`.as("specialisation"),
      sql<number>`(
        SELECT count(*)::int FROM enrolments e
         WHERE e.class_id = cl.id AND e.status = 'active'
      )`.as("students"),
      sql<number>`(
        SELECT count(*)::int FROM course_offerings co WHERE co.class_id = cl.id
      )`.as("subjects"),
    ])
    .orderBy("cmp.name")
    .orderBy("d.name")
    .orderBy("cl.level");

  if (yearId) q = q.where("cl.academic_year_id", "=", yearId);
  return q.execute();
}

export function createClass(input: {
  campusId: string;
  departmentId: string;
  specialisationId: string | null;
  level: number;
  academicYearId: string;
}) {
  return db
    .insertInto("classes")
    .values({
      campus_id: input.campusId,
      department_id: input.departmentId,
      specialisation_id: input.specialisationId,
      level: input.level,
      academic_year_id: input.academicYearId,
    })
    .returning(["id", "level"])
    .executeTakeFirstOrThrow();
}

export function findClass(id: string) {
  return db
    .selectFrom("classes as cl")
    .innerJoin("departments as d", "d.id", "cl.department_id")
    .innerJoin("campuses as cmp", "cmp.id", "cl.campus_id")
    .select([
      "cl.id",
      "cl.level",
      "cl.academic_year_id",
      "cl.department_id",
      "cl.specialisation_id",
      "cl.is_active",
      "d.name as department",
      "cmp.name as campus",
    ])
    .where("cl.id", "=", id)
    .executeTakeFirst();
}

/**
 * Open a subject for a class in a term.
 *
 * `academic_year_id` is copied from the class rather than taken from the
 * caller: the composite foreign keys in the schema require the class, the
 * term and the offering to agree on the year, and deriving it means they
 * cannot be made to disagree.
 */
export async function createOffering(input: {
  classId: string;
  courseId: string;
  termId: string;
}) {
  const cls = await db
    .selectFrom("classes")
    .select("academic_year_id")
    .where("id", "=", input.classId)
    .executeTakeFirstOrThrow();

  return db
    .insertInto("course_offerings")
    .values({
      class_id: input.classId,
      course_id: input.courseId,
      term_id: input.termId,
      academic_year_id: cls.academic_year_id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

export function listOfferings(classId: string) {
  return db
    .selectFrom("course_offerings as co")
    .innerJoin("courses as c", "c.id", "co.course_id")
    .innerJoin("terms as t", "t.id", "co.term_id")
    .select([
      "co.id",
      "co.is_active",
      "co.google_course_id",
      "c.code as course_code",
      "c.title as course_title",
      "c.credit_hours",
      "t.name as term",
      "t.term_no",
      sql<string | null>`(
        SELECT string_agg(p.given_names || ' ' || p.surname, ', ' ORDER BY ta.role)
          FROM teaching_assignments ta
          JOIN persons p ON p.id = ta.staff_id
         WHERE ta.course_offering_id = co.id
      )`.as("lecturers"),
    ])
    .where("co.class_id", "=", classId)
    .orderBy("t.term_no")
    .orderBy("c.code")
    .execute();
}

export function assignLecturer(input: {
  offeringId: string;
  staffId: string;
  role: string;
}) {
  return db
    .insertInto("teaching_assignments")
    .values({
      course_offering_id: input.offeringId,
      staff_id: input.staffId,
      role: input.role,
    })
    .onConflict((oc) =>
      oc.columns(["course_offering_id", "staff_id"]).doUpdateSet({ role: input.role }),
    )
    .returning("id")
    .executeTakeFirstOrThrow();
}

export async function unassignLecturer(
  offeringId: string,
  staffId: string,
): Promise<void> {
  await db
    .deleteFrom("teaching_assignments")
    .where("course_offering_id", "=", offeringId)
    .where("staff_id", "=", staffId)
    .execute();
}
