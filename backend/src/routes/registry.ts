import { Router } from "express";

import { asyncHandler } from "../lib/http.js";
import { requireAdmin } from "../middleware/auth.js";
import { validateBody, validateQuery } from "../middleware/validate.js";
import * as registry from "../controllers/registry.js";

/**
 * Setting up the academic year. Admin only, every route.
 *
 * Terms, subjects, the curriculum, classes and who teaches what. Dull, and
 * nothing else in the system works until it is done: a student cannot be
 * enrolled into a class that does not exist, or marked for a subject
 * nobody opened.
 */
export const registryRoutes: Router = Router();

registryRoutes.use(requireAdmin);

// ------------------------------------------------------------- the year
registryRoutes.get("/years", asyncHandler(registry.listYears));
registryRoutes.post(
  "/years",
  validateBody(registry.yearBody),
  asyncHandler(registry.createYear),
);
registryRoutes.post("/years/:id/make-current", asyncHandler(registry.makeCurrent));

registryRoutes.get(
  "/terms",
  validateQuery(registry.termsQuery),
  asyncHandler(registry.listTerms),
);
registryRoutes.post(
  "/terms",
  validateBody(registry.termBody),
  asyncHandler(registry.createTerm),
);

// ---------------------------------------------------------- the subjects
registryRoutes.get(
  "/courses",
  validateQuery(registry.coursesQuery),
  asyncHandler(registry.listCourses),
);
registryRoutes.post(
  "/courses",
  validateBody(registry.courseBody),
  asyncHandler(registry.createCourse),
);
/** The registry's course list arrives as a list, so take it as one. */
registryRoutes.post(
  "/courses/import",
  validateBody(registry.courseBatchBody),
  asyncHandler(registry.createCourses),
);
registryRoutes.patch(
  "/courses/:id",
  validateBody(registry.coursePatchBody),
  asyncHandler(registry.updateCourse),
);

// -------------------------------------------------------- the curriculum
registryRoutes.get(
  "/curriculum",
  validateQuery(registry.curriculumQuery),
  asyncHandler(registry.curriculum),
);
registryRoutes.post(
  "/curriculum",
  validateBody(registry.curriculumBody),
  asyncHandler(registry.addCurriculum),
);
registryRoutes.delete("/curriculum/:id", asyncHandler(registry.removeCurriculum));

// ------------------------------------------------------------ the classes
registryRoutes.get(
  "/classes",
  validateQuery(registry.classesQuery),
  asyncHandler(registry.listClasses),
);
registryRoutes.post(
  "/classes",
  validateBody(registry.classBody),
  asyncHandler(registry.createClass),
);
registryRoutes.get("/classes/:id/subjects", asyncHandler(registry.listOfferings));
registryRoutes.post(
  "/classes/:id/subjects",
  validateBody(registry.offeringBody),
  asyncHandler(registry.createOffering),
);

registryRoutes.post(
  "/offerings/:id/lecturers",
  validateBody(registry.assignBody),
  asyncHandler(registry.assignLecturer),
);
registryRoutes.delete(
  "/offerings/:id/lecturers/:staffId",
  asyncHandler(registry.unassignLecturer),
);
