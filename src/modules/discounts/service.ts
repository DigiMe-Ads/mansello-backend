import { DiscountCode } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { ApiError } from "@/utils/ApiError";

// Codes customers type at checkout (marketplace, Italy apartment, Sri Lanka
// villa). The discount is always worked out here at checkout time; what the
// browser shows is only a preview.

export type DiscountScope = "italy" | "sri_lanka" | "marketplace";

export interface DiscountCodeInput {
  code: string;
  description?: string | null;
  discountType: "percent" | "fixed";
  value: number;
  scopes: DiscountScope[];
  minSpend?: number | null;
  maxUses?: number | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  active?: boolean;
}

// A code can never take off more than this share, so there is always a
// payable amount left (card processors refuse near-zero charges).
export const MAX_DISCOUNT_PERCENT = 90;

const cents = (n: number) => Math.round(n * 100) / 100;

export function discountAmountFor(type: string, value: number, base: number): number {
  const raw = type === "percent" ? (base * value) / 100 : value;
  return cents(Math.min(raw, (base * MAX_DISCOUNT_PERCENT) / 100));
}

/** Paid orders and bookings that used the code (abandoned or cancelled ones don't count). */
async function countUses(code: string): Promise<number> {
  const [orders, bookings] = await Promise.all([
    prisma.order.count({ where: { discountCode: code, status: { notIn: ["pending", "cancelled"] } } }),
    prisma.booking.count({ where: { discountCode: code, status: { notIn: ["pending_payment", "cancelled"] } } }),
  ]);
  return orders + bookings;
}

/**
 * Checks a code for this purchase and works out what it takes off `base`
 * (the goods subtotal, or a stay's accommodation price). Throws a message
 * the customer can act on.
 */
export async function resolveDiscount(rawCode: string, scope: DiscountScope, base: number) {
  const code = rawCode.trim().toUpperCase();
  const row = await prisma.discountCode.findUnique({ where: { code } });
  const now = new Date();
  if (!row || !row.active || (row.startsAt && row.startsAt > now)) {
    throw ApiError.badRequest("That discount code isn't valid.");
  }
  if (row.endsAt && row.endsAt <= now) throw ApiError.badRequest("That discount code has expired.");
  if (!row.scopes.includes(scope)) throw ApiError.badRequest("That discount code can't be used for this purchase.");
  if (row.minSpend && base < Number(row.minSpend)) {
    throw ApiError.badRequest(`That discount code needs a minimum spend of ${Number(row.minSpend).toFixed(2)}.`);
  }
  if (row.maxUses != null && (await countUses(code)) >= row.maxUses) {
    throw ApiError.badRequest("That discount code has been fully used.");
  }
  return {
    code,
    discountType: row.discountType,
    value: Number(row.value),
    amount: discountAmountFor(row.discountType, Number(row.value), base),
  };
}

// --- Admin ---------------------------------------------------------------------

export async function listCodes() {
  const codes = await prisma.discountCode.findMany({ orderBy: { createdAt: "desc" } });
  const names = codes.map((c) => c.code);
  const [orders, bookings] = await Promise.all([
    prisma.order.groupBy({
      by: ["discountCode"],
      where: { discountCode: { in: names }, status: { notIn: ["pending", "cancelled"] } },
      _count: { _all: true },
    }),
    prisma.booking.groupBy({
      by: ["discountCode"],
      where: { discountCode: { in: names }, status: { notIn: ["pending_payment", "cancelled"] } },
      _count: { _all: true },
    }),
  ]);
  const uses = new Map<string, number>();
  for (const g of [...orders, ...bookings]) {
    uses.set(g.discountCode!, (uses.get(g.discountCode!) ?? 0) + g._count._all);
  }
  return codes.map((c) => ({ ...c, timesUsed: uses.get(c.code) ?? 0 }));
}

function assertSane(c: Pick<DiscountCode, "discountType" | "startsAt" | "endsAt"> & { value: number }) {
  if (c.discountType === "percent" && c.value > MAX_DISCOUNT_PERCENT) {
    throw ApiError.badRequest(`A percentage code can take off ${MAX_DISCOUNT_PERCENT}% at most`);
  }
  if (c.startsAt && c.endsAt && c.endsAt <= c.startsAt) {
    throw ApiError.badRequest("The code must end after it starts");
  }
}

async function assertCodeFree(code: string, exceptId?: string) {
  const existing = await prisma.discountCode.findUnique({ where: { code } });
  if (existing && existing.id !== exceptId) throw ApiError.conflict(`The code ${code} already exists`);
}

export async function createCode(input: DiscountCodeInput) {
  assertSane({ ...input, startsAt: input.startsAt ?? null, endsAt: input.endsAt ?? null });
  const code = input.code.toUpperCase();
  await assertCodeFree(code);
  return prisma.discountCode.create({ data: { ...input, code } });
}

export async function updateCode(id: string, input: Partial<Omit<DiscountCodeInput, "code">>) {
  const current = await prisma.discountCode.findUnique({ where: { id } });
  if (!current) throw ApiError.notFound("Discount code not found");
  assertSane({
    discountType: input.discountType ?? current.discountType,
    value: input.value ?? Number(current.value),
    startsAt: input.startsAt !== undefined ? input.startsAt : current.startsAt,
    endsAt: input.endsAt !== undefined ? input.endsAt : current.endsAt,
  });
  return prisma.discountCode.update({ where: { id }, data: input });
}

// Orders and bookings keep their own copy of the code and amount.
export async function deleteCode(id: string) {
  const { count } = await prisma.discountCode.deleteMany({ where: { id } });
  if (count === 0) throw ApiError.notFound("Discount code not found");
}
