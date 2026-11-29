CREATE TABLE "tenant_checkout_settings" (
    "tenantId" TEXT NOT NULL,
    "codAdvanceType" TEXT NOT NULL DEFAULT 'FIXED',
    "codAdvanceValue" DECIMAL(12,2) NOT NULL DEFAULT 20,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "tenant_checkout_settings_pkey" PRIMARY KEY ("tenantId")
);

CREATE TABLE "shipping_agencies" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "shipping_agencies_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "tenant_payment_methods" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'DIGITAL',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "tenant_payment_methods_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "shipping_agencies_tenantId_name_key" ON "shipping_agencies"("tenantId", "name");
CREATE INDEX "shipping_agencies_tenantId_isActive_idx" ON "shipping_agencies"("tenantId", "isActive");
CREATE UNIQUE INDEX "tenant_payment_methods_tenantId_name_key" ON "tenant_payment_methods"("tenantId", "name");
CREATE INDEX "tenant_payment_methods_tenantId_isActive_idx" ON "tenant_payment_methods"("tenantId", "isActive");

ALTER TABLE "tenant_checkout_settings"
ADD CONSTRAINT "tenant_checkout_settings_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "shipping_agencies"
ADD CONSTRAINT "shipping_agencies_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tenant_payment_methods"
ADD CONSTRAINT "tenant_payment_methods_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
