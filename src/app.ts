import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "@/config/env";
import { errorHandler } from "@/middleware/errorHandler";

import propertiesRoutes from "@/modules/properties/routes";
import availabilityRoutes from "@/modules/availability/routes";
import icalExportRoutes from "@/modules/availability/icalExport";
import bookingsRoutes from "@/modules/bookings/routes";
import { italyWebhookRouter, sriLankaWebhookRouter } from "@/modules/payments/webhooks";
import { paymentsLkWebhookRouter, paymentsLkReturnRouter } from "@/modules/payments/paymentsLkRoutes";
import {
  nowPaymentsReturnRouter,
  nowPaymentsWebhookRouter,
  paymentMethodsRouter,
} from "@/modules/payments/nowPaymentsRoutes";
import catalogRoutes from "@/modules/marketplace/catalog/routes";
import ordersRoutes from "@/modules/marketplace/orders/routes";
import shippingRatesRoutes from "@/modules/marketplace/shipping/routes";
import leadsRoutes from "@/modules/leads/routes";
import adminAuthRoutes from "@/modules/admin/routes";
import offersRoutes from "@/modules/offers/routes";
import blogRoutes from "@/modules/blog/routes";
import uploadsRoutes from "@/modules/uploads/routes";
import {
  templateRoutes as guestInfoTemplateRoutes,
  bookingRoutes as bookingInfoRequestRoutes,
  publicRoutes as bookingInfoPublicRoutes,
} from "@/modules/guestInfo/routes";
import { propertyRoomsRoutes, roomRoutes } from "@/modules/rooms/routes";
import { propertyRateOverrideRoutes, rateOverrideRoutes } from "@/modules/rateOverrides/routes";
import analyticsRoutes from "@/modules/analytics/routes";
import testimonialsRoutes from "@/modules/testimonials/routes";
import { propertyTransportRatesRoutes, adminTransportRatesRoutes } from "@/modules/transportRates/routes";
import { publicRoutes as contentPublicRoutes, adminRoutes as contentAdminRoutes } from "@/modules/content/routes";
import { publicRoutes as discountPublicRoutes, adminRoutes as discountAdminRoutes } from "@/modules/discounts/routes";
import reportsRoutes from "@/modules/reports/routes";
import supplierRoutes from "@/modules/suppliers/routes";
import chatRoutes from "@/modules/chat/routes";
import { publicRoutes as guidePublicRoutes, adminRoutes as guideAdminRoutes } from "@/modules/guides/routes";

export function createApp() {
  const app = express();

  // Railway (and any reverse proxy) sits in front of this app — without
  // this, req.ip is the proxy's own address for every request, which would
  // make the click-events rate limiter (modules/analytics/routes.ts) see
  // all traffic as one IP and either never trigger or trigger for
  // everyone at once. `1` trusts exactly one hop (the platform's edge),
  // matching Railway's setup.
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(cors({ origin: env.corsOrigin }));
  // Two routes carry their secret in the path — our iCal export token and a
  // guest's booking-info link. Mask both before they reach Railway's logs.
  morgan.token("url", (req: express.Request) =>
    (req.originalUrl || req.url || "")
      .replace(/^\/ical\/[^/?]+\.ics/, "/ical/***.ics")
      .replace(/^\/api\/booking-info-requests\/[^/?]+/, "/api/booking-info-requests/***")
      .replace(/^(\/api\/payments-lk\/return\/cancel)\?.*/, "$1?***")
      .replace(/^(\/api\/nowpayments\/return\/cancel)\?.*/, "$1?***")
  );
  app.use(morgan(env.nodeEnv === "development" ? "dev" : "combined"));

  // Stripe webhooks need the raw body for signature verification, so they're
  // mounted BEFORE express.json().
  app.use("/webhooks/stripe/italy", italyWebhookRouter);
  app.use("/webhooks/stripe/sri-lanka", sriLankaWebhookRouter);
  // Same raw-body requirement for Payments.lk (Sri Lanka, after cutover).
  app.use("/api/webhooks/payments-lk", paymentsLkWebhookRouter);

  app.use(express.json());

  app.get("/health", (_req, res) => res.json({ ok: true }));

  app.use("/ical", icalExportRoutes);

  app.use("/api/properties", propertiesRoutes);
  // Adds /:propertyId/rooms on top of the routes above — a separate router
  // (see modules/rooms/routes.ts) so that module stays self-contained.
  app.use("/api/properties", propertyRoomsRoutes);
  app.use("/api/rooms", roomRoutes);
  // Adds /:propertyId/rate-overrides on top of the routes above — a
  // separate router (see modules/rateOverrides/routes.ts).
  app.use("/api/properties", propertyRateOverrideRoutes);
  app.use("/api/rate-overrides", rateOverrideRoutes);
  app.use("/api/availability", availabilityRoutes);
  app.use("/api/bookings", bookingsRoutes);
  // Adds /:id/info-requests on top of the routes above — a separate router
  // (see modules/guestInfo/routes.ts) so that module stays self-contained.
  app.use("/api/bookings", bookingInfoRequestRoutes);
  app.use("/api/marketplace/catalog", catalogRoutes);
  app.use("/api/marketplace/orders", ordersRoutes);
  app.use("/api/marketplace/shipping-rates", shippingRatesRoutes);
  app.use("/api/leads", leadsRoutes);
  app.use("/api/admin", adminAuthRoutes);
  app.use("/api/admin/guest-info-template", guestInfoTemplateRoutes);
  app.use("/api/offers", offersRoutes);
  app.use("/api/blog", blogRoutes);
  app.use("/api/uploads", uploadsRoutes);
  app.use("/api/booking-info-requests", bookingInfoPublicRoutes);
  app.use("/api/analytics", analyticsRoutes);
  app.use("/api/testimonials", testimonialsRoutes);
  // Adds /:propertyId/transport-rates on top of the routes above — a
  // separate router (see modules/transportRates/routes.ts).
  app.use("/api/properties", propertyTransportRatesRoutes);
  app.use("/api/admin/properties", adminTransportRatesRoutes);
  app.use("/api/content", contentPublicRoutes);
  app.use("/api/admin/content", contentAdminRoutes);
  app.use("/api/discount-codes", discountPublicRoutes);
  app.use("/api/admin/discount-codes", discountAdminRoutes);
  app.use("/api/admin/reports", reportsRoutes);
  app.use("/api/admin/supplier-feeds", supplierRoutes);
  app.use("/api/chat", chatRoutes);
  app.use("/api/guides", guidePublicRoutes);
  app.use("/api/admin/guides", guideAdminRoutes);
  app.use("/api/payments-lk/return", paymentsLkReturnRouter);
  // NOWPayments (crypto, both sites). The IPN signature is over the parsed
  // JSON with sorted keys, so it sits after express.json().
  app.use("/api/webhooks/nowpayments", nowPaymentsWebhookRouter);
  app.use("/api/nowpayments/return", nowPaymentsReturnRouter);
  app.use("/api/payments", paymentMethodsRouter);

  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  app.use(errorHandler);

  return app;
}
