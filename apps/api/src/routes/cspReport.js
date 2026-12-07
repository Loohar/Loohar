import express from "express";
import rateLimit from "express-rate-limit";
import { summarizeCspReports } from "../services/cspReport.js";

const router = express.Router();
// Reports use their own content types and a tiny body limit; the answer never depends on the content.
const parser = express.json({ type: ["application/csp-report", "application/reports+json", "application/json"], limit: "16kb" });
const limiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: false, legacyHeaders: false, handler: (_req, res) => res.status(204).end() });

router.post("/csp-report", limiter, parser, (req, res) => {
  for (const violation of summarizeCspReports(req.body)) console.warn(JSON.stringify({ event: "csp.violation", ...violation }));
  res.status(204).end();
});
// A malformed report is not an error worth answering with detail.
router.use((_err, _req, res, _next) => res.status(204).end());

export default router;
