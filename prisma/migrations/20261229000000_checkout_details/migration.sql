-- Checkout details: billing address and news opt-in on orders and bookings.
-- An offline booking can now be recorded without an email address.

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "guestAddress" TEXT,
ADD COLUMN     "marketingOptIn" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "guestEmail" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "billingAddress" TEXT,
ADD COLUMN     "marketingOptIn" BOOLEAN NOT NULL DEFAULT false;
