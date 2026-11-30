import { Router } from "express";

import { asyncHandler } from "../lib/http.js";
import { requireAdmin } from "../middleware/auth.js";
import { validateBody, validateQuery } from "../middleware/validate.js";
import * as fees from "../controllers/fees.js";

/**
 * Fees. Admin only, every route.
 *
 * NO MONEY MOVES THROUGH HERE. Students pay at the bursary, into the bank,
 * or by Mobile Money to WIPEG's own number; these endpoints record that it
 * happened. There is no gateway, no webhook, and nowhere to put a card
 * number.
 *
 * There is no DELETE on a receipt. A mistake is reversed by adding a
 * negative row that points at the original — a bursary that can erase its
 * own history cannot be audited.
 */
export const feeRoutes: Router = Router();

feeRoutes.use(requireAdmin);

// ------------------------------------------------------------- schedules
feeRoutes.get(
  "/schedules",
  validateQuery(fees.schedulesQuery),
  asyncHandler(fees.listSchedules),
);
feeRoutes.post(
  "/schedules",
  validateBody(fees.scheduleBody),
  asyncHandler(fees.createSchedule),
);
/** Should always be empty. If it is not, somebody's instalments do not add up. */
feeRoutes.get("/schedules/unbalanced", asyncHandler(fees.unbalanced));

// -------------------------------------------------------------- receipts
feeRoutes.get(
  "/receipts",
  validateQuery(fees.receiptsQuery),
  asyncHandler(fees.listReceipts),
);
feeRoutes.post(
  "/receipts",
  validateBody(fees.receiptBody),
  asyncHandler(fees.recordReceipt),
);
feeRoutes.post(
  "/receipts/:id/reverse",
  validateBody(fees.reverseBody),
  asyncHandler(fees.reverseReceipt),
);

// --------------------------------------------------------------- reports
feeRoutes.get("/arrears", asyncHandler(fees.arrears));
feeRoutes.get(
  "/collections",
  validateQuery(fees.collectionsQuery),
  asyncHandler(fees.collections),
);
