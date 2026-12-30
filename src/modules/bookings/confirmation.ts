import { sendBookingConfirmation, sendLatePaymentRefund } from "@/modules/notifications/email";
import type { getBooking } from "./service";
import { dayText, invoiceFileName, invoiceNumber, money, renderInvoice } from "./invoice";

// Booking emails, shared by every payment webhook and by offline bookings.
// An email failure must not fail the webhook: Stripe would retry, the retry
// would find the booking already confirmed, and the email would never be sent
// at all (BACKEND_SECURITY_AUDIT.md M3). Logged for follow-up instead.
type BookingForEmail = Awaited<ReturnType<typeof getBooking>>;

/** Confirms the booking to the guest with the invoice attached. Returns whether it was sent. */
export async function emailBookingConfirmed(booking: BookingForEmail): Promise<boolean> {
  if (!booking?.guestEmail) return false;
  try {
    // A guest without a PDF is better off than one without a confirmation.
    const invoice = await renderInvoice(booking).catch((err) => {
      console.error(`Invoice failed for booking ${booking.id}:`, err);
      return null;
    });
    const { property } = booking;
    return await sendBookingConfirmation(
      booking.guestEmail,
      {
        reference: invoiceNumber(booking),
        guestName: booking.guestName,
        propertyName: property.name,
        address: property.address,
        checkIn: `${dayText(booking.checkIn)}, from ${property.checkInTime}`,
        checkOut: `${dayText(booking.checkOut)}, by ${property.checkOutTime}`,
        guests: String(booking.guests),
        total: money(booking.totalPrice, booking.currency),
      },
      invoice ? { filename: invoiceFileName(booking), content: invoice } : undefined
    );
  } catch (err) {
    console.error(`Booking confirmation email failed for booking ${booking.id}:`, err);
    return false;
  }
}

export async function emailLatePaymentRefund(booking: BookingForEmail) {
  if (!booking?.guestEmail) return;
  try {
    await sendLatePaymentRefund(
      booking.guestEmail,
      booking.guestName,
      booking.property.name,
      booking.checkIn.toISOString().slice(0, 10),
      booking.checkOut.toISOString().slice(0, 10)
    );
  } catch (err) {
    console.error(`Late-payment refund email failed for booking ${booking.id}:`, err);
  }
}
