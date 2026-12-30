import { onSaleNow } from "@/modules/marketplace/catalog/service";
import { resolveDiscount } from "@/modules/discounts/service";
import {
  alertAdmin,
  sendOrderCancelled,
  sendOrderConfirmed,
  sendOrderDelivered,
  sendOrderReceived,
  sendOrderShipped,
  sendOrderTracking,
} from "@/modules/notifications/email";
import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { ApiError } from "@/utils/ApiError";
import { computeShippingFee } from "@/modules/marketplace/shipping/service";
import { cancelPaymentIntentQuietly, refundPaymentIntent } from "@/modules/payments/service";
import { createCheckout, lkrCharge, toCents } from "@/modules/payments/paymentsLk";
import { startLkRefund } from "@/modules/payments/lkRefunds";
import { env } from "@/config/env";
import { bestOffer, discounted, runningOffers } from "@/modules/marketplace/catalog/offers";
import { createInvoice, type IpnPayload } from "@/modules/payments/nowPayments";
import { flagCryptoPayment, recordManualCryptoRefund } from "@/modules/bookings/service";

// The marketplace rides on the Sri Lanka Stripe account — see orders/controller.ts.
const MARKETPLACE_STRIPE_ACCOUNT = "sri_lanka" as const;

const COD_ABUSE_THRESHOLD = 3; // cancelled/returned orders before flagging

export interface OrderItemInput {
  productId: string;
  variantId?: string;
  quantity: number;
}

// "Moisture Surge (80ml)" for a variation line, the product name otherwise —
// how stock messages and emails name a line.
function lineName(item: { productNameSnapshot: string; variantNameSnapshot?: string | null }) {
  return item.variantNameSnapshot ? `${item.productNameSnapshot} (${item.variantNameSnapshot})` : item.productNameSnapshot;
}

// --- Customer emails -------------------------------------------------------------

type OrderWithItems = Prisma.OrderGetPayload<{ include: { items: true } }>;

const orderLink = (id: string) => `${env.publicSiteUrl}/sri-lanka/marketplace/order/${id}`;

const PAY_ON_DELIVERY: Record<string, string> = { cod: "cash", card_on_delivery: "card" };

// "LKR 9,010.40 ($30.00)" when the order has a rupee amount, else "$30.00".
function totalText(order: { total: Prisma.Decimal; chargeAmount: Prisma.Decimal | null; chargeCurrency: string | null }) {
  const usd = `$${Number(order.total).toFixed(2)}`;
  if (!order.chargeAmount || !order.chargeCurrency) return usd;
  const local = Number(order.chargeAmount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${order.chargeCurrency.toUpperCase()} ${local} (${usd})`;
}

// Best effort: the order moves on whether or not the email goes out.
function emailCustomer(order: OrderWithItems, kind: "received" | "confirmed" | "shipped" | "tracking" | "delivered" | "cancelled") {
  const to = order.customerEmail;
  if (!to) return;
  const base = { name: order.customerName, link: orderLink(order.id) };
  const items = order.items.map((i) => ({ name: lineName(i), quantity: i.quantity }));
  const payBy = PAY_ON_DELIVERY[order.paymentMethod] ?? null;
  const sent = () => {
    switch (kind) {
      case "received":
        return sendOrderReceived(to, { ...base, items, total: totalText(order), payBy: payBy ?? "card" });
      case "confirmed":
        return sendOrderConfirmed(to, { ...base, items, total: totalText(order), payBy });
      case "shipped":
        return sendOrderShipped(to, {
          ...base,
          deliveryFrom: dayText(order.estimatedDeliveryFrom!),
          deliveryTo: dayText(order.estimatedDeliveryTo!),
          carrier: order.carrier,
          trackingNumber: order.trackingNumber,
        });
      case "tracking":
        return sendOrderTracking(to, { ...base, carrier: order.carrier, trackingNumber: order.trackingNumber! });
      case "delivered":
        return sendOrderDelivered(to, base);
      case "cancelled":
        return sendOrderCancelled(to, { ...base, paid: !payBy });
    }
  };
  sent().catch((err) => console.error(`Order email (${kind}) failed for order ${order.id}:`, err));
}

// The customer's tracking link works while the order is on its way and for a
// while after it is finished.
const LINK_DAYS_AFTER_FINISHED = 30;
const LINK_DAYS_MAX = 180;

export function trackingLinkExpired(order: { status: string; createdAt: Date; updatedAt: Date }, now = Date.now()) {
  const days = (d: Date) => (now - d.getTime()) / (24 * 60 * 60 * 1000);
  const finished = ["delivered", "cancelled", "returned"].includes(order.status);
  return finished ? days(order.updatedAt) > LINK_DAYS_AFTER_FINISHED : days(order.createdAt) > LINK_DAYS_MAX;
}

// Guest checkout: price snapshot taken now, stock is NOT touched yet
// (decremented at `confirmed` — see confirmOrder below) so browsing an
// abandoned cart never ties up inventory.
//
// Variations (BACKEND_CHANGES_VARIANTS_CALENDAR_PAYMENTS_LK.md §1): a product
// with any active variation must be ordered as one of them, and that line is
// priced, weighed and stock-checked from the variation; a product without
// must not name one.
export async function createOrder(input: {
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  discountCode?: string;
  deliveryAddress: string;
  billingAddress?: string;
  marketingOptIn?: boolean;
  paymentMethod?: "card" | "cod" | "card_on_delivery";
  notes?: string;
  items: OrderItemInput[];
}) {
  const paymentMethod = input.paymentMethod ?? "card";
  // The country is the address's last line (see the checkout page).
  if (paymentMethod !== "card" && !/(^|\n)\s*sri lanka\s*$/i.test(input.deliveryAddress)) {
    throw ApiError.badRequest("Paying on delivery is only available in Sri Lanka");
  }
  const productIds = [...new Set(input.items.map((i) => i.productId))];
  const products = await prisma.product.findMany({
    where: { id: { in: productIds }, ...onSaleNow() },
    include: { stockLevel: true, variants: { include: { stockLevel: true } } },
  });
  if (products.length !== productIds.length) {
    throw ApiError.badRequest("One or more products are unavailable");
  }
  // Offers running right now — the price the shop showed may have changed
  // since the item went in the cart, and this is what's charged.
  const offers = await runningOffers(prisma, productIds);

  const lines = input.items.map((item) => {
    const product = products.find((p) => p.id === item.productId)!;
    const activeVariants = product.variants.filter((v) => v.active);
    let variant: (typeof activeVariants)[number] | undefined;
    if (activeVariants.length > 0) {
      if (!item.variantId) throw ApiError.badRequest(`Please choose an option for ${product.name}`);
      variant = activeVariants.find((v) => v.id === item.variantId);
      if (!variant) {
        throw ApiError.badRequest(`That option of ${product.name} is no longer available — please choose another`);
      }
    } else if (item.variantId) {
      throw ApiError.badRequest(`${product.name} has no options — please remove it and add it to your cart again`);
    }

    const listPrice = Number(variant ? variant.priceUsd : product.priceUsd);
    const offer = bestOffer(offers, product.id, variant?.id ?? null);
    const unitPriceSnapshot = offer ? discounted(listPrice, offer.discountPercent) : listPrice;
    const line = {
      productId: product.id,
      variantId: variant?.id ?? null,
      productNameSnapshot: product.name,
      variantNameSnapshot: variant?.name ?? null,
      skuSnapshot: variant ? variant.sku : product.sku,
      unitPriceSnapshot,
      listPriceSnapshot: offer ? listPrice : null,
      discountPercent: offer?.discountPercent ?? null,
      quantity: item.quantity,
      lineTotal: unitPriceSnapshot * item.quantity,
    };
    // Early, friendly check so the customer fixes their cart before paying.
    // Not a reservation — stock is only taken at confirmation, which re-checks
    // atomically (see takeStock).
    const onHand = (variant ? variant.stockLevel : product.stockLevel)?.quantityOnHand ?? 0;
    assertInStock(lineName(line), onHand, item.quantity);
    return { line, weightKg: variant ? variant.weightKg : product.weightKg };
  });
  const lineItems = lines.map((l) => l.line);

  const subtotal = lineItems.reduce((sum, i) => sum + i.lineTotal, 0);
  // Computed server-side from the submitted items' weight and the current
  // ShippingRate table — never taken from the request. Closes the gap
  // BACKEND_PLAN.md §7 left open (shippingFee used to be a flat,
  // client-supplied value); see
  // BACKEND_CHANGES_PRICING_DISCOUNTS_SHIPPING.md §4.
  const shippingFee = await computeShippingFee(lines.map((l) => ({ weightKg: l.weightKg, quantity: l.line.quantity })));
  // Off the goods only, after any offer prices; never off shipping.
  const discount = input.discountCode ? await resolveDiscount(input.discountCode, "marketplace", subtotal) : null;
  const discountAmount = discount?.amount ?? 0;
  const total = Math.round((subtotal - discountAmount + shippingFee) * 100) / 100;

  const priorAbuseCount = await prisma.order.count({
    where: { customerPhone: input.customerPhone, status: { in: ["cancelled", "returned"] } },
  });

  return prisma.order.create({
    data: {
      customerName: input.customerName,
      customerPhone: input.customerPhone,
      customerEmail: input.customerEmail,
      discountCode: discount?.code ?? null,
      discountAmount,
      deliveryAddress: input.deliveryAddress,
      notes: input.notes,
      billingAddress: input.billingAddress || null,
      marketingOptIn: input.marketingOptIn ?? false,
      paymentMethod,
      // Nothing is charged online, so no processor may ever try to refund it.
      ...(paymentMethod === "card" ? {} : { paymentProvider: paymentMethod }),
      shippingFee,
      subtotal,
      total,
      flaggedForReview: priorAbuseCount >= COD_ABUSE_THRESHOLD,
      items: { create: lineItems },
    },
    include: { items: true },
  });
}

// A pay-on-delivery order: fixes the rupee amount to collect, then waits as
// "pending" (no stock taken) until staff have called the customer and
// confirmed it. The caller cancels the order if this throws.
export async function placeOnDeliveryOrder(orderId: string) {
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  const order = await prisma.order.update({
    where: { id: orderId },
    data: await lkrCharge(Number(total)),
    include: { items: true },
  });
  emailCustomer(order, "received");
  void alertAdmin(`New order to confirm (pay by ${PAY_ON_DELIVERY[order.paymentMethod]} on delivery)`, [
    `${order.customerName}, ${order.customerPhone}: ${totalText(order)}.`,
    "Call the customer, then confirm or cancel it under Orders in the admin.",
  ]);
  return order;
}

// Mirrors modules/bookings/service.ts's attachPaymentIntent/getBookingByPaymentIntent
// pair — see BACKEND_CHANGES_MARKETPLACE_PAYMENTS.md.
export function attachPaymentIntent(orderId: string, stripePaymentIntentId: string) {
  return prisma.order.update({ where: { id: orderId }, data: { stripePaymentIntentId } });
}

export function getOrderByPaymentIntent(stripePaymentIntentId: string) {
  return prisma.order.findFirst({ where: { stripePaymentIntentId }, include: { items: true } });
}

// Called when the order row was created but Stripe PaymentIntent creation
// then failed, before the guest ever received a clientSecret — mirrors
// bookings' releasePendingBooking. Unlike a booking hold, a pending order
// doesn't reserve anything real yet (stock isn't decremented until
// confirmOrder runs), so there's no availability to free — just marks the
// otherwise-unpayable order cancelled instead of leaving a ghost "pending"
// row in the admin dashboard forever.
export async function releaseUnpaidOrder(orderId: string) {
  await prisma.order.updateMany({ where: { id: orderId, status: "pending" }, data: { status: "cancelled" } });
}

export function listOrders(status?: string) {
  return prisma.order.findMany({
    where: status ? { status: status as never } : {},
    include: { items: true },
    orderBy: { createdAt: "desc" },
  });
}

export function getOrder(id: string) {
  return prisma.order.findUnique({ where: { id }, include: { items: true } });
}

function assertInStock(name: string, onHand: number, wanted: number) {
  if (wanted <= onHand) return;
  throw ApiError.conflict(
    onHand <= 0
      ? `${name} is out of stock — please remove it from your cart.`
      : `Only ${onHand} × ${name} left — please update your cart.`
  );
}

// Decrements each line's stock only if enough is on hand (a conditional
// update, so two concurrent confirmations can't both take the last unit).
// Throws a 409 naming the product otherwise, rolling back the transaction.
type StockLine = {
  productId: string | null;
  variantId: string | null;
  quantity: number;
  productNameSnapshot: string;
  variantNameSnapshot: string | null;
};

// The stock row a line draws from: its variation's, or the product's own.
// Null when what was ordered has since been deleted (the FK nulls the ids) —
// never `{ productId: null }`, which would match every variation's row.
function stockOwner(item: StockLine) {
  if (item.variantId) return { variantId: item.variantId };
  if (item.variantNameSnapshot || !item.productId) return null;
  return { productId: item.productId };
}

async function takeStock(tx: Prisma.TransactionClient, items: StockLine[]) {
  for (const item of items) {
    const owner = stockOwner(item);
    if (!owner) throw ApiError.conflict(`${lineName(item)} is no longer sold`);
    const taken = await tx.stockLevel.updateMany({
      where: { ...owner, quantityOnHand: { gte: item.quantity } },
      data: { quantityOnHand: { decrement: item.quantity } },
    });
    if (taken.count === 0) {
      const level = await tx.stockLevel.findFirst({ where: owner });
      assertInStock(lineName(item), level?.quantityOnHand ?? 0, item.quantity);
    }
  }
}

// This is the point stock actually leaves inventory. Before
// BACKEND_CHANGES_MARKETPLACE_PAYMENTS.md it only ran when an admin phoned/
// verified a COD order; now it's normally driven by confirmOrderByPaymentIntent
// below (Stripe webhook, payment succeeded), and this stays reachable
// directly via PATCH /:id/status as a manual admin recovery path (e.g. the
// webhook was missed but Stripe's dashboard shows the charge went through).
export async function confirmOrder(orderId: string) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  if (order.status !== "pending") throw ApiError.badRequest("Only pending orders can be confirmed");

  const confirmed = await prisma.$transaction(async (tx) => {
    await takeStock(tx, order.items);
    return tx.order.update({ where: { id: orderId }, data: { status: "confirmed" }, include: { items: true } });
  });
  emailCustomer(confirmed, "confirmed");
  return confirmed;
}

// Called from the Stripe webhook (payment_intent.succeeded) — mirrors
// bookings' confirmBooking(stripePaymentIntentId). Looks the order up by
// PaymentIntent id rather than trusting metadata.orderId alone, and reuses
// confirmOrder's transaction (decrement stock, mark confirmed) so there's
// only one place that logic lives. Returns { count: 0 } for a duplicate
// webhook delivery or a PaymentIntent that doesn't match any pending order
// (already confirmed, or the order was cancelled first) — same shape as
// confirmBooking's updateMany result, for the same reason: nothing to do,
// not an error.
//
// A paid order that can't be fulfilled — stock ran out between checkout and
// payment, or the order was cancelled (expired) before a late payment landed
// — is refunded in full automatically rather than backordered
// (BACKEND_CHANGES_SECURITY_AUDIT_FRONTEND.md C3/H2). An order that was
// cancelled but CAN still be fulfilled is reinstated instead.
export type PaidOrderOutcome = "confirmed" | "refunded" | "refund_failed" | "nothing_to_do";

export async function confirmOrderByPaymentIntent(stripePaymentIntentId: string): Promise<PaidOrderOutcome> {
  const order = await prisma.order.findFirst({ where: { stripePaymentIntentId }, select: { id: true } });
  return order ? fulfilPaidOrder(order.id) : "nothing_to_do";
}

// payment.succeeded from Payments.lk (amount already checked by the webhook).
// Records the payment first, so a refund can reference it.
export async function confirmPaymentsLkOrder(orderId: string, paymentId: string): Promise<PaidOrderOutcome> {
  await prisma.order.updateMany({ where: { id: orderId, paymentsLkPaymentId: null }, data: { paymentsLkPaymentId: paymentId } });
  return fulfilPaidOrder(orderId);
}

// Shared by both processors: confirm a pending order (taking stock), or
// reinstate a cancelled one whose payment arrived late — and if the stock
// isn't there any more, cancel and refund in full instead.
async function fulfilPaidOrder(orderId: string): Promise<PaidOrderOutcome> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
  if (!order) return "nothing_to_do";
  const late = order.status === "cancelled" && !order.stripeRefundId && !order.refundStatus;
  if (order.status !== "pending" && !late) return "nothing_to_do"; // duplicate delivery

  try {
    const done = await prisma.$transaction(async (tx) => {
      const flipped = await tx.order.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: "confirmed" },
      });
      if (flipped.count === 0) return false; // a concurrent delivery got here first
      await takeStock(tx, order.items);
      return true;
    });
    if (done) emailCustomer(order, "confirmed");
    return done ? "confirmed" : "nothing_to_do";
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    console.warn(`Paid order ${order.id} can't be fulfilled (${err.message}) — refunding`);
  }

  await prisma.order.updateMany({ where: { id: order.id, status: "pending" }, data: { status: "cancelled" } });
  emailCustomer(order, "cancelled");
  if (order.paymentProvider === "nowpayments") {
    await recordManualCryptoRefund("order", order.id, Number(order.total), "usd", "out of stock when the payment arrived");
    return "refunded";
  }
  if (order.paymentProvider === "payments_lk") {
    // Requested now; retried daily until the payment has settled.
    await startLkRefund("order", order.id, "Out of stock when the payment arrived");
    return "refunded";
  }
  return refundOrder(order.id, order.stripePaymentIntentId!, Number(order.total), `unfulfillable-order-${order.id}`);
}

// Payments.lk checkout for a marketplace order (Sri Lanka, after cutover):
// the USD total converted to LKR at today's rate and stored on the order.
// The caller cancels the order if this throws.
export async function startPaymentsLkCheckout(orderId: string) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const charge = await lkrCharge(Number(order.total));
  await prisma.order.update({ where: { id: orderId }, data: { paymentProvider: "payments_lk", ...charge } });

  const units = order.items.reduce((n, i) => n + i.quantity, 0);
  const checkout = await createCheckout({
    kind: "order",
    id: orderId,
    amountCents: toCents(charge.chargeAmount),
    description: `Mansello marketplace order, ${units} item${units === 1 ? "" : "s"}`,
    successUrl: `${env.publicSiteUrl}/sri-lanka/marketplace/order/${orderId}`,
  });
  const updated = await prisma.order.update({
    where: { id: orderId },
    data: { paymentsLkCheckoutId: checkout.id },
    include: { items: true },
  });
  return { order: updated, checkoutUrl: checkout.url };
}

// Records the Stripe refund's outcome on the order rather than throwing —
// the status change that triggered it has already happened.
async function refundOrder(orderId: string, paymentIntentId: string, amount: number, idempotencyKey: string) {
  try {
    const refund = await refundPaymentIntent(MARKETPLACE_STRIPE_ACCOUNT, paymentIntentId, amount, idempotencyKey);
    await prisma.order.update({
      where: { id: orderId },
      data: { stripeRefundId: refund?.id ?? null, refundStatus: "succeeded", refundError: null },
    });
    return "refunded" as const;
  } catch (err) {
    console.error(`Refund failed for order ${orderId} (PaymentIntent ${paymentIntentId}):`, err);
    await prisma.order.update({ where: { id: orderId }, data: { refundStatus: "failed", refundError: (err as Error).message } });
    return "refund_failed" as const;
  }
}

const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["packed", "cancelled"],
  packed: ["shipped", "cancelled"],
  shipped: ["delivered", "returned"],
  delivered: ["returned"],
};

// --- Shipping ------------------------------------------------------------------

export interface ShippingDetails {
  carrier?: string | null;
  trackingNumber?: string | null;
  estimatedDeliveryFrom?: Date;
  estimatedDeliveryTo?: Date;
}

// Delivery window shown once an order ships, unless the admin picks dates.
const DELIVERY_MIN_DAYS = 10;
const DELIVERY_MAX_DAYS = 14;

function daysFromToday(days: number) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date());
  return new Date(Date.parse(`${today}T00:00:00Z`) + days * 24 * 60 * 60 * 1000);
}

function assertDeliveryDates(from: Date, to: Date) {
  if (to < from) throw ApiError.badRequest("The latest delivery date can't be before the earliest");
}

const dayText = (d: Date) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export async function updateShipping(orderId: string, details: ShippingDetails) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw ApiError.notFound("Order not found");
  if (!order.shippedAt) throw ApiError.badRequest("Mark the order as shipped first");
  const from = details.estimatedDeliveryFrom ?? order.estimatedDeliveryFrom;
  const to = details.estimatedDeliveryTo ?? order.estimatedDeliveryTo;
  if (from && to) assertDeliveryDates(from, to);
  const updated = await prisma.order.update({ where: { id: orderId }, data: details, include: { items: true } });
  if (updated.trackingNumber && updated.trackingNumber !== order.trackingNumber && updated.status === "shipped") {
    emailCustomer(updated, "tracking");
  }
  return updated;
}

export async function updateOrderStatus(orderId: string, nextStatus: string, shipping: ShippingDetails = {}) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });

  if (nextStatus === "confirmed") return confirmOrder(orderId);

  if (!VALID_TRANSITIONS[order.status]?.includes(nextStatus)) {
    throw ApiError.badRequest(`Cannot move order from ${order.status} to ${nextStatus}`);
  }

  // Restock if a confirmed-or-later order is cancelled/returned (stock had
  // already been decremented at confirmation).
  const shouldRestock =
    ["cancelled", "returned"].includes(nextStatus) && order.status !== "pending";

  let shippedData = {};
  if (nextStatus === "shipped") {
    const estimatedDeliveryFrom = shipping.estimatedDeliveryFrom ?? daysFromToday(DELIVERY_MIN_DAYS);
    const estimatedDeliveryTo = shipping.estimatedDeliveryTo ?? daysFromToday(DELIVERY_MAX_DAYS);
    assertDeliveryDates(estimatedDeliveryFrom, estimatedDeliveryTo);
    shippedData = {
      shippedAt: new Date(),
      estimatedDeliveryFrom,
      estimatedDeliveryTo,
      carrier: shipping.carrier || null,
      trackingNumber: shipping.trackingNumber || null,
    };
  }

  const updated = await prisma.$transaction(async (tx) => {
    const flipped = await tx.order.updateMany({
      where: { id: orderId, status: order.status },
      data: { status: nextStatus as never, ...shippedData },
    });
    if (flipped.count === 0) throw ApiError.conflict("This order was changed by someone else — reload and try again");
    if (shouldRestock) {
      // Back to the same row it was taken from (the variation's, if any).
      // Skips lines whose product has been deleted since.
      for (const item of order.items) {
        const owner = stockOwner(item);
        if (!owner) continue;
        await tx.stockLevel.updateMany({
          where: owner,
          data: { quantityOnHand: { increment: item.quantity } },
        });
      }
    }
    return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  });

  if (nextStatus === "shipped" || nextStatus === "delivered") emailCustomer(updated, nextStatus);
  // Never for an abandoned card checkout, which nobody finished.
  if (nextStatus === "cancelled" && (order.status !== "pending" || order.paymentMethod !== "card")) emailCustomer(updated, "cancelled");

  // Money side, after the status change has committed:
  // - a never-paid (pending) order being cancelled → make its PaymentIntent
  //   unpayable so the customer can't still pay for it;
  // - a paid order being cancelled/returned → full refund, outcome recorded
  //   on the order (refunded once only — idempotency key per order).
  // Branches on the provider stored on the order, not the current switch.
  if (order.paymentProvider === "nowpayments" && ["cancelled", "returned"].includes(nextStatus)) {
    // Crypto can't be refunded automatically: record it and tell the admin.
    if (order.status !== "pending" && order.nowPaymentsPaymentId) {
      await recordManualCryptoRefund("order", orderId, Number(order.total), "usd", `order ${nextStatus}`);
      return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    }
  } else if (order.paymentProvider === "payments_lk" && ["cancelled", "returned"].includes(nextStatus)) {
    // A pending checkout can't be cancelled at Payments.lk (a late payment is
    // refunded by the webhook backstop); a paid order is refunded in full,
    // settled by the refund webhook.
    if (order.status !== "pending") {
      await startLkRefund("order", orderId, `Order ${nextStatus}`);
      return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    }
  } else if (order.stripePaymentIntentId && ["cancelled", "returned"].includes(nextStatus)) {
    if (order.status === "pending") {
      await cancelPaymentIntentQuietly(MARKETPLACE_STRIPE_ACCOUNT, order.stripePaymentIntentId);
    } else {
      await refundOrder(orderId, order.stripePaymentIntentId, Number(order.total), `refund-order-${orderId}`);
      return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    }
  }
  return updated;
}

// Cancels orders left "pending" (payment never completed — abandoned
// checkout, card declined and the customer left) past a generous window.
// Unlike a booking's pending_payment hold, nothing here blocks real
// inventory in the meantime (stock isn't decremented until confirmOrder
// runs), so this is just dashboard hygiene, not correctness-critical — a
// daily job is enough, no need for bookings' every-minute cadence. See
// BACKEND_CHANGES_MARKETPLACE_PAYMENTS.md point 4.
//
// Scoped to paymentMethod: "card" ONLY — a pre-existing "cod" order sitting
// in "pending" means something entirely different (the old COD flow: an
// order genuinely awaiting a staff phone call, which can legitimately sit
// there for a long time) and must never be auto-cancelled by this job. This
// was caught live: an early version without this filter auto-cancelled 3
// real, weeks-old "cod" pending orders in production during testing before
// this job was ever wired into cron — see the closing summary for
// BACKEND_CHANGES_MARKETPLACE_PAYMENTS.md/TESTIMONIALS.md for the incident
// and how it was reverted.
//
// Also cancels each order's PaymentIntent so it can't be paid after the fact
// (BACKEND_SECURITY_AUDIT.md H2); a payment that races in anyway is handled
// by confirmOrderByPaymentIntent's late-payment path.
export async function expireStalePendingOrders(olderThanHours = 24) {
  const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
  const where = { status: "pending" as const, paymentMethod: "card", createdAt: { lt: cutoff } };
  const stale = await prisma.order.findMany({ where, select: { id: true, stripePaymentIntentId: true } });
  if (stale.length === 0) return 0;

  const result = await prisma.order.updateMany({
    where: { ...where, id: { in: stale.map((o) => o.id) } },
    data: { status: "cancelled" },
  });
  for (const order of stale) {
    if (order.stripePaymentIntentId) {
      await cancelPaymentIntentQuietly(MARKETPLACE_STRIPE_ACCOUNT, order.stripePaymentIntentId);
    }
  }
  return result.count;
}

// --- NOWPayments (crypto) ------------------------------------------------------

// "Pay with crypto instead" at checkout: a pending order gets a NOWPayments
// invoice for its USD total; its Stripe PaymentIntent is cancelled so it
// can't also be paid by card.
export async function startCryptoCheckout(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
  if (!order) throw ApiError.notFound("Order not found");
  if (order.status !== "pending" || order.paymentMethod !== "card") {
    throw ApiError.badRequest("This order is no longer waiting for payment.");
  }

  const units = order.items.reduce((n, i) => n + i.quantity, 0);
  const invoice = await createInvoice({
    kind: "order",
    id: orderId,
    amount: Number(order.total),
    currency: "usd",
    description: `Mansello marketplace order, ${units} item${units === 1 ? "" : "s"}`,
    successUrl: `${env.publicSiteUrl}/sri-lanka/marketplace/order/${orderId}`,
  });
  if (order.stripePaymentIntentId) {
    await cancelPaymentIntentQuietly(MARKETPLACE_STRIPE_ACCOUNT, order.stripePaymentIntentId);
  }
  const updated = await prisma.order.update({
    where: { id: orderId },
    data: { paymentProvider: "nowpayments", nowPaymentsInvoiceId: invoice.id, chargeAmount: null, chargeCurrency: null, fxRate: null },
    include: { items: true },
  });
  return { order: updated, checkoutUrl: invoice.invoice_url };
}

// IPN "finished" for an order (amount already checked by the webhook).
export async function confirmCryptoOrder(orderId: string, ipn: IpnPayload): Promise<PaidOrderOutcome | "duplicate"> {
  const paymentId = String(ipn.payment_id);
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return "nothing_to_do";
  if (order.nowPaymentsPaymentId === paymentId) return "nothing_to_do"; // repeat delivery
  if (order.status !== "pending" && order.status !== "cancelled") {
    await recordManualCryptoRefund("order", orderId, Number(order.total), "usd", `paid twice — crypto payment ${paymentId}`);
    return "duplicate";
  }
  await prisma.order.update({
    where: { id: orderId },
    data: {
      paymentProvider: "nowpayments",
      nowPaymentsPaymentId: paymentId,
      cryptoPayCurrency: ipn.pay_currency ?? null,
      cryptoPayAmount: ipn.actually_paid != null ? String(ipn.actually_paid) : null,
    },
  });
  return fulfilPaidOrder(orderId);
}

export { flagCryptoPayment };
