import PDFDocument from "pdfkit";
import type { Booking, Property } from "@prisma/client";
import { prisma } from "@/db/prisma";

// A booking's invoice as a one-page PDF, built from the booking on demand
// rather than stored. DejaVu covers Latin, Greek and Cyrillic names, which
// the PDF's built-in fonts don't.
const FONT = require.resolve("dejavu-fonts-ttf/ttf/DejaVuSans.ttf");
const BOLD = require.resolve("dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf");

const NAVY = "#153C4D";
const GREY = "#64748B";
const TEXT = "#334155";
const LINE = "#CBD5E1";
const LEFT = 50;
const RIGHT = 545;

type InvoiceBooking = Booking & { property: Property };

const INVOICED = ["confirmed", "paid_offline", "completed"];
export const hasInvoice = (booking: { status: string }) => INVOICED.includes(booking.status);

/** MAN-20261229-1A2B3C4D: the day it was booked and the start of its id. */
export function invoiceNumber(booking: { id: string; createdAt: Date }) {
  return `MAN-${booking.createdAt.toISOString().slice(0, 10).replace(/-/g, "")}-${booking.id.slice(0, 8).toUpperCase()}`;
}
export const invoiceFileName = (booking: { id: string; createdAt: Date }) => `Invoice-${invoiceNumber(booking)}.pdf`;

export const dayText = (d: Date, timeZone = "UTC") =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone });

export function money(amount: unknown, currency: string) {
  const text = Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${currency.toUpperCase()} ${text}`;
}

const cents = (n: unknown) => Math.round(Number(n) * 100);

function lineItems(booking: InvoiceBooking, nights: number): [string, number][] {
  const lines: [string, number][] = [
    [`Accommodation, ${nights} night${nights === 1 ? "" : "s"}`, cents(booking.accommodationPrice)],
  ];
  if (cents(booking.discountAmount)) {
    lines.push([`Discount${booking.discountCode ? ` (${booking.discountCode})` : ""}`, -cents(booking.discountAmount)]);
  }
  if (cents(booking.cityTax)) lines.push(["City tax", cents(booking.cityTax)]);
  if (cents(booking.transportPrice)) lines.push(["Airport transfer", cents(booking.transportPrice)]);
  // A price agreed by hand can be below tax and transfer alone; the lines
  // must still add up to what was paid.
  const difference = cents(booking.totalPrice) - lines.reduce((sum, [, amount]) => sum + amount, 0);
  if (difference) lines.push(["Price adjustment", difference]);
  return lines;
}

export async function renderInvoice(booking: InvoiceBooking): Promise<Buffer> {
  const { property } = booking;
  const nights = Math.round((booking.checkOut.getTime() - booking.checkIn.getTime()) / 86_400_000);
  const rooms = booking.roomIds.length
    ? await prisma.room.findMany({ where: { id: { in: booking.roomIds } }, select: { name: true }, orderBy: { name: "asc" } })
    : [];

  const number = invoiceNumber(booking);
  const doc = new PDFDocument({ size: "A4", margin: LEFT, info: { Title: `Invoice ${number}`, Author: "Mansello" } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const text = (value: string, x: number, y: number, options: PDFKit.Mixins.TextOptions = {}, size = 10, color = TEXT, bold = false) =>
    doc.font(bold ? BOLD : FONT).fontSize(size).fillColor(color).text(value, x, y, options);
  const rule = (y: number) => doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.7).strokeColor(LINE).stroke();
  const right = (width: number) => ({ width, align: "right" as const });

  text("Mansello", LEFT, 50, {}, 22, NAVY, true);
  text("INVOICE", 345, 50, right(200), 18, NAVY, true);
  text(property.name, LEFT, 82, { width: 260 }, 10, TEXT, true);
  text(`${property.address}\ninfo@mansello.com`, LEFT, doc.y + 2, { width: 260 });
  const leftEnd = doc.y;
  text(`Invoice number\n${number}`, 345, 82, right(200));
  text(`Date\n${dayText(booking.createdAt, property.timezone)}`, 345, doc.y + 6, right(200));

  let y = Math.max(leftEnd, doc.y) + 18;
  rule(y);
  y += 16;

  text("Billed to", LEFT, y, {}, 9, GREY);
  text(booking.guestName, LEFT, y + 15, { width: 230 }, 11, NAVY, true);
  const contact = [booking.guestAddress, booking.guestEmail, booking.guestPhone].filter(Boolean).join("\n");
  text(contact, LEFT, doc.y + 2, { width: 230 });
  const billedEnd = doc.y;

  text("Stay", 305, y, {}, 9, GREY);
  const stay = [
    `Check-in: ${dayText(booking.checkIn)}, from ${property.checkInTime}`,
    `Check-out: ${dayText(booking.checkOut)}, by ${property.checkOutTime}`,
    `Guests: ${booking.guests}`,
    rooms.length ? `Rooms: ${rooms.map((r) => r.name).join(", ")}` : `Rooms: ${booking.rooms}`,
  ];
  text(stay.join("\n"), 305, y + 15, { width: 240 });

  y = Math.max(billedEnd, doc.y) + 24;
  text("Description", LEFT, y, {}, 9, GREY);
  text("Amount", 345, y, right(200), 9, GREY);
  y += 16;
  rule(y);
  for (const [label, amount] of lineItems(booking, nights)) {
    text(label, LEFT, y + 9, { width: 280 });
    text(money(amount / 100, booking.currency), 345, y + 9, right(200));
    y += 30;
    rule(y);
  }
  text("Total", LEFT, y + 12, {}, 13, NAVY, true);
  text(money(booking.totalPrice, booking.currency), 295, y + 12, right(250), 13, NAVY, true);
  y += 42;

  const paid = booking.status === "paid_offline" ? "Paid directly to Mansello" : "Paid online";
  const charged =
    booking.chargeAmount && booking.chargeCurrency
      ? `. Charged as ${money(booking.chargeAmount, booking.chargeCurrency)}`
      : "";
  text(`${paid}${charged}. Thank you for staying with us.`, LEFT, y, { width: RIGHT - LEFT });

  doc.end();
  return done;
}
