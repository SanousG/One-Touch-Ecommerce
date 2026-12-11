ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'VOUCHER_PREVALIDATED';
ALTER TYPE "ReservationStatus" ADD VALUE IF NOT EXISTS 'PROVISIONAL' BEFORE 'ACTIVE';
ALTER TYPE "OrderEventType" ADD VALUE IF NOT EXISTS 'VOUCHER_PREVALIDATED';
ALTER TYPE "OrderEventType" ADD VALUE IF NOT EXISTS 'VOUCHER_REJECTED';
ALTER TYPE "OrderEventType" ADD VALUE IF NOT EXISTS 'RESERVATION_EXPIRED';

ALTER TABLE "stock_reservations"
  ADD COLUMN "expiresAt" TIMESTAMP(3);

ALTER TABLE "tenant_checkout_settings"
  ADD COLUMN "codPolicy" TEXT NOT NULL DEFAULT 'REQUIRED',
  ADD COLUMN "provisionalReservationMinutes" INTEGER NOT NULL DEFAULT 30;

ALTER TABLE "orders"
  ADD COLUMN "customerFirstName" TEXT,
  ADD COLUMN "customerLastName" TEXT,
  ADD COLUMN "deliveryDistrict" TEXT,
  ADD COLUMN "deliveryReference" TEXT,
  ADD COLUMN "deliveryLatitude" DECIMAL(10,7),
  ADD COLUMN "deliveryLongitude" DECIMAL(10,7);

ALTER TABLE "payment_vouchers"
  ADD COLUMN "contentHash" TEXT,
  ADD COLUMN "autoReviewPassed" BOOLEAN,
  ADD COLUMN "autoReviewConfidence" DECIMAL(5,4),
  ADD COLUMN "autoReviewNotes" TEXT,
  ADD COLUMN "autoReviewedAt" TIMESTAMP(3),
  ADD COLUMN "rejectedAt" TIMESTAMP(3),
  ADD COLUMN "rejectedById" TEXT,
  ADD COLUMN "rejectionReason" TEXT;

CREATE INDEX "stock_reservations_tenantId_status_expiresAt_idx"
  ON "stock_reservations"("tenantId", "status", "expiresAt");

CREATE INDEX "payment_vouchers_tenantId_contentHash_idx"
  ON "payment_vouchers"("tenantId", "contentHash");
