import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { asyncHandler } from "@/utils/asyncHandler";
import { ApiError } from "@/utils/ApiError";
import { requireAuth, requireRole } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import * as service from "./service";

const fields = {
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().url().startsWith("https://", "The link must start with https://").max(2000).nullable().optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
  markupPercent: z.coerce.number().min(0).max(1000),
  markupUsd: z.coerce.number().min(0).max(100_000),
  stockWhenAvailable: z.coerce.number().int().min(0).max(100_000),
  keywords: z.string().trim().max(1000).nullable().optional(),
  autoUpdate: z.boolean(),
};
const createSchema = z.object({ body: z.object(fields) });
const updateSchema = z.object({ body: z.object(fields).partial() });
const importSchema = z.object({
  body: z.object({ itemIds: z.array(z.string().uuid()).min(1).max(10), categoryId: z.string().uuid() }),
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: 1 } });

// super_admin only: feed links hold account keys, and items hold cost prices.
const router = Router();
router.use(requireAuth, requireRole("super_admin"));

router.get("/", asyncHandler(async (_req, res) => { res.json(await service.listFeeds()); }));
router.post("/", validate(createSchema), asyncHandler(async (req, res) => { res.status(201).json(await service.createFeed(req.body)); }));
router.patch("/:id", validate(updateSchema), asyncHandler(async (req, res) => { res.json(await service.updateFeed(req.params.id, req.body)); }));
router.delete("/:id", asyncHandler(async (req, res) => {
  await service.deleteFeed(req.params.id);
  res.status(204).send();
}));
router.get("/:id/items", asyncHandler(async (req, res) => {
  const page = Math.max(1, Math.min(1000, Math.trunc(Number(req.query.page)) || 1));
  res.json(await service.listItems(req.params.id, String(req.query.q ?? "").slice(0, 100), page));
}));
router.post("/:id/refresh", asyncHandler(async (req, res) => {
  res.json(await service.refreshFeed(req.params.id, { force: req.query.force === "1" }));
}));
router.post("/:id/file", upload.single("file"), asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest("Choose a CSV file");
  res.json(await service.refreshFeed(req.params.id, { file: req.file.buffer, force: req.query.force === "1" }));
}));
router.post("/:id/import", validate(importSchema), asyncHandler(async (req, res) => {
  res.json(await service.importItems(req.params.id, req.body.itemIds, req.body.categoryId));
}));

export default router;
