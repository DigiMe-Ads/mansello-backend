import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "@/utils/asyncHandler";
import { chatLimiter } from "@/middleware/rateLimit";
import { validate } from "@/middleware/validate";
import * as service from "./service";

const chatSchema = z.object({
  body: z.object({
    site: z.enum(["italy", "sri_lanka"]),
    messages: z
      .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().trim().min(1).max(2000) }))
      .min(1)
      .max(12)
      .refine((m) => m[m.length - 1].role === "user", "The last message must be the visitor's")
      .refine((m) => m.every((x) => x.role === "assistant" || x.text.length <= 500), "Please keep messages under 500 characters"),
  }),
});

const router = Router();

// Lets the site hide the chat button when no key is configured.
router.get("/", (_req, res) => res.json({ enabled: service.chatEnabled() }));
router.post(
  "/",
  chatLimiter,
  validate(chatSchema),
  asyncHandler(async (req, res) => {
    res.json({ reply: await service.reply(req.body.site, req.body.messages) });
  })
);

export default router;
