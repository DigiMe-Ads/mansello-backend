-- Supplier product feeds: products imported from a supplier's own CSV feed,
-- with prices that follow it.

-- CreateTable
CREATE TABLE "SupplierFeed" (
    "id" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "url" TEXT,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'EUR',
    "markupPercent" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "markupUsd" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "stockWhenAvailable" INTEGER NOT NULL DEFAULT 5,
    "keywords" TEXT,
    "autoUpdate" BOOLEAN NOT NULL DEFAULT true,
    "lastRowCount" INTEGER NOT NULL DEFAULT 0,
    "lastUpdatedAt" TIMESTAMP(3),
    "lastResult" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierFeed_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierItem" (
    "id" TEXT NOT NULL,
    "feedId" TEXT NOT NULL,
    "ref" VARCHAR(200) NOT NULL,
    "name" TEXT NOT NULL,
    "brand" TEXT,
    "description" TEXT,
    "price" DECIMAL(10,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "images" TEXT[],
    "url" TEXT,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "quantity" INTEGER,
    "productId" TEXT,
    "appliedPrice" DECIMAL(10,2),

    CONSTRAINT "SupplierItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierItem_productId_key" ON "SupplierItem"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierItem_feedId_ref_key" ON "SupplierItem"("feedId", "ref");

-- AddForeignKey
ALTER TABLE "SupplierItem" ADD CONSTRAINT "SupplierItem_feedId_fkey" FOREIGN KEY ("feedId") REFERENCES "SupplierFeed"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierItem" ADD CONSTRAINT "SupplierItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Feed links contain account keys and these rows hold cost prices: never
-- readable through Supabase's public REST API.
ALTER TABLE "SupplierFeed" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupplierItem" ENABLE ROW LEVEL SECURITY;
