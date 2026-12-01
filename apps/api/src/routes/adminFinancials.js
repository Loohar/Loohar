// Mounted inside the platform administrator router, which requires a signed-in SUPER_ADMIN.
import { Router } from "express";
import { z } from "zod";
import { validate } from "../middleware/validate.js";
import { recordAudit } from "../services/auditService.js";
import {
  buildPlatformSalesOverview,
  buildRestaurantFinancialReport,
  exportRestaurantTransactionsCsv,
  searchRestaurantTransactions
} from "../services/adminFinancialReportService.js";
import { REPORT_GROUPS } from "../services/reportTime.js";

const router = Router();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const dates = { from: day, to: day };
const restaurantParams = z.object({ restaurantId: z.string().min(1).max(64) });
const transactionQuery = {
  ...dates,
  locationId: z.string().max(64).optional(),
  query: z.string().max(100).optional(),
  status: z.enum(["REQUIRES_PAYMENT_METHOD", "REQUIRES_CONFIRMATION", "PROCESSING", "AUTHORIZED", "PAID", "FAILED", "CANCELED", "REFUNDED", "PARTIALLY_REFUNDED"]).optional()
};

// validate() replaces req.query with the parsed copy where Express allows it, so the parsed values
// are read from the schema result rather than assumed.
function handle(schema, run) {
  return [validate(schema), async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await run(req, schema.parse({ params: req.params, query: req.query, body: req.body })));
    } catch (error) {
      next(error);
    }
  }];
}

router.get("/overview", ...handle(z.object({ query: z.object(dates) }), (req, input) => buildPlatformSalesOverview(input.query)));

router.get("/restaurants/:restaurantId/report", ...handle(
  z.object({ params: restaurantParams, query: z.object({ ...dates, locationId: z.string().max(64).optional(), group: z.enum(REPORT_GROUPS).optional() }) }),
  (req, input) => buildRestaurantFinancialReport({ ...input.query, restaurantId: input.params.restaurantId })
));

router.get("/restaurants/:restaurantId/transactions", ...handle(
  z.object({ params: restaurantParams, query: z.object({ ...transactionQuery, page: z.coerce.number().int().min(1).max(100000).optional() }) }),
  (req, input) => searchRestaurantTransactions({ ...input.query, restaurantId: input.params.restaurantId })
));

// An export takes customer and employee names out of the system, so it is always recorded.
router.get("/restaurants/:restaurantId/transactions/export", ...handle(
  z.object({ params: restaurantParams, query: z.object(transactionQuery) }),
  async (req, input) => {
    const result = await exportRestaurantTransactionsCsv({ ...input.query, restaurantId: input.params.restaurantId });
    await recordAudit({
      actorUserId: req.user.id,
      restaurantId: result.restaurantId,
      action: "admin.financials.exported",
      entityType: "Restaurant",
      entityId: result.restaurantId,
      metadata: { from: input.query.from || null, to: input.query.to || null, rowCount: result.rowCount, filtered: Boolean(input.query.query || input.query.status) }
    });
    return { filename: result.filename, rowCount: result.rowCount, csv: result.csv };
  }
));

export default router;
