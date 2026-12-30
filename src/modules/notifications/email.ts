import { Resend } from "resend";
import { env } from "@/config/env";

// Sends over Resend's HTTPS API rather than raw SMTP. This project tried
// Gmail SMTP directly first (no third-party service, sends as the real
// mailbox) — worked everywhere except Railway, whose outbound network times
// out connecting on both 465 and 587 (ETIMEDOUT/CONN), which matches how a
// lot of PaaS/cloud egress blocks the SMTP protocol wholesale regardless of
// port. An HTTPS API call sidesteps that entirely — same transport this app
// already uses for Stripe and S3, so there's nothing new to be blocked.
const resend = env.resendApiKey ? new Resend(env.resendApiKey) : null;

interface Attachment {
  filename: string;
  content: Buffer;
}

/** Resolves to whether an email was really sent (false when email isn't set up). */
async function send(to: string, subject: string, html: string, attachments?: Attachment[]): Promise<boolean> {
  if (!resend) {
    console.log(`[email:noop] to=${to} subject="${subject}"${attachments ? ` attachments=${attachments.map((a) => a.filename).join()}` : ""}`);
    return false;
  }

  const { error } = await resend.emails.send({
    from: env.emailFrom,
    to,
    subject,
    html,
    // Resend wants the file as base64 text.
    attachments: attachments?.map((a) => ({ filename: a.filename, content: a.content.toString("base64") })),
    // Sent "from" the verified mansello.com domain (required — you can't
    // send as @gmail.com through a third-party service, SPF/DKIM would
    // reject it), but replies still land in the real inbox that's actually
    // monitored day to day.
    replyTo: env.emailReplyTo || undefined,
  });
  if (error) throw new Error(`Resend error: ${error.message}`);
  return true;
}

// Every interpolated value is escaped — names come from public forms, and
// these go out from our verified domain (BACKEND_SECURITY_AUDIT.md M5).
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface BookingEmail {
  reference: string;
  guestName: string;
  propertyName: string;
  address: string;
  checkIn: string;
  checkOut: string;
  guests: string;
  total: string;
}

export function sendBookingConfirmation(to: string, booking: BookingEmail, invoice?: Attachment) {
  const rows: [string, string][] = [
    ["Booking reference", booking.reference],
    ["Property", booking.propertyName],
    ["Address", booking.address],
    ["Check-in", booking.checkIn],
    ["Check-out", booking.checkOut],
    ["Guests", booking.guests],
    ["Total paid", booking.total],
  ];
  const table = rows
    .map(([label, value]) => `<tr><td style="padding:4px 16px 4px 0;color:#555">${label}</td><td style="padding:4px 0"><strong>${escapeHtml(value)}</strong></td></tr>`)
    .join("");
  return send(
    to,
    `Your booking at ${booking.propertyName} is confirmed`,
    `<p>Hi ${escapeHtml(booking.guestName)},</p><p>Thank you, your booking is <strong>confirmed</strong>.</p><table style="border-collapse:collapse">${table}</table>${invoice ? "<p>Your invoice is attached as a PDF.</p>" : ""}<p>If you have a question or need to change something, just reply to this email.</p>`,
    invoice ? [invoice] : undefined
  );
}

// Sent when a payment arrived after the booking hold expired and the dates
// had been taken in the meantime — the charge has been refunded in full.
export function sendLatePaymentRefund(to: string, guestName: string, propertyName: string, checkIn: string, checkOut: string) {
  return send(
    to,
    `Your payment for ${propertyName} has been refunded`,
    `<p>Hi ${escapeHtml(guestName)},</p><p>Your payment for ${escapeHtml(propertyName)} (${escapeHtml(checkIn)} to ${escapeHtml(checkOut)}) arrived after your ${env.bookingHoldMinutes}-minute hold had expired, and those dates have since been booked. We're refunding the full amount — depending on your bank it can take a few working days to start and 5–10 business days to appear on your statement.</p><p>We're sorry for the trouble. Please check the calendar for other dates, or reply to this email and we'll help.</p>`
  );
}

export function sendLowStockAlert(to: string, productName: string, quantityOnHand: number) {
  return send(
    to,
    `Low stock: ${productName}`,
    `<p>${escapeHtml(productName)} is down to ${quantityOnHand} units.</p>`
  );
}

interface OrderEmail {
  name: string;
  link: string;
}

const itemList = (items: { name: string; quantity: number }[]) =>
  `<ul>${items.map((i) => `<li>${escapeHtml(i.name)} × ${i.quantity}</li>`).join("")}</ul>`;

const IMPORT_TAX = "<p>Import tax and customs duties are not included. If any apply, they are paid by the customer.</p>";

/** A pay-on-delivery order was placed and is waiting for staff to confirm it. */
export function sendOrderReceived(
  to: string,
  order: OrderEmail & { items: { name: string; quantity: number }[]; total: string; payBy: string }
) {
  return send(
    to,
    "We have received your Mansello order",
    `<p>Hi ${escapeHtml(order.name)},</p><p>Thank you for your order. We will contact you to confirm it before we send it.</p>${itemList(order.items)}<p>To pay on delivery: <strong>${escapeHtml(order.total)}</strong> by ${escapeHtml(order.payBy)}.</p>${trackLink(order.link)}${IMPORT_TAX}`
  );
}

const trackLink = (link: string) =>
  `<p>Track your order: <a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`;

export function sendOrderConfirmed(
  to: string,
  order: OrderEmail & { items: { name: string; quantity: number }[]; total: string; payBy: string | null }
) {
  return send(
    to,
    "Your Mansello order is confirmed",
    `<p>Hi ${escapeHtml(order.name)},</p><p>${order.payBy ? "Thank you." : "Thank you, we have received your payment."} Your order status is <strong>Confirmed</strong> and we are getting it ready.</p>${itemList(order.items)}<p>${order.payBy ? `To pay on delivery (${escapeHtml(order.payBy)})` : "Total paid"}: <strong>${escapeHtml(order.total)}</strong></p><p>Delivery usually takes 10–14 days after your order ships. We will email you when it does.</p>${trackLink(order.link)}${IMPORT_TAX}`
  );
}

/** The tracking number was added or changed after the order shipped. */
export function sendOrderTracking(to: string, order: OrderEmail & { carrier: string | null; trackingNumber: string }) {
  return send(
    to,
    "Tracking number for your Mansello order",
    `<p>Hi ${escapeHtml(order.name)},</p><p>Your tracking number is <strong>${escapeHtml(order.trackingNumber)}</strong>${order.carrier ? ` (${escapeHtml(order.carrier)})` : ""}.</p>${trackLink(order.link)}`
  );
}

export function sendOrderDelivered(to: string, order: OrderEmail) {
  return send(
    to,
    "Your Mansello order has been delivered",
    `<p>Hi ${escapeHtml(order.name)},</p><p>Your order status is now <strong>Delivered</strong>. If anything is wrong with it, just reply to this email.</p>${trackLink(order.link)}`
  );
}

export function sendOrderCancelled(to: string, order: OrderEmail & { paid: boolean }) {
  return send(
    to,
    "Your Mansello order has been cancelled",
    `<p>Hi ${escapeHtml(order.name)},</p><p>Your order has been <strong>cancelled</strong>${order.paid ? " and what you paid will be refunded" : ". Nothing was charged"}. If you have a question, just reply to this email.</p>${trackLink(order.link)}`
  );
}

export function sendOrderShipped(
  to: string,
  order: { name: string; deliveryFrom: string; deliveryTo: string; carrier: string | null; trackingNumber: string | null; link: string }
) {
  const link = escapeHtml(order.link);
  const tracking = order.trackingNumber
    ? `<p>Tracking number: <strong>${escapeHtml(order.trackingNumber)}</strong>${order.carrier ? ` (${escapeHtml(order.carrier)})` : ""}</p>`
    : "";
  return send(
    to,
    "Your Mansello order is on its way",
    `<p>Hi ${escapeHtml(order.name)},</p><p>Your order has shipped. We expect it to arrive between <strong>${escapeHtml(order.deliveryFrom)}</strong> and <strong>${escapeHtml(order.deliveryTo)}</strong>.</p>${tracking}<p>See your order: <a href="${link}">${link}</a></p>`
  );
}

export function sendGuestInfoRequest(to: string, guestName: string, propertyName: string, link: string) {
  const safeLink = escapeHtml(link);
  return send(
    to,
    `A few details for your stay at ${propertyName}`,
    `<p>Hi ${escapeHtml(guestName)},</p><p>Before your stay at ${escapeHtml(propertyName)}, could you fill in a few details for us?</p><p><a href="${safeLink}">${safeLink}</a></p>`
  );
}

// Operational alerts for the admin (payment limits, failed or outside
// refunds). Never throws — an alert that can't be sent is logged, and must
// not fail the webhook or job that raised it.
export async function alertAdmin(subject: string, lines: string[]) {
  console.warn(`[admin-alert] ${subject} — ${lines.join(" ")}`);
  if (!env.adminAlertEmail) return;
  try {
    await send(env.adminAlertEmail, `[Mansello] ${subject}`, lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""));
  } catch (err) {
    console.error(`Admin alert email failed (${subject}):`, err);
  }
}
