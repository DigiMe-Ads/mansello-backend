import { z } from "zod";

const scope = z.enum(["italy", "sri_lanka", "marketplace"]);

export const discountCodeText = z
  .string()
  .trim()
  .min(3)
  .max(40)
  .regex(/^[A-Za-z0-9_-]+$/, "Use only letters, numbers, dashes and underscores");

const fields = {
  description: z.string().trim().max(200).nullable().optional(),
  discountType: z.enum(["percent", "fixed"]),
  value: z.coerce.number().positive().max(100_000),
  scopes: z.array(scope).min(1, "Choose where the code can be used"),
  minSpend: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
  maxUses: z.coerce.number().int().min(1).max(1_000_000).nullable().optional(),
  startsAt: z.coerce.date().nullable().optional(),
  endsAt: z.coerce.date().nullable().optional(),
  active: z.boolean().optional(),
};

export const createDiscountSchema = z.object({ body: z.object({ code: discountCodeText, ...fields }) });

// The code itself can't be renamed — past orders refer to it by name.
export const updateDiscountSchema = z.object({ body: z.object(fields).partial() });

export const checkDiscountSchema = z.object({
  body: z.object({ code: z.string().trim().min(1).max(40), scope, amount: z.coerce.number().min(0).max(1_000_000) }),
});
