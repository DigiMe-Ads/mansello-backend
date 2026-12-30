import { resolveDiscount } from "@/modules/discounts/service";
import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { env } from "@/config/env";
import { ApiError } from "@/utils/ApiError";
import { cancelPaymentIntentQuietly, refundPaymentIntent } from "@/modules/payments/service";
import { StripeAccountRef } from "@/modules/payments/stripeClients";
import { createCheckout, lkrCharge, toCents } from "@/modules/payments/paymentsLk";
import { startLkRefund } from "@/modules/payments/lkRefunds";
import { createInvoice, type IpnPayload } from "@/modules/payments/nowPayments";
import { alertAdmin } from "@/modules/notifications/email";

function isExclusionViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // P2010 = raw query failed; message carries the underlying Postgres error.
    return err.message.includes("23P01") || err.message.toLowerCase().includes("exclusion");
  }
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    return err.message.includes("23P01") || err.message.toLowerCase().includes("exclusion");
  }
  return false;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Property.cityTaxBands shape — the Bologna municipal tourist tax (imposta
// di soggiorno), banded by the room's underlying price per person per
// night (not what any one guest is actually charged, which can differ once
// discounts etc. exist). `maxPricePerPersonPerNight: null` marks the top,
// unbounded band.
export interface CityTaxBand {
  minPricePerPersonPerNight: number;
  maxPricePerPersonPerNight: number | null;
  ratePerPersonPerNight: number;
}

// Guests under cityTaxExemptAgeUnder pay nothing. Computed per night now
// (BACKEND_CHANGES_PRICING_DISCOUNTS_SHIPPING.md §1) since a RateOverride
// can make the underlying rate vary night to night — the caller sums this
// across nights and stops calling it once cityTaxMaxNights of the stay have
// been taxed (the room price itself is unaffected by that cap, only the tax
// stops). `nightPrice` is the resolved, post-RateOverride, pre-discount
// price for that one night — tax bands off the underlying rate, not what
// the guest actually ends up charged after a promotional discount, same
// reasoning already applied to totalPriceOverride in createOfflineBooking
// below.
function computeCityTaxForNight(
  property: { cityTaxEnabled: boolean; cityTaxExemptAgeUnder: number; cityTaxBands: unknown },
  nightPrice: number,
  guests: number,
  childrenUnder14: number
): number {
  if (!property.cityTaxEnabled) return 0;

  const taxableGuests = Math.max(0, guests - Math.min(childrenUnder14, guests));
  const pricePerPersonPerNight = nightPrice / guests;

  const bands = property.cityTaxBands as CityTaxBand[];
  const band = bands.find(
    (b) =>
      pricePerPersonPerNight >= b.minPricePerPersonPerNight &&
      (b.maxPricePerPersonPerNight === null || pricePerPersonPerNight <= b.maxPricePerPersonPerNight)
  );

  return band ? taxableGuests * band.ratePerPersonPerNight : 0;
}

function nightlyDates(checkIn: Date, nights: number): Date[] {
  const dates: Date[] = [];
  for (let i = 0; i < nights; i++) dates.push(new Date(checkIn.getTime() + i * MS_PER_DAY));
  return dates;
}

// RateOverride.endDate is inclusive (admin picks a range like a normal date
// field), unlike AvailabilityBlock's half-open [start, end) convention.
function coversDate(start: Date, end: Date, date: Date): boolean {
  return start.getTime() <= date.getTime() && date.getTime() <= end.getTime();
}

type RateOverrideRow = Awaited<ReturnType<typeof prisma.rateOverride.findMany>>[number];

function resolveRoomNightlyPrice(room: { id: string; pricePerNight: Prisma.Decimal }, overrides: RateOverrideRow[], date: Date): number {
  const match = overrides.find((o) => o.roomId === room.id && coversDate(o.startDate, o.endDate, date));
  return match ? Number(match.pricePerNight) : Number(room.pricePerNight);
}

function resolveTierNightlyPrice(
  guestCount: number,
  rooms: number,
  basePricePerNight: number,
  overrides: RateOverrideRow[],
  date: Date
): number {
  const match = overrides.find(
    (o) => o.guestCount === guestCount && o.rooms === rooms && coversDate(o.startDate, o.endDate, date)
  );
  return match ? Number(match.pricePerNight) : basePricePerNight;
}

// Highest matching active offer's % for this one night — offers don't
// stack (BACKEND_CHANGES_PRICING_DISCOUNTS_SHIPPING.md §2). An offer with
// no date range (or only one of startDate/endDate set — shouldn't happen
// given they're set/cleared together, but treated the same defensively as
// "no limit" rather than never matching) covers every night.
function resolveNightlyDiscountPercent(
  offers: { discountPercent: number; startDate: Date | null; endDate: Date | null }[],
  date: Date
): number {
  let highest = 0;
  for (const offer of offers) {
    const covers = !offer.startDate || !offer.endDate ? true : coversDate(offer.startDate, offer.endDate, date);
    if (covers && offer.discountPercent > highest) highest = offer.discountPercent;
  }
  return highest;
}

// The price a guest pays is never taken from the request. For a property
// with zero rooms configured (The Nest Bologna), it's looked up from
// PricingTier (guestCount x rooms) exactly as before — every room-related
// branch below no-ops for that property. For a property with rooms
// configured (Dona's Villa), roomIds is required and the price is the sum
// of the selected rooms' own pricePerNight — see
// BACKEND_CHANGES_SRI_LANKA_ROOMS.md. Either way this also validates guest
// count / minNights / (room count or room selection) against the
// property's actual configuration, same as how marketplace orders snapshot
// productPrice from the DB rather than trust the client.
export async function computeBookingPrice(
  propertyId: string,
  checkIn: Date,
  checkOut: Date,
  guests: number,
  rooms: number,
  childrenUnder14 = 0,
  roomIds?: string[],
  transportRequested = false
) {
  const property = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!property) throw ApiError.notFound("Property not found");

  const nights = Math.round((checkOut.getTime() - checkIn.getTime()) / MS_PER_DAY);
  if (nights < 1) throw ApiError.badRequest("checkOut must be after checkIn");
  if (nights < property.minNights) {
    throw ApiError.badRequest(`This property requires a minimum stay of ${property.minNights} night(s)`);
  }
  if (guests < 1 || guests > property.maxGuests) {
    throw ApiError.badRequest(`Guest count must be between 1 and ${property.maxGuests} for this property`);
  }

  // Enforces the property's cleaning/turnover gap between stays. This is an
  // application-level check only — unlike the exact-overlap case (which the
  // DB exclusion constraints guarantee even under concurrency), there's no
  // per-property-configurable buffer expressible in those constraints, so two
  // requests racing for buffer-adjacent dates at the same instant is a
  // theoretical residual risk, same class as the Airbnb sync-lag risk in
  // BACKEND_PLAN.md §4. Low-stakes enough not to warrant a locking scheme.
  // Applies at the whole-property level regardless of rooms — unaffected by
  // any of the room logic below.
  //
  // Half-open throughout ([startDate, endDate), endDate = checkout day):
  // with no buffer, checking out on another stay's check-in day (or in on
  // its checkout day) is NOT a conflict. A real overlap gets the plain
  // "unavailable" message; only a stay that's merely too close blames the
  // buffer, so the client can tell the setting is the reason.
  if (property.turnoverBufferDays > 0) {
    const bufferMs = property.turnoverBufferDays * MS_PER_DAY;
    const nearby = await prisma.availabilityBlock.findMany({
      where: {
        propertyId,
        status: "active",
        startDate: { lt: new Date(checkOut.getTime() + bufferMs) },
        endDate: { gt: new Date(checkIn.getTime() - bufferMs) },
      },
    });
    if (nearby.some((b) => b.startDate < checkOut && b.endDate > checkIn)) {
      throw ApiError.conflict("These dates are no longer available for this property.");
    }
    if (nearby.length > 0) {
      const days = property.turnoverBufferDays;
      throw ApiError.conflict(
        `These dates are too close to another booking (${days}-day cleaning buffer required).`
      );
    }
  }

  const activeRoomCount = await prisma.room.count({ where: { propertyId, active: true } });
  const nightDates = nightlyDates(checkIn, nights);

  let selectedRooms: Awaited<ReturnType<typeof prisma.room.findMany>> = [];
  let nightlyBasePrices: number[]; // post-RateOverride, pre-discount — one entry per night

  if (activeRoomCount > 0) {
    // Room-booking property — roomIds is how the guest picks, not a count.
    if (!roomIds || roomIds.length === 0) {
      throw ApiError.badRequest("This property books by individual room — select at least one room");
    }
    selectedRooms = await prisma.room.findMany({
      where: { id: { in: roomIds }, propertyId, active: true },
    });
    // Catches an unknown id, a room belonging to a different property, an
    // inactive (retired) room, or a duplicate id in the array all at once —
    // any of those means the count of matched rows won't equal the count asked for.
    if (selectedRooms.length !== roomIds.length) {
      throw ApiError.badRequest("One or more selected rooms are invalid for this property");
    }
    const totalCapacity = selectedRooms.reduce((sum, r) => sum + r.capacity, 0);
    if (totalCapacity < guests) {
      throw ApiError.badRequest(
        `The selected room(s) sleep ${totalCapacity} — select more rooms for a party of ${guests}`
      );
    }

    // Broad overlap fetch (one query for the whole stay) — exact per-night
    // matching happens in memory via resolveRoomNightlyPrice below.
    const roomOverrides = await prisma.rateOverride.findMany({
      where: {
        propertyId,
        roomId: { in: selectedRooms.map((r) => r.id) },
        startDate: { lte: checkOut },
        endDate: { gte: checkIn },
      },
    });
    nightlyBasePrices = nightDates.map((date) =>
      selectedRooms.reduce((sum, room) => sum + resolveRoomNightlyPrice(room, roomOverrides, date), 0)
    );
  } else {
    // Non-room property — unchanged PricingTier lookup, now with per-night overrides.
    if (roomIds && roomIds.length > 0) {
      throw ApiError.badRequest("This property doesn't book by individual room");
    }
    const tier = await prisma.pricingTier.findUnique({
      where: { propertyId_guestCount_rooms: { propertyId, guestCount: guests, rooms } },
    });
    if (!tier) {
      throw ApiError.badRequest(`No price is configured for ${guests} guest(s) in ${rooms} room(s) at this property`);
    }
    const basePricePerNight = Number(tier.pricePerNight);

    const tierOverrides = await prisma.rateOverride.findMany({
      where: {
        propertyId,
        guestCount: guests,
        rooms,
        startDate: { lte: checkOut },
        endDate: { gte: checkIn },
      },
    });
    nightlyBasePrices = nightDates.map((date) =>
      resolveTierNightlyPrice(guests, rooms, basePricePerNight, tierOverrides, date)
    );
  }

  // Date-scoped discounts (BACKEND_CHANGES_PRICING_DISCOUNTS_SHIPPING.md
  // §2) — resolved per night, on top of whatever RateOverride already
  // applied for that night.
  const activeOffers = await prisma.offer.findMany({ where: { propertyId, active: true } });

  let accommodationPrice = 0;
  let cityTax = 0;
  for (let i = 0; i < nights; i++) {
    const nightBasePrice = nightlyBasePrices[i]; // post-override, pre-discount — the "underlying rate"
    const discountPercent = resolveNightlyDiscountPercent(activeOffers, nightDates[i]);
    accommodationPrice += nightBasePrice * (1 - discountPercent / 100);

    // City tax bands off the underlying rate (post-override), not what the
    // guest actually ends up charged after a discount — same reasoning as
    // totalPriceOverride's cityTax handling in createOfflineBooking below —
    // and only for the first cityTaxMaxNights of the stay.
    if (i < property.cityTaxMaxNights) {
      cityTax += computeCityTaxForNight(property, nightBasePrice, guests, childrenUnder14);
    }
  }
  const pricePerNight = nights > 0 ? accommodationPrice / nights : 0; // average actually-charged nightly rate, informational

  // Priced airport transfer — flat, charged once per booking regardless of
  // nights (unlike accommodationPrice/cityTax, which are summed per night
  // above). See BACKEND_CHANGES_VILLA_TRANSPORT.md §4. Silently prices to 0
  // rather than erroring when transportRequested is true but nothing
  // matches (property doesn't offer it, or no active rate for this exact
  // guest count) — an optional extra should never fail a booking; the
  // frontend already hides the checkbox/price when there's no rate, so
  // reaching this state means stale data or a crafted request, not a
  // legitimate guest flow.
  let transportPrice = 0;
  if (transportRequested && property.transportEnabled) {
    const rate = await prisma.transportRate.findUnique({
      where: { propertyId_guestCount: { propertyId, guestCount: guests } },
    });
    if (rate?.active) transportPrice = Number(rate.price);
  }

  return {
    property,
    nights,
    pricePerNight,
    accommodationPrice,
    cityTax,
    transportPrice,
    totalPrice: accommodationPrice + cityTax + transportPrice, // <- what actually gets charged
    currency: property.currency,
    rooms: selectedRooms, // empty for a non-room booking
  };
}

export interface CreatePendingBookingInput {
  propertyId: string;
  guestName: string;
  guestEmail: string | null;
  guestAddress?: string;
  marketingOptIn?: boolean;
  guestPhone: string;
  guestIdDocumentType?: string;
  guestIdDocumentNumber?: string;
  checkIn: Date;
  checkOut: Date;
  guests: number;
  rooms: number;
  childrenUnder14?: number;
  roomIds?: string[];
  transportRequested?: boolean;
  // Public checkout only — an offline booking has totalPriceOverride instead.
  discountCode?: string;
}

// Creates the AvailabilityBlock row(s) for a booking inside its transaction
// — one whole-property block (roomId null) for a non-room booking, exactly
// as before, or one block per reserved room for a room-booking (still one
// row per room for admin visibility, even though whole-villa locking below
// means any one of them blocks the entire property).
//
// Whole-villa locking (BACKEND_CHANGES_PRICING_DISCOUNTS_SHIPPING.md §3,
// supersedes the independent-per-room-availability design
// BACKEND_CHANGES_SRI_LANKA_ROOMS.md originally shipped): only one party
// occupies the property at a time, so this booking's block(s) must not
// overlap ANY other active block for the property, regardless of room.
// Two DIFFERENT bookings conflicting is caught by the DB exclusion
// constraint on INSERT (bookingId <>, see SUPABASE_SETUP.md) via the outer
// try/catch in each caller below — that constraint is specifically built to
// exempt this booking's own several per-room blocks (same bookingId) from
// conflicting with EACH OTHER while still catching every other booking.
// The one case it can't express — an existing manual/Airbnb block
// (bookingId IS NULL) — is checked explicitly here, via the same tx client
// so it sees anything already written earlier in this same transaction.
// Narrow, low-frequency residual race (manual/Airbnb writes are infrequent
// admin/import actions, not high-concurrency guest-facing ones) — same
// accepted-risk class as the turnoverBufferDays check above.
async function createBookingAvailabilityBlocks(
  tx: Prisma.TransactionClient,
  propertyId: string,
  bookingId: string,
  checkIn: Date,
  checkOut: Date,
  rooms: { id: string }[]
) {
  const nonBookingBlock = await tx.availabilityBlock.findFirst({
    where: {
      propertyId,
      bookingId: null,
      status: "active",
      startDate: { lt: checkOut },
      endDate: { gt: checkIn },
    },
  });
  if (nonBookingBlock) {
    throw ApiError.conflict("These dates are no longer available for this property.");
  }

  if (rooms.length === 0) {
    await tx.availabilityBlock.create({
      data: {
        propertyId,
        startDate: checkIn,
        endDate: checkOut,
        source: "direct",
        status: "active",
        bookingId,
      },
    });
    return;
  }

  for (const room of rooms) {
    await tx.availabilityBlock.create({
      data: {
        propertyId,
        roomId: room.id,
        startDate: checkIn,
        endDate: checkOut,
        source: "direct",
        status: "active",
        bookingId,
      },
    });
  }
}

// Guest-facing limits (BACKEND_SECURITY_AUDIT.md H4), applied to the public
// checkout only — an admin's offline booking may legitimately record a past
// stay or a long let. Keep MAX_STAY_NIGHTS in sync with the frontend's
// MAX_STAY_NIGHTS (src/lib/availability.ts).
export const MAX_STAY_NIGHTS = 60;
export const MAX_ADVANCE_MONTHS = 18;

// "Today" as a YYYY-MM-DD calendar date in the property's own timezone.
function todayIn(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function assertPublicBookingWindow(propertyId: string, checkIn: Date, checkOut: Date) {
  const property = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!property) throw ApiError.notFound("Property not found");

  const nights = Math.round((checkOut.getTime() - checkIn.getTime()) / MS_PER_DAY);
  if (nights > MAX_STAY_NIGHTS) {
    throw ApiError.badRequest(
      `Maximum stay is ${MAX_STAY_NIGHTS} nights — please contact us for longer stays`
    );
  }

  const today = todayIn(property.timezone);
  if (checkIn.toISOString().slice(0, 10) < today) {
    throw ApiError.badRequest("Check-in can't be in the past");
  }

  const [y, m, d] = today.split("-").map(Number);
  const horizon = new Date(Date.UTC(y, m - 1 + MAX_ADVANCE_MONTHS, d));
  if (checkIn > horizon) {
    throw ApiError.badRequest(`Bookings open up to ${MAX_ADVANCE_MONTHS} months ahead`);
  }
}

export async function createPendingBooking(input: CreatePendingBookingInput) {
  await assertPublicBookingWindow(input.propertyId, input.checkIn, input.checkOut);
  const priced = await computeBookingPrice(
    input.propertyId,
    input.checkIn,
    input.checkOut,
    input.guests,
    input.rooms,
    input.childrenUnder14,
    input.roomIds,
    input.transportRequested
  );
  // Off the accommodation only: city tax is owed in full to the comune, and
  // the transfer is a separate service.
  const discount = input.discountCode
    ? await resolveDiscount(
        input.discountCode,
        priced.property.slug === "the-nest-bologna" ? "italy" : "sri_lanka",
        priced.accommodationPrice
      )
    : null;
  const discountAmount = discount?.amount ?? 0;
  const expiresAt = new Date(Date.now() + env.bookingHoldMinutes * 60_000);
  const roomIds = priced.rooms.map((r) => r.id);

  try {
    const booking = await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.create({
        data: {
          propertyId: input.propertyId,
          guestName: input.guestName,
          guestEmail: input.guestEmail,
          guestPhone: input.guestPhone,
          guestAddress: input.guestAddress || null,
          marketingOptIn: input.marketingOptIn ?? false,
          guestIdDocumentType: input.guestIdDocumentType,
          guestIdDocumentNumber: input.guestIdDocumentNumber,
          checkIn: input.checkIn,
          checkOut: input.checkOut,
          guests: input.guests,
          rooms: roomIds.length > 0 ? roomIds.length : input.rooms,
          roomIds,
          accommodationPrice: priced.accommodationPrice,
          cityTax: priced.cityTax,
          transportPrice: priced.transportPrice,
          childrenUnder14: input.childrenUnder14 ?? 0,
          discountCode: discount?.code ?? null,
          discountAmount,
          totalPrice: priced.totalPrice - discountAmount,
          currency: priced.currency,
          status: "pending_payment",
          expiresAt,
        },
      });

      await createBookingAvailabilityBlocks(
        tx,
        input.propertyId,
        booking.id,
        input.checkIn,
        input.checkOut,
        priced.rooms
      );

      return booking;
    });

    return { booking, property: priced.property };
  } catch (err) {
    if (isExclusionViolation(err)) {
      throw ApiError.conflict("These dates are no longer available for this property.");
    }
    throw err;
  }
}

// Admin: manual/offline booking (phone or walk-in guest), no Stripe involved.
// totalPriceOverride lets an admin honor a negotiated/special rate instead of
// the standard pricing-tier price — same pattern as cancelBooking's
// refundOverride below.
export async function createOfflineBooking(
  input: CreatePendingBookingInput & { totalPriceOverride?: number }
) {
  const priced = await computeBookingPrice(
    input.propertyId,
    input.checkIn,
    input.checkOut,
    input.guests,
    input.rooms,
    input.childrenUnder14,
    input.roomIds,
    input.transportRequested
  );
  const roomIds = priced.rooms.map((r) => r.id);

  // totalPriceOverride has always meant "this exact figure is what gets
  // charged" — preserved here rather than adding cityTax on top of it (which
  // would silently charge more than the number an admin typed in). City tax
  // is still computed from the standard tier rate per the comune's rule
  // (banded on the underlying price, not the actual charge — see
  // BACKEND_CHANGES_CITY_TAX.md), and backed out of the override so
  // accommodationPrice + cityTax + transportPrice still equals totalPrice;
  // clamped at 0 for the pathological case of an override smaller than tax
  // + transport alone. transportPrice gets the same treatment as cityTax
  // here (not cityTax's own reasoning specifically — see
  // BACKEND_CHANGES_VILLA_TRANSPORT.md, which doesn't address offline
  // bookings directly): totalPriceOverride is the admin's final negotiated
  // number, so every pass-through/add-on component is backed out of it the
  // same way, keeping one consistent invariant instead of two different
  // ones for cityTax vs. transportPrice.
  const totalPrice = input.totalPriceOverride ?? priced.totalPrice;
  const cityTax = priced.cityTax;
  const transportPrice = priced.transportPrice;
  const accommodationPrice = input.totalPriceOverride === undefined
    ? priced.accommodationPrice
    : Math.max(0, totalPrice - cityTax - transportPrice);

  try {
    return await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.create({
        data: {
          propertyId: input.propertyId,
          guestName: input.guestName,
          guestEmail: input.guestEmail,
          guestPhone: input.guestPhone,
          guestAddress: input.guestAddress || null,
          marketingOptIn: input.marketingOptIn ?? false,
          guestIdDocumentType: input.guestIdDocumentType,
          guestIdDocumentNumber: input.guestIdDocumentNumber,
          checkIn: input.checkIn,
          checkOut: input.checkOut,
          guests: input.guests,
          rooms: roomIds.length > 0 ? roomIds.length : input.rooms,
          roomIds,
          accommodationPrice,
          cityTax,
          transportPrice,
          childrenUnder14: input.childrenUnder14 ?? 0,
          totalPrice,
          currency: priced.currency,
          status: "paid_offline",
        },
      });

      await createBookingAvailabilityBlocks(
        tx,
        input.propertyId,
        booking.id,
        input.checkIn,
        input.checkOut,
        priced.rooms
      );

      return booking;
    });
  } catch (err) {
    if (isExclusionViolation(err)) {
      throw ApiError.conflict("These dates are no longer available for this property.");
    }
    throw err;
  }
}

export function attachPaymentIntent(bookingId: string, stripePaymentIntentId: string) {
  return prisma.booking.update({ where: { id: bookingId }, data: { stripePaymentIntentId } });
}

export async function confirmBooking(stripePaymentIntentId: string) {
  const result = await prisma.booking.updateMany({
    where: { stripePaymentIntentId, status: "pending_payment" },
    data: { status: "confirmed" },
  });
  return result;
}

export function getBooking(id: string) {
  return prisma.booking.findUnique({ where: { id }, include: { property: true } });
}

export function getBookingByPaymentIntent(stripePaymentIntentId: string) {
  return prisma.booking.findFirst({ where: { stripePaymentIntentId }, include: { property: true } });
}

// Called when something after the hold was created fails before the guest
// ever received a clientSecret (e.g. Stripe PaymentIntent creation errors) —
// without this, the hold would just sit there un-payable until the
// booking-expiry cron eventually cleans it up, blocking those dates for
// nothing in the meantime. Scoped to pending_payment so it can't clobber a
// booking that raced to confirmed/cancelled in between.
//
// Also used by the Payments.lk cancel link and checkout.expired, which can
// arrive for a booking that has since been paid (guest paid, then pressed
// Back) — so the dates are released only if the booking itself was still
// pending and is cancelled here. Returns whether it was.
export async function releasePendingBooking(bookingId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const released = await tx.booking.updateMany({
      where: { id: bookingId, status: "pending_payment" },
      data: { status: "cancelled", cancelledAt: new Date() },
    });
    if (released.count === 0) return false;
    await tx.availabilityBlock.updateMany({
      where: { bookingId, status: "active" },
      data: { status: "cancelled" },
    });
    return true;
  });
}

export function listBookingsForProperty(propertyId: string, status?: string) {
  return prisma.booking.findMany({
    where: { propertyId, ...(status ? { status: status as never } : {}) },
    orderBy: { checkIn: "asc" },
  });
}

// Cancels an expired pending_payment hold and frees the dates. Called by the
// booking-expiry job (src/jobs/bookingExpiry.ts) on a schedule.
//
// Also cancels each hold's PaymentIntent, so a guest who comes back after the
// hold expired can't be charged for dates that may already be resold
// (BACKEND_SECURITY_AUDIT.md H2). If the payment raced in first, the cancel
// fails harmlessly and the webhook's late-payment backstop takes over.
export async function expireStalePendingBookings() {
  const stale = await prisma.booking.findMany({
    where: { status: "pending_payment", expiresAt: { lt: new Date() } },
    include: { property: { select: { stripeAccountRef: true } } },
  });

  for (const booking of stale) {
    await prisma.$transaction([
      prisma.booking.update({ where: { id: booking.id }, data: { status: "cancelled", cancelledAt: new Date() } }),
      prisma.availabilityBlock.updateMany({ where: { bookingId: booking.id }, data: { status: "cancelled" } }),
    ]);
    if (booking.stripePaymentIntentId) {
      await cancelPaymentIntentQuietly(
        booking.property.stripeAccountRef as StripeAccountRef,
        booking.stripePaymentIntentId
      );
    }
  }

  return stale.length;
}

// Webhook backstop (H2): a payment succeeded for a booking that is no longer
// pending — normally its hold expired first. If its dates are still free,
// reinstate it as confirmed; otherwise refund the full amount. Returns what
// happened so the webhook can email the guest accordingly.
export type LatePaymentOutcome = "reinstated" | "refunded" | "refund_failed" | "nothing_to_do";

export async function handleLateBookingPayment(stripePaymentIntentId: string): Promise<LatePaymentOutcome> {
  const booking = await prisma.booking.findFirst({
    where: { stripePaymentIntentId },
    include: { property: true },
  });
  return booking ? handleLatePayment(booking) : "nothing_to_do";
}

type BookingWithProperty = NonNullable<Awaited<ReturnType<typeof getBooking>>>;

async function handleLatePayment(booking: BookingWithProperty): Promise<LatePaymentOutcome> {
  if (booking.status !== "cancelled" || booking.stripeRefundId || booking.refundStatus) return "nothing_to_do";

  const rooms = booking.roomIds.map((id) => ({ id }));
  try {
    const reinstated = await prisma.$transaction(async (tx) => {
      const flipped = await tx.booking.updateMany({
        where: { id: booking.id, status: "cancelled" },
        data: { status: "confirmed", cancelledAt: null, expiresAt: null },
      });
      // A concurrent delivery of the same webhook already handled it.
      if (flipped.count === 0) return false;
      await createBookingAvailabilityBlocks(
        tx,
        booking.propertyId,
        booking.id,
        booking.checkIn,
        booking.checkOut,
        rooms
      );
      return true;
    });
    return reinstated ? "reinstated" : "nothing_to_do";
  } catch (err) {
    if (!(err instanceof ApiError) && !isExclusionViolation(err)) throw err;
  }

  // Dates taken in the meantime — give the money back, through whichever
  // processor took it.
  const amount = Number(booking.totalPrice);
  const refundReason = "Payment arrived after the hold expired and the dates were no longer available";
  if (booking.paymentProvider === "nowpayments") {
    await recordManualCryptoRefund("booking", booking.id, amount, booking.currency, refundReason);
    return "refunded";
  }
  if (booking.paymentProvider === "payments_lk") {
    await prisma.booking.update({ where: { id: booking.id }, data: { refundAmount: amount, refundReason } });
    // Requested now; a request made before the payment settles fails and is
    // retried by the daily refund job, so the guest is told it's under way.
    await startLkRefund("booking", booking.id, refundReason);
    return "refunded";
  }
  try {
    const refund = await refundPaymentIntent(
      booking.property.stripeAccountRef as StripeAccountRef,
      booking.stripePaymentIntentId!,
      amount,
      `late-payment-refund-booking-${booking.id}`
    );
    await prisma.booking.update({
      where: { id: booking.id },
      data: { refundAmount: amount, refundReason, stripeRefundId: refund?.id ?? null, refundStatus: "succeeded", refundError: null },
    });
    return "refunded";
  } catch (err) {
    await prisma.booking.update({
      where: { id: booking.id },
      data: { refundStatus: "failed", refundError: (err as Error).message },
    });
    console.error(`Late-payment refund failed for booking ${booking.id}:`, err);
    return "refund_failed";
  }
}

// --- Payments.lk (Sri Lanka) --------------------------------------------------
// BACKEND_CHANGES_VARIANTS_CALENDAR_PAYMENTS_LK.md §3.

// Converts the server-computed USD total to LKR at today's rate, stores the
// exact charge on the booking, and opens a hosted checkout for it. The
// caller releases the hold if this throws.
export async function startPaymentsLkCheckout(bookingId: string) {
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { property: true } });
  const charge = await lkrCharge(Number(booking.totalPrice));
  await prisma.booking.update({
    where: { id: bookingId },
    data: { paymentProvider: "payments_lk", ...charge },
  });

  const checkIn = booking.checkIn.toISOString().slice(0, 10);
  const checkOut = booking.checkOut.toISOString().slice(0, 10);
  const nights = Math.round((booking.checkOut.getTime() - booking.checkIn.getTime()) / MS_PER_DAY);
  const checkout = await createCheckout({
    kind: "booking",
    id: bookingId,
    amountCents: toCents(charge.chargeAmount),
    description: `${booking.property.name}, ${checkIn} to ${checkOut} (${nights} night${nights === 1 ? "" : "s"})`,
    successUrl: `${env.publicSiteUrl}/sri-lanka/booking/confirmation?bookingId=${bookingId}`,
  });

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: { paymentsLkCheckoutId: checkout.id },
  });
  return { booking: updated, checkoutUrl: checkout.url };
}

// payment.succeeded for a booking (amount already checked by the webhook).
// Records the payment, then confirms a pending booking — or, when the hold
// had already lapsed, reinstates it if the dates are still free and refunds
// it otherwise. Safe to run twice.
export async function confirmPaymentsLkBooking(
  bookingId: string,
  paymentId: string
): Promise<"confirmed" | LatePaymentOutcome> {
  await prisma.booking.updateMany({ where: { id: bookingId, paymentsLkPaymentId: null }, data: { paymentsLkPaymentId: paymentId } });
  const confirmed = await prisma.booking.updateMany({
    where: { id: bookingId, status: "pending_payment" },
    data: { status: "confirmed" },
  });
  if (confirmed.count === 1) return "confirmed";
  const booking = await getBooking(bookingId);
  return booking ? handleLatePayment(booking) : "nothing_to_do";
}

// Default policy from BACKEND_PLAN.md §9, overridable per property later.
// Deliberate decision (BACKEND_CHANGES_CITY_TAX.md §4): this runs off
// totalPrice, which now includes cityTax, so a full/partial refund refunds
// the tax portion too rather than carving it out. Treated as correct rather
// than an accidental side effect — the guest never stayed, so the tax was
// never actually owed to the comune either.
export function computeRefundAmount(totalPrice: number, checkIn: Date, now = new Date()) {
  const msPerDay = 24 * 60 * 60 * 1000;
  const daysUntilCheckIn = (checkIn.getTime() - now.getTime()) / msPerDay;

  if (daysUntilCheckIn >= 7) return totalPrice;
  if (daysUntilCheckIn >= 3) return totalPrice * 0.5;
  return 0;
}

const CANCELLABLE_STATUSES = ["pending_payment", "confirmed", "paid_offline"] as const;

// Admin cancellation (BACKEND_SECURITY_AUDIT.md H3):
// - Only a live booking can be cancelled — never twice (which used to refund
//   twice), never a completed stay.
// - A pending_payment hold was never paid: nothing is refunded, its
//   PaymentIntent is cancelled instead.
// - The refund can't exceed what was paid. paid_offline has no Stripe
//   payment, so its refundAmount is recorded for the admin to pay back by hand.
// - The status flip is conditional (updateMany on the old status), so two
//   concurrent cancels can't both proceed to the refund.
// - The Stripe refund runs after the DB commit and its outcome is stored
//   (stripeRefundId, or refundError if it failed) instead of failing the
//   whole request after the booking is already cancelled.
export async function cancelBooking(bookingId: string, refundOverride?: number, reason?: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: { property: true } });
  if (!booking) throw ApiError.notFound("Booking not found");
  if (!(CANCELLABLE_STATUSES as readonly string[]).includes(booking.status)) {
    throw ApiError.badRequest(`This booking is already ${booking.status.replace("_", " ")} and can't be cancelled`);
  }

  const paid = booking.status === "pending_payment" ? 0 : Number(booking.totalPrice);
  if (refundOverride !== undefined && refundOverride > paid) {
    throw ApiError.badRequest(`The refund can't be more than the ${paid.toFixed(2)} ${booking.currency.toUpperCase()} paid`);
  }
  const refundAmount =
    booking.status === "pending_payment"
      ? 0
      : refundOverride ?? computeRefundAmount(paid, booking.checkIn);

  const [flipped] = await prisma.$transaction([
    prisma.booking.updateMany({
      where: { id: bookingId, status: booking.status },
      data: { status: "cancelled", cancelledAt: new Date(), refundAmount, refundReason: reason },
    }),
    prisma.availabilityBlock.updateMany({ where: { bookingId }, data: { status: "cancelled" } }),
  ]);
  if (flipped.count === 0) throw ApiError.conflict("This booking was changed by someone else — reload and try again");

  // Branch on the provider stored on the booking, never on the current
  // SRI_LANKA_PAYMENT_PROVIDER switch — a Stripe booking made before the
  // cutover still refunds through Stripe.
  const accountRef = booking.property.stripeAccountRef as StripeAccountRef;
  if (booking.paymentProvider === "nowpayments") {
    // Crypto can't be refunded automatically — record what's owed and tell
    // the admin. A still-open invoice that gets paid later is caught by the
    // IPN handler (the booking is no longer pending) and flagged the same way.
    if (booking.status === "confirmed" && refundAmount > 0) {
      await recordManualCryptoRefund("booking", bookingId, refundAmount, booking.currency, reason ?? "Booking cancelled");
    }
  } else if (booking.paymentProvider === "payments_lk") {
    // A pending checkout can't be cancelled at Payments.lk; if the guest
    // still pays, the late-payment backstop refunds it. A paid booking's
    // refund is requested here and settled by the refund webhook.
    if (booking.status === "confirmed" && refundAmount > 0) await startLkRefund("booking", bookingId, reason);
  } else if (booking.status === "pending_payment" && booking.stripePaymentIntentId) {
    await cancelPaymentIntentQuietly(accountRef, booking.stripePaymentIntentId);
  } else if (booking.status === "confirmed" && booking.stripePaymentIntentId && refundAmount > 0) {
    try {
      const refund = await refundPaymentIntent(
        accountRef,
        booking.stripePaymentIntentId,
        refundAmount,
        `refund-booking-${bookingId}`
      );
      await prisma.booking.update({
        where: { id: bookingId },
        data: { stripeRefundId: refund?.id ?? null, refundStatus: "succeeded" },
      });
    } catch (err) {
      console.error(`Refund failed for booking ${bookingId}:`, err);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { refundStatus: "failed", refundError: (err as Error).message },
      });
    }
  }

  return prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
}

// --- NOWPayments (crypto, both sites) ----------------------------------------
// See modules/payments/nowPayments.ts.

// Crypto payments take longer than a card (network confirmations), so the
// hold is extended when the guest switches to crypto, and again while
// NOWPayments reports the payment as in flight.
export const CRYPTO_HOLD_MINUTES = 60;

function sitePath(stripeAccountRef: string) {
  return stripeAccountRef === "italy" ? "italy" : "sri-lanka";
}

// "Pay with crypto instead" on the payment step: a pending booking (already
// holding its dates) gets a NOWPayments invoice in its own currency. Its
// Stripe PaymentIntent is cancelled so it can't also be paid by card; a
// Payments.lk checkout can't be cancelled, so its charge is cleared and a
// payment through it no longer matches (flagged for the admin instead).
export async function startCryptoCheckout(bookingId: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: { property: true } });
  if (!booking) throw ApiError.notFound("Booking not found");
  if (booking.status !== "pending_payment") {
    throw ApiError.badRequest("This booking is no longer waiting for payment — please start a new booking.");
  }
  if (booking.expiresAt && booking.expiresAt < new Date()) {
    throw ApiError.badRequest("Your hold expired before payment was completed. Please start again.");
  }

  const nights = Math.round((booking.checkOut.getTime() - booking.checkIn.getTime()) / MS_PER_DAY);
  const invoice = await createInvoice({
    kind: "booking",
    id: bookingId,
    amount: Number(booking.totalPrice),
    currency: booking.currency,
    description: `${booking.property.name}, ${booking.checkIn.toISOString().slice(0, 10)} to ${booking.checkOut
      .toISOString()
      .slice(0, 10)} (${nights} night${nights === 1 ? "" : "s"})`,
    successUrl: `${env.publicSiteUrl}/${sitePath(booking.property.stripeAccountRef)}/booking/confirmation?bookingId=${bookingId}`,
  });

  if (booking.stripePaymentIntentId) {
    await cancelPaymentIntentQuietly(booking.property.stripeAccountRef as StripeAccountRef, booking.stripePaymentIntentId);
  }
  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      paymentProvider: "nowpayments",
      nowPaymentsInvoiceId: invoice.id,
      chargeAmount: null,
      chargeCurrency: null,
      fxRate: null,
      expiresAt: new Date(Date.now() + CRYPTO_HOLD_MINUTES * 60_000),
    },
  });
  return { booking: updated, checkoutUrl: invoice.invoice_url };
}

// The payment is on its way (confirming on the blockchain) — keep the dates
// held so a slow confirmation doesn't release them.
export async function extendCryptoHold(bookingId: string) {
  await prisma.booking.updateMany({
    where: { id: bookingId, status: "pending_payment", paymentProvider: "nowpayments" },
    data: { expiresAt: new Date(Date.now() + CRYPTO_HOLD_MINUTES * 60_000) },
  });
}

async function addPaymentNote(kind: "booking" | "order", id: string, note: string) {
  const current =
    kind === "booking"
      ? await prisma.booking.findUnique({ where: { id }, select: { paymentNote: true } })
      : await prisma.order.findUnique({ where: { id }, select: { paymentNote: true } });
  if (current?.paymentNote?.includes(note)) return false;
  const paymentNote = current?.paymentNote ? `${current.paymentNote}\n${note}` : note;
  if (kind === "booking") await prisma.booking.update({ where: { id }, data: { paymentNote } });
  else await prisma.order.update({ where: { id }, data: { paymentNote } });
  return true;
}

/** Records a crypto refund the admin has to send by hand, and emails them. */
export async function recordManualCryptoRefund(
  kind: "booking" | "order",
  id: string,
  amount: number,
  currency: string,
  reason: string
) {
  const note = `Refund ${amount.toFixed(2)} ${currency.toUpperCase()} in crypto by hand (${reason}) — ask the customer for a wallet address, then mark it done.`;
  if (kind === "booking") {
    await prisma.booking.update({ where: { id }, data: { refundAmount: amount, refundReason: reason, refundStatus: "manual" } });
  } else {
    await prisma.order.update({ where: { id }, data: { refundStatus: "manual" } });
  }
  if (await addPaymentNote(kind, id, note)) await alertAdmin(`Crypto refund needed (${kind} ${id})`, [note]);
}

/** Something about a crypto payment the admin must look at; never confirms anything. */
export async function flagCryptoPayment(kind: "booking" | "order", id: string, note: string) {
  if (await addPaymentNote(kind, id, note)) await alertAdmin(`Crypto payment needs attention (${kind} ${id})`, [note]);
}

// IPN "finished" for a booking: the amount has already been checked against
// the booking by the webhook. Confirms a pending booking; reinstates or
// refunds (by hand) a lapsed one; flags a second payment for one that was
// already paid. Safe to run twice.
export async function confirmCryptoBooking(
  bookingId: string,
  ipn: IpnPayload
): Promise<"confirmed" | LatePaymentOutcome | "duplicate"> {
  const paymentId = String(ipn.payment_id);
  const booking = await getBooking(bookingId);
  if (!booking) return "nothing_to_do";
  if (booking.nowPaymentsPaymentId === paymentId) return "nothing_to_do"; // repeat delivery

  if (booking.paymentProvider !== "nowpayments" || (booking.nowPaymentsPaymentId && booking.status === "confirmed")) {
    // Paid another way (or twice) already — keep it, flag the extra money.
    if (booking.status === "confirmed" || booking.status === "paid_offline" || booking.status === "completed") {
      await recordManualCryptoRefund("booking", bookingId, Number(booking.totalPrice), booking.currency, `paid twice — crypto payment ${paymentId}`);
      return "duplicate";
    }
  }

  await prisma.booking.update({
    where: { id: bookingId },
    data: {
      paymentProvider: "nowpayments",
      nowPaymentsPaymentId: paymentId,
      cryptoPayCurrency: ipn.pay_currency ?? null,
      cryptoPayAmount: ipn.actually_paid != null ? String(ipn.actually_paid) : null,
    },
  });
  const confirmed = await prisma.booking.updateMany({
    where: { id: bookingId, status: "pending_payment" },
    data: { status: "confirmed", expiresAt: null },
  });
  if (confirmed.count === 1) return "confirmed";
  const fresh = await getBooking(bookingId);
  return fresh ? handleLatePayment(fresh) : "nothing_to_do";
}
