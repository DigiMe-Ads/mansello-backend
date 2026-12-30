import { Request, Response } from "express";
import { ApiError } from "@/utils/ApiError";
import * as bookingService from "./service";
import * as paymentService from "@/modules/payments/service";
import { StripeAccountRef } from "@/modules/payments/stripeClients";
import { assertPropertyScope } from "@/middleware/auth";
import { maskEmail } from "@/utils/redact";
import { usesPaymentsLk } from "@/modules/payments/paymentsLk";
import { emailBookingConfirmed } from "./confirmation";
import { hasInvoice, invoiceFileName, renderInvoice } from "./invoice";

// Guest starts checkout: creates a pending_payment hold (occupies the dates
// immediately via the exclusion constraint) and a matching Stripe PaymentIntent.
// Price is always computed server-side from the property's PricingTier —
// never trust a client-supplied amount.
export async function startBooking(req: Request, res: Response) {
  const { booking, property } = await bookingService.createPendingBooking({
    propertyId: req.body.propertyId,
    guestName: req.body.guestName,
    guestEmail: req.body.guestEmail,
    guestPhone: req.body.guestPhone,
    guestIdDocumentType: req.body.guestIdDocumentType,
    guestIdDocumentNumber: req.body.guestIdDocumentNumber,
    checkIn: new Date(req.body.checkIn),
    checkOut: new Date(req.body.checkOut),
    guests: req.body.guests,
    rooms: req.body.rooms ?? 1,
    childrenUnder14: req.body.childrenUnder14,
    roomIds: req.body.roomIds,
    transportRequested: req.body.transportRequested,
    discountCode: req.body.discountCode,
    guestAddress: req.body.guestAddress,
    marketingOptIn: req.body.marketingOptIn,
  });

  // Sri Lanka on Payments.lk (once switched over): a hosted checkout in LKR,
  // and the frontend redirects to checkoutUrl. Everything else: Stripe.
  if (usesPaymentsLk(property.stripeAccountRef)) {
    try {
      const { booking: withCharge, checkoutUrl } = await bookingService.startPaymentsLkCheckout(booking.id);
      return res.status(201).json({ booking: withCharge, checkoutUrl, clientSecret: null });
    } catch (err) {
      await bookingService.releasePendingBooking(booking.id);
      throw err;
    }
  }

  let intent;
  try {
    intent = await paymentService.createPaymentIntent(
      property.stripeAccountRef as StripeAccountRef,
      Number(booking.totalPrice),
      booking.currency,
      { type: "booking", bookingId: booking.id }
    );
  } catch (err) {
    // The hold (booking + AvailabilityBlock) already exists at this point —
    // if we can't hand the guest a clientSecret, free the dates immediately
    // instead of leaving an unpayable hold to expire on its own.
    await bookingService.releasePendingBooking(booking.id);
    throw err;
  }
  await bookingService.attachPaymentIntent(booking.id, intent.id);

  res.status(201).json({ booking, clientSecret: intent.client_secret });
}

// Switches a pending booking to a NOWPayments crypto invoice; the frontend
// redirects to checkoutUrl. Anyone holding the (unguessable) booking id can
// do this — it only changes how the guest's own hold gets paid.
export async function startCryptoCheckout(req: Request, res: Response) {
  const { booking, checkoutUrl } = await bookingService.startCryptoCheckout(req.params.id);
  res.json({ booking: { id: booking.id, status: booking.status, expiresAt: booking.expiresAt }, checkoutUrl });
}

export async function createOfflineBooking(req: Request, res: Response) {
  const booking = await bookingService.createOfflineBooking({
    propertyId: req.body.propertyId,
    guestName: req.body.guestName,
    guestEmail: req.body.guestEmail || null,
    guestAddress: req.body.guestAddress,
    guestPhone: req.body.guestPhone,
    guestIdDocumentType: req.body.guestIdDocumentType,
    guestIdDocumentNumber: req.body.guestIdDocumentNumber,
    checkIn: new Date(req.body.checkIn),
    checkOut: new Date(req.body.checkOut),
    guests: req.body.guests,
    rooms: req.body.rooms ?? 1,
    childrenUnder14: req.body.childrenUnder14,
    roomIds: req.body.roomIds,
    transportRequested: req.body.transportRequested,
    totalPriceOverride: req.body.totalPriceOverride,
  });
  // Sent with the invoice attached. The booking stands whether or not the
  // email goes out; the admin is told which happened.
  const invoiceEmailed = await emailBookingConfirmed(await bookingService.getBooking(booking.id));
  res.status(201).json({ ...booking, invoiceEmailed });
}

// Admin: the booking's invoice as a PDF, built from the booking each time.
export async function getInvoice(req: Request, res: Response) {
  const booking = await bookingService.getBooking(req.params.id);
  if (!booking) throw ApiError.notFound("Booking not found");
  assertPropertyScope(req, booking.propertyId);
  if (!hasInvoice(booking)) throw ApiError.badRequest("Only a confirmed booking has an invoice");
  const pdf = await renderInvoice(booking);
  res
    .type("application/pdf")
    .set("Content-Disposition", `attachment; filename="${invoiceFileName(booking)}"`)
    .set("Cache-Control", "no-store")
    .send(pdf);
}

// Public, unauthenticated — the booking confirmation page and the payment-
// status poll hit it with just the booking id. Returns only what those pages
// render (BACKEND_CHANGES_SECURITY_AUDIT_FRONTEND.md M4): no name, phone, ID
// document, PaymentIntent id or property secrets, and the email masked
// ("c•••@gmail.com") for "a confirmation has been sent to …". Admin callers
// use the scoped list endpoint instead, which returns the full rows.
export async function getBooking(req: Request, res: Response) {
  const booking = await bookingService.getBooking(req.params.id);
  if (!booking) throw ApiError.notFound("Booking not found");
  res.json({
    id: booking.id,
    status: booking.status,
    propertyId: booking.propertyId,
    property: { id: booking.property.id, name: booking.property.name, slug: booking.property.slug },
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    guests: booking.guests,
    rooms: booking.rooms,
    roomIds: booking.roomIds,
    childrenUnder14: booking.childrenUnder14,
    currency: booking.currency,
    accommodationPrice: booking.accommodationPrice,
    cityTax: booking.cityTax,
    transportPrice: booking.transportPrice,
    discountCode: booking.discountCode,
    discountAmount: booking.discountAmount,
    totalPrice: booking.totalPrice,
    // The exact amount the card is charged (LKR for Payments.lk), when it
    // differs from totalPrice's currency.
    chargeAmount: booking.chargeAmount,
    chargeCurrency: booking.chargeCurrency,
    expiresAt: booking.expiresAt,
    createdAt: booking.createdAt,
    guestEmail: booking.guestEmail ? maskEmail(booking.guestEmail) : null,
  });
}

export async function listBookings(req: Request, res: Response) {
  const { status } = req.query as { status?: string };
  res.json(await bookingService.listBookingsForProperty(req.params.propertyId, status));
}

// Guards, refund maths and the Stripe refund itself live in
// bookingService.cancelBooking. A failed Stripe refund doesn't fail the
// request (the booking IS cancelled) — it comes back as `refundError` on the
// booking so the admin can see money is still owed.
export async function cancelBooking(req: Request, res: Response) {
  const booking = await bookingService.getBooking(req.params.id);
  if (!booking) throw ApiError.notFound("Booking not found");
  assertPropertyScope(req, booking.propertyId);
  res.json(await bookingService.cancelBooking(booking.id, req.body.refundOverride, req.body.reason));
}
