import { z } from "zod";

// Keep in sync with the frontend's MAX_CART_QUANTITY (cart-provider.tsx).
export const MAX_LINE_QUANTITY = 99;

// Public, unauthenticated checkout. Before this schema existed the body went
// straight into createOrder — negative or fractional quantities lowered the
// total (BACKEND_SECURITY_AUDIT.md C3). `shippingFee` may still be sent by the
// frontend but is stripped (unknown key) and never used: the fee is always
// computed server-side in computeShippingFee.
export const createOrderSchema = z.object({
  body: z.object({
    customerName: z.string().trim().min(1).max(120),
    customerPhone: z.string().trim().min(3).max(40),
    customerEmail: z.string().trim().email().max(200).optional(),
    // Checked and priced by the server (modules/discounts).
    discountCode: z.string().trim().max(40).optional(),
    deliveryAddress: z.string().trim().min(1).max(500),
    // Only when it differs from the delivery address.
    billingAddress: z.string().trim().max(500).optional(),
    marketingOptIn: z.boolean().optional(),
    // The two on-delivery methods are for Sri Lankan addresses only.
    paymentMethod: z.enum(["card", "cod", "card_on_delivery"]).optional(),
    notes: z.string().trim().max(1000).optional(),
    items: z
      .array(
        z.object({
          productId: z.string().uuid(),
          // Required for a product with variations — checked in the service,
          // which knows the product.
          variantId: z.string().uuid().optional(),
          quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
        })
      )
      .min(1, "Your cart is empty")
      .max(50)
      // One line per product + variation: the same product in two sizes is
      // two lines.
      .refine(
        (items) => new Set(items.map((i) => `${i.productId}:${i.variantId ?? ""}`)).size === items.length,
        { message: "Each product option may appear only once" }
      ),
  }),
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).transform((v) => new Date(`${v}T00:00:00Z`));
const shippingDetails = {
  carrier: z.string().trim().max(80).nullable().optional(),
  trackingNumber: z.string().trim().max(120).nullable().optional(),
  estimatedDeliveryFrom: day.optional(),
  estimatedDeliveryTo: day.optional(),
};

export const updateShippingSchema = z.object({ body: z.object(shippingDetails) });

export const updateOrderStatusSchema = z.object({
  body: z.object({
    // Used only when marking the order shipped.
    ...shippingDetails,
    status: z.enum(["confirmed", "packed", "shipped", "delivered", "cancelled", "returned"]),
  }),
});
