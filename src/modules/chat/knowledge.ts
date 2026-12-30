import { prisma } from "@/db/prisma";
import { onSaleNow } from "@/modules/marketplace/catalog/service";
import { withOfferPrices } from "@/modules/marketplace/catalog/offers";
import { FREE_SHIPPING_MIN_ITEMS } from "@/modules/marketplace/shipping/service";

// Everything the assistant is allowed to know: public facts only. Nothing
// about customers, orders, bookings, discount codes or property access may
// ever be added here — visitors can get the model to repeat any of it.

const TTL_MS = 5 * 60 * 1000;
let cache: { text: string; at: number } | null = null;

async function build(): Promise<string> {
  const [products, properties, content] = await Promise.all([
    prisma.product.findMany({
      where: onSaleNow(),
      include: {
        category: true,
        stockLevel: true,
        variants: { where: { active: true }, orderBy: { sortOrder: "asc" }, include: { stockLevel: true } },
      },
      orderBy: { name: "asc" },
      take: 300,
    }),
    prisma.property.findMany({
      include: { pricingTiers: true, rooms: { where: { active: true }, orderBy: { sortOrder: "asc" } } },
    }),
    prisma.siteContent.findMany({ where: { key: { startsWith: "global.contact." } }, select: { key: true, value: true } }),
  ]);
  const contact = (key: string, fallback: string) =>
    content.find((c) => c.key === `global.contact.${key}`)?.value || fallback;

  const usd = (n: unknown) => `$${Number(n).toFixed(2)}`;
  const price = (p: { priceUsd: unknown; salePriceUsd?: number | null; offerPercent?: number | null }) =>
    p.salePriceUsd != null ? `${usd(p.salePriceUsd)} (${p.offerPercent}% off, was ${usd(p.priceUsd)})` : usd(p.priceUsd);
  const stock = (n: number | undefined) => ((n ?? 0) > 0 ? "in stock" : "sold out");

  const productLines = (await withOfferPrices(products)).map((p) => {
    const options = p.variants.length
      ? p.variants.map((v) => `${v.name} ${price(v)} ${stock(v.stockLevel?.quantityOnHand)}`).join("; ")
      : `${price(p)} ${stock(p.stockLevel?.quantityOnHand)}`;
    return `- ${p.name} [${p.brand ?? p.category.name}]: ${options}. Page: /sri-lanka/marketplace/product/${p.id}`;
  });

  const homes = properties.map((p) => {
    const cur = p.currency.toUpperCase();
    const prices = p.rooms.length
      ? p.rooms.map((r) => `${r.name} (sleeps ${r.capacity}) ${Number(r.pricePerNight)} ${cur}/night`)
      : p.pricingTiers
          .sort((a, b) => a.guestCount - b.guestCount || a.rooms - b.rooms)
          .map((t) => `${t.guestCount} guest(s) in ${t.rooms} room(s) ${Number(t.pricePerNight)} ${cur}/night`);
    const page = p.slug === "the-nest-bologna" ? "/italy/airbnb" : "/sri-lanka/airbnb";
    return `- ${p.name}, ${p.address}. Check-in from ${p.checkInTime}, check-out by ${p.checkOutTime}. Up to ${p.maxGuests} guests, minimum ${p.minNights} night(s). Standard prices: ${prices.join("; ")}. Prices can differ on some dates${p.cityTaxEnabled ? " and city tax is added" : ""}. Live dates, exact price and booking: ${page}`;
  });

  return `HOMES TO STAY IN
${homes.join("\n")}

CONTACT
Email ${contact("email", "info@mansello.com")}. Italy phone ${contact("italyPhone", "+39 380 348 8663")}. Sri Lanka phone ${contact("sriLankaPhone", "+94 74 102 4320")}. Contact forms: /italy/contact and /sri-lanka/contact. Airport transfers in Sri Lanka: /sri-lanka/transport

MARKETPLACE RULES (/sri-lanka/marketplace)
- Prices are in US dollars. Pay online by card at checkout or, for Sri Lankan addresses only, by cash or card to the courier on delivery (we call to confirm those orders first).
- Shipping is worked out from the order's weight and shown in the cart. ${FREE_SHIPPING_MIN_ITEMS} or more items in one order ship free.
- Delivery usually takes 10-14 days after the order ships. The expected dates appear on the order page once it has shipped.
- Customs duties and import taxes are not included and are the customer's responsibility.
- Returns: within 15 days of delivery, unopened, unused and sealed, or damaged in transit (photos needed). No exchanges. Return shipping is paid by the customer unless the item was wrong or damaged. Refunds within 7 working days of the return arriving. Orders can be cancelled before they ship. Full policy: /sri-lanka/refund-policy
- An item that isn't listed can be requested with the form at the bottom of the marketplace page.

PRODUCTS ON SALE NOW
${productLines.join("\n") || "(none)"}`;
}

export async function siteKnowledge(): Promise<string> {
  if (!cache || Date.now() - cache.at > TTL_MS) cache = { text: await build(), at: Date.now() };
  return cache.text;
}
