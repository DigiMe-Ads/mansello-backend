import rateLimit from "express-rate-limit";

// See BACKEND_CHANGES_SEO_SECURITY_HARDENING.md §6.4 — before this, the
// only rate limiter anywhere in the app was the heatmap ingest endpoint's
// own (modules/analytics/routes.ts), which is tuned for a very different
// case (high-volume, fire-and-forget, always-202). These are for the
// public forms a scripted flood could actually abuse (spam, fake orders,
// filling storage with junk documents).
//
// Relies on `app.set("trust proxy", 1)` (src/app.ts) to see the real
// per-visitor IP behind Railway's proxy rather than one shared address.

// Generic public-form guard — contact/newsletter/transport leads,
// marketplace checkout, guest document uploads. Generous enough that a real
// visitor filling out a form a few times (or retrying a failed checkout)
// never notices it.
export const publicFormLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "rate_limited", message: "Too many requests — please try again shortly." },
});

// Stricter — credential-stuffing/brute-force guard on admin login. Counts
// every attempt (can't distinguish a failed password from a successful one
// before the request completes), so a legitimate admin who mistypes their
// password several times in a row will also see this — an accepted
// trade-off for real lockout behavior.
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "rate_limited", message: "Too many login attempts — please try again in 15 minutes." },
});

// Public product reviews — 5 per hour per IP across all products (the
// one-per-product-per-day rule lives in the catalog service, since it needs
// the product id). Failed submissions (validation errors) don't count, so a
// visitor fixing a typo in the form isn't locked out.
export const reviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "rate_limited",
    message: "You've posted several reviews recently — please try again in an hour.",
  },
});

// "Apply" on a discount code — enough for typos, too few to guess codes.
export const discountLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "rate_limited", message: "Too many attempts — please wait a few minutes and try again." },
});

// Chat assistant — every message is a paid AI call.
export const chatLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "rate_limited", message: "You've sent a lot of messages — please wait a few minutes." },
});

// Public villa checkout — each attempt holds the dates and creates a Stripe
// PaymentIntent. A real guest makes 1–3 attempts; 10 per 10 minutes leaves
// room for retries without letting a script hold the calendar.
export const bookingLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "rate_limited",
    message: "Too many booking attempts from this connection — please wait a few minutes and try again.",
  },
});
