import { z } from "zod";

const bookingFields = z.object({
  propertyId: z.string().uuid(),
  guestName: z.string().min(1),
  guestEmail: z.string().email(),
  guestPhone: z.string().min(1),
  guestIdDocumentType: z.string().optional(),
  guestIdDocumentNumber: z.string().optional(),
  checkIn: z.coerce.date(),
  checkOut: z.coerce.date(),
  guests: z.coerce.number().int().min(1),
  rooms: z.coerce.number().int().min(1).optional(),
  childrenUnder14: z.coerce.number().int().min(0).optional(),
  // Individually-bookable rooms (Dona's Villa) — required by
  // computeBookingPrice for a property that has rooms configured, ignored
  // (must be empty/omitted) for one that doesn't. `rooms` above is derived
  // from this server-side when present, not trusted from the client.
  roomIds: z.array(z.string().uuid()).optional(),
  // A flag only, never a price — see BACKEND_CHANGES_VILLA_TRANSPORT.md §4.
  transportRequested: z.boolean().optional(),
  // Checked and priced by the server (modules/discounts).
  discountCode: z.string().trim().max(40).optional(),
  // Billing address, one part per line.
  guestAddress: z.string().trim().max(500).optional(),
  marketingOptIn: z.boolean().optional(),
});

// Cheap insurance, not a substitute for server-side trust — this is public,
// unauthenticated input, and the frontend already clamps this client-side.
const childrenFit = (body: { childrenUnder14?: number; guests: number }) =>
  body.childrenUnder14 === undefined || body.childrenUnder14 <= body.guests;
const childrenError = { message: "childrenUnder14 cannot exceed guests", path: ["childrenUnder14"] };

export const startBookingSchema = z.object({ body: bookingFields.refine(childrenFit, childrenError) });

export const offlineBookingSchema = z.object({
  body: bookingFields
    .extend({
      totalPriceOverride: z.coerce.number().min(0).optional(),
      // A walk-in guest may not have one; with one, the invoice is emailed.
      guestEmail: z.string().trim().email().or(z.literal("")).optional(),
    })
    .refine(childrenFit, childrenError),
});

export const cancelBookingSchema = z.object({
  body: z.object({
    refundOverride: z.coerce.number().min(0).optional(),
    reason: z.string().optional(),
  }),
});
