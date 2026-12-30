import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "@/utils/asyncHandler";
import { ApiError } from "@/utils/ApiError";
import { requireAuth, requireRole } from "@/middleware/auth";
import * as service from "./service";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), "Not a date");
const querySchema = z
  .object({ from: day, to: day, period: z.enum(["daily", "weekly", "monthly", "yearly"]) })
  .refine((q) => q.from <= q.to, "The start date can't be after the end date")
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 11 * 366 * 24 * 60 * 60 * 1000, "Choose a range of up to 11 years");

function parseQuery(query: unknown) {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) throw ApiError.badRequest(parsed.error.issues[0].message);
  return parsed.data;
}

const router = Router();

// A villa manager only sees their own villa.
router.get(
  "/bookings",
  requireAuth,
  requireRole("super_admin", "villa_manager"),
  asyncHandler(async (req, res) => {
    const { from, to, period } = parseQuery(req.query);
    const scope = req.admin!.role === "villa_manager" ? req.admin!.propertyScopeId : undefined;
    if (scope === null) throw ApiError.forbidden("No villa is assigned to this account");
    res.json(await service.bookingsReport(from, to, period, scope));
  })
);

router.get(
  "/marketplace",
  requireAuth,
  requireRole("super_admin", "marketplace_manager"),
  asyncHandler(async (req, res) => {
    const { from, to, period } = parseQuery(req.query);
    res.json(await service.marketplaceReport(from, to, period));
  })
);

export default router;
