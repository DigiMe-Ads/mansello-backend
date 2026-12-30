-- Client change list: brands, time-based listings, low-stock alert at 2,
-- discount codes, delivery dates and tracking on orders.

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "discountAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "discountCode" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "carrier" TEXT,
ADD COLUMN     "customerEmail" TEXT,
ADD COLUMN     "discountAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "discountCode" TEXT,
ADD COLUMN     "estimatedDeliveryFrom" DATE,
ADD COLUMN     "estimatedDeliveryTo" DATE,
ADD COLUMN     "shippedAt" TIMESTAMP(3),
ADD COLUMN     "trackingNumber" TEXT;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "brand" VARCHAR(80),
ADD COLUMN     "listedFrom" TIMESTAMP(3),
ADD COLUMN     "listedUntil" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "StockLevel" ALTER COLUMN "lowStockThreshold" SET DEFAULT 2;

-- CreateTable
CREATE TABLE "DiscountCode" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "description" TEXT,
    "discountType" TEXT NOT NULL,
    "value" DECIMAL(10,2) NOT NULL,
    "scopes" TEXT[],
    "minSpend" DECIMAL(10,2),
    "maxUses" INTEGER,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscountCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DiscountCode_code_key" ON "DiscountCode"("code");

-- Codes must never be readable through Supabase's public REST API. The
-- backend connects as the table owner, which RLS doesn't restrict.
ALTER TABLE "DiscountCode" ENABLE ROW LEVEL SECURITY;

-- Existing items still on the old default of 5 now alert at 2 as well;
-- alert levels someone set by hand are left alone.
UPDATE "StockLevel" SET "lowStockThreshold" = 2 WHERE "lowStockThreshold" = 5;

-- Until now brands were entered as subcategories, so start each product's
-- brand from there. Named explicitly: other subcategories aren't brands.
UPDATE "Product" p SET "brand" = c."name"
FROM "Category" c
WHERE c."id" = p."categoryId" AND c."parentId" IS NOT NULL AND p."brand" IS NULL
  AND c."name" IN ('CeraVe', 'Cetaphil', 'CHARLOTTE TILBURY', 'CLINIQUE', 'GARNIER', 'GUCCI', 'KÉRASTASE', 'SHISEIDO', 'THE ORDINARY');
