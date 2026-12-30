import { Router } from "express";
import { asyncHandler } from "@/utils/asyncHandler";
import { requireAuth, requireRole } from "@/middleware/auth";
import { discountLimiter } from "@/middleware/rateLimit";
import { validate } from "@/middleware/validate";
import { checkDiscountSchema, createDiscountSchema, updateDiscountSchema } from "./validation";
import * as service from "./service";

// Public — "Apply" at checkout. A preview only: checkout re-checks the code.
export const publicRoutes = Router();
publicRoutes.post(
  "/check",
  discountLimiter,
  validate(checkDiscountSchema),
  asyncHandler(async (req, res) => {
    res.json(await service.resolveDiscount(req.body.code, req.body.scope, req.body.amount));
  })
);

// super_admin only: a code can span the marketplace and both homes.
export const adminRoutes = Router();
adminRoutes.use(requireAuth, requireRole("super_admin"));
adminRoutes.get("/", asyncHandler(async (_req, res) => { res.json(await service.listCodes()); }));
adminRoutes.post("/", validate(createDiscountSchema), asyncHandler(async (req, res) => {
  res.status(201).json(await service.createCode(req.body));
}));
adminRoutes.patch("/:id", validate(updateDiscountSchema), asyncHandler(async (req, res) => {
  res.json(await service.updateCode(req.params.id, req.body));
}));
adminRoutes.delete("/:id", asyncHandler(async (req, res) => {
  await service.deleteCode(req.params.id);
  res.status(204).send();
}));
