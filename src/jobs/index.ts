import cron from "node-cron";
import { env } from "@/config/env";
import { syncAirbnbCalendars } from "./airbnbSync";
import { runBookingExpiryJob } from "./bookingExpiry";
import { runLowStockAlertJob } from "./lowStockAlert";
import { runClickEventRetentionJob } from "./clickEventRetention";
import { runOrderExpiryJob } from "./orderExpiry";
import { runSupplierFeedJob } from "@/modules/suppliers/service";
import { retryFailedLkRefunds } from "@/modules/payments/lkRefunds";

export function startJobs() {
  if (env.disableJobs) {
    console.log("Scheduled jobs disabled (DISABLE_JOBS=true)");
    return;
  }

  // Airbnb typically refreshes imported calendars roughly hourly on their
  // side; polling every 30 min on ours keeps the residual sync-lag window
  // as small as practical (BACKEND_PLAN.md §4).
  cron.schedule(env.airbnbSyncCron, () => {
    syncAirbnbCalendars().catch((err) => console.error("Airbnb sync job failed:", err));
  });

  // Frees dates held by abandoned checkouts once the pending_payment hold expires.
  cron.schedule("* * * * *", () => {
    runBookingExpiryJob().catch((err) => console.error("Booking expiry job failed:", err));
  });

  // Once a day — surfaces low-stock products to whichever inbox the admin configures.
  cron.schedule("0 8 * * *", () => {
    const adminEmail = process.env.LOW_STOCK_ALERT_EMAIL;
    if (!adminEmail) return;
    runLowStockAlertJob(adminEmail).catch((err) => console.error("Low-stock alert job failed:", err));
  });

  // Once a day — click_events is high-volume and only ever read in
  // aggregate; nothing on the frontend assumes rows live past the 90-day
  // range it offers, so 180 gives headroom without keeping data forever.
  cron.schedule("0 4 * * *", () => {
    runClickEventRetentionJob().catch((err) => console.error("Click-event retention job failed:", err));
  });

  // Once a day — see runOrderExpiryJob/expireStalePendingOrders for why this
  // doesn't need bookingExpiry's every-minute cadence.
  cron.schedule("0 5 * * *", () => {
    runOrderExpiryJob().catch((err) => console.error("Order expiry job failed:", err));
  });

  // Once a day — Payments.lk refunds asked for before a card payment settled
  // fail, and are asked for again (up to MAX_REFUND_ATTEMPTS). Runs after the
  // Sri Lankan bank working day has started.
  cron.schedule("0 6 * * *", () => {
    retryFailedLkRefunds()
      .then((n) => n > 0 && console.log(`Retried ${n} Payments.lk refund(s)`))
      .catch((err) => console.error("Payments.lk refund retry job failed:", err));
  });

  // Every 6 hours — prices and stock of products imported from supplier feeds.
  cron.schedule("20 */6 * * *", () => {
    runSupplierFeedJob().catch((err) => console.error("Supplier feed job failed:", err));
  });

  console.log(
    "Scheduled jobs started (airbnb sync, booking expiry, low-stock alert, click-event retention, order expiry, Payments.lk refund retry, supplier feeds)"
  );
}
