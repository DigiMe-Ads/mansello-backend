import { prisma } from "@/db/prisma";

// Sales reports for the admin Reports tab: totals per day, week, month or
// year, plus the bookings/orders behind them. Counted by the day the booking
// or order was made, on the seller's calendar.

export type ReportPeriod = "daily" | "weekly" | "monthly" | "yearly";

const MARKETPLACE_TIME_ZONE = "Asia/Colombo";
const DAY_MS = 24 * 60 * 60 * 1000;

const round = (n: number) => Math.round(n * 100) / 100;

const dayFormats = new Map<string, Intl.DateTimeFormat>();
/** YYYY-MM-DD of a moment in a time zone. */
export function localDay(at: Date, timeZone: string): string {
  let format = dayFormats.get(timeZone);
  if (!format) dayFormats.set(timeZone, (format = new Intl.DateTimeFormat("en-CA", { timeZone })));
  return format.format(at);
}

/** First day of the period a day falls in. Weeks start on Monday. */
export function periodStart(day: string, period: ReportPeriod): string {
  if (period === "yearly") return `${day.slice(0, 4)}-01-01`;
  if (period === "monthly") return `${day.slice(0, 7)}-01`;
  if (period === "daily") return day;
  const at = new Date(`${day}T00:00:00Z`);
  const sinceMonday = (at.getUTCDay() + 6) % 7;
  return new Date(at.getTime() - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

// Wide enough for any time zone; rows are then kept by their local day.
function around(from: string, to: string) {
  return {
    gte: new Date(Date.parse(`${from}T00:00:00Z`) - DAY_MS),
    lt: new Date(Date.parse(`${to}T00:00:00Z`) + 2 * DAY_MS),
  };
}

const SOLD_BOOKINGS = ["confirmed", "paid_offline", "completed"];

export async function bookingsReport(from: string, to: string, period: ReportPeriod, propertyId?: string) {
  const bookings = await prisma.booking.findMany({
    where: { createdAt: around(from, to), status: { not: "pending_payment" }, ...(propertyId ? { propertyId } : {}) },
    include: { property: { select: { name: true, timezone: true } } },
    orderBy: { createdAt: "asc" },
  });

  const groups = new Map<string, ReturnType<typeof emptyRow>>();
  const emptyRow = (start: string, property: string, currency: string) => ({
    period: start, property, currency,
    bookings: 0, nights: 0, guests: 0, discounts: 0, cityTax: 0, transport: 0, revenue: 0, cancelled: 0,
  });
  const details = [];

  for (const b of bookings) {
    const day = localDay(b.createdAt, b.property.timezone);
    if (day < from || day > to) continue;
    const sold = SOLD_BOOKINGS.includes(b.status);
    // An abandoned checkout is stored as cancelled; it was never a booking.
    const wasPaid = b.stripeRefundId || b.refundError || b.refundStatus || b.refundAmount !== null || b.nowPaymentsPaymentId || b.paymentsLkPaymentId;
    if (!sold && !wasPaid) continue;

    const nights = Math.round((b.checkOut.getTime() - b.checkIn.getTime()) / DAY_MS);
    const start = periodStart(day, period);
    const currency = b.currency.toUpperCase();
    const key = `${start}|${b.propertyId}|${currency}`;
    const row = groups.get(key) ?? emptyRow(start, b.property.name, currency);
    groups.set(key, row);
    if (sold) {
      row.bookings += 1;
      row.nights += nights;
      row.guests += b.guests;
      row.discounts = round(row.discounts + Number(b.discountAmount));
      row.cityTax = round(row.cityTax + Number(b.cityTax));
      row.transport = round(row.transport + Number(b.transportPrice));
      row.revenue = round(row.revenue + Number(b.totalPrice));
    } else {
      row.cancelled += 1;
    }
    details.push({
      date: day, id: b.id, property: b.property.name, guest: b.guestName, status: b.status,
      checkIn: b.checkIn.toISOString().slice(0, 10), checkOut: b.checkOut.toISOString().slice(0, 10),
      nights, guests: b.guests, discountCode: b.discountCode, discount: Number(b.discountAmount),
      total: Number(b.totalPrice), currency, payment: b.status === "paid_offline" ? "offline" : b.paymentProvider,
    });
  }
  return { rows: sorted([...groups.values()]), details };
}

const SOLD_ORDERS = ["confirmed", "packed", "shipped", "delivered"];

export async function marketplaceReport(from: string, to: string, period: ReportPeriod) {
  const orders = await prisma.order.findMany({
    where: { createdAt: around(from, to), status: { not: "pending" } },
    include: { items: { select: { quantity: true } } },
    orderBy: { createdAt: "asc" },
  });

  const groups = new Map<string, ReturnType<typeof emptyRow>>();
  const emptyRow = (start: string) => ({
    period: start, currency: "USD",
    orders: 0, items: 0, products: 0, discounts: 0, shipping: 0, revenue: 0, cancelled: 0,
  });
  const details = [];

  for (const o of orders) {
    const day = localDay(o.createdAt, MARKETPLACE_TIME_ZONE);
    if (day < from || day > to) continue;
    const sold = SOLD_ORDERS.includes(o.status);
    if (!sold && o.status !== "returned" && !orderWasPaid(o)) continue;

    const items = o.items.reduce((n, i) => n + i.quantity, 0);
    const start = periodStart(day, period);
    const row = groups.get(start) ?? emptyRow(start);
    groups.set(start, row);
    if (sold) {
      row.orders += 1;
      row.items += items;
      row.products = round(row.products + Number(o.subtotal));
      row.discounts = round(row.discounts + Number(o.discountAmount));
      row.shipping = round(row.shipping + Number(o.shippingFee));
      row.revenue = round(row.revenue + Number(o.total));
    } else {
      row.cancelled += 1;
    }
    details.push({
      date: day, id: o.id, customer: o.customerName, status: o.status, items,
      products: Number(o.subtotal), discountCode: o.discountCode, discount: Number(o.discountAmount),
      shipping: Number(o.shippingFee), total: Number(o.total), currency: "USD", payment: o.paymentProvider,
    });
  }
  return { rows: sorted([...groups.values()]), details };
}

/** A cancelled order that had been paid, as opposed to an abandoned checkout. */
export function orderWasPaid(o: {
  stripeRefundId: string | null;
  refundError: string | null;
  refundStatus: string | null;
  nowPaymentsPaymentId: string | null;
  paymentsLkPaymentId: string | null;
}): boolean {
  return Boolean(o.stripeRefundId || o.refundError || o.refundStatus || o.nowPaymentsPaymentId || o.paymentsLkPaymentId);
}

/** Newest period first. */
function sorted<T extends { period: string }>(rows: T[]): T[] {
  return rows.sort((a, b) => b.period.localeCompare(a.period));
}
