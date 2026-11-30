import { Router } from "express";

import { asyncHandler } from "../lib/http.js";
import { requireAdmin } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";
import * as enrolment from "../controllers/enrolment.js";

/**
 * Enrolment. Admin only.
 *
 * The registry's central act: one call creates the enrolment, issues a
 * matricule if the student has none, and copies the fee schedule into a
 * snapshot of what they owe — all in one transaction.
 */
export const enrolmentRoutes: Router = Router();

enrolmentRoutes.use(requireAdmin);

enrolmentRoutes.post(
  "/",
  validateBody(enrolment.enrolBody),
  asyncHandler(enrolment.enrol),
);

enrolmentRoutes.get("/classes/:id/roll", asyncHandler(enrolment.classRoll));

enrolmentRoutes.post(
  "/:id/transfer",
  validateBody(enrolment.transferBody),
  asyncHandler(enrolment.transfer),
);

enrolmentRoutes.post(
  "/:id/end",
  validateBody(enrolment.endBody),
  asyncHandler(enrolment.endEnrolment),
);
