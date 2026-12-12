ALTER TYPE "OutboundStatus" ADD VALUE 'SENDING';
ALTER TYPE "OutboundStatus" ADD VALUE 'ACCEPTED';
ALTER TYPE "OutboundStatus" ADD VALUE 'UNCONFIRMED';

ALTER TABLE "whatsapp_connections"
  ADD COLUMN "metaWabaId" TEXT,
  ADD COLUMN "metaPhoneNumberId" TEXT,
  ADD COLUMN "metaAssignment" INTEGER,
  ADD COLUMN "metaCredentialRef" TEXT,
  ADD COLUMN "metaSynthetic" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "whatsapp_connections_metaPhoneNumberId_key" ON "whatsapp_connections" ("metaPhoneNumberId");
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_meta_binding"
  CHECK (("metaWabaId" IS NULL AND "metaPhoneNumberId" IS NULL AND "metaAssignment" IS NULL
    AND "metaCredentialRef" IS NULL AND NOT "metaSynthetic") OR
    ("provider" = 'META' AND "metaWabaId" IS NOT NULL AND "metaWabaId" ~ '^[0-9]{1,32}$'
    AND "metaPhoneNumberId" IS NOT NULL AND "metaPhoneNumberId" ~ '^[0-9]{1,32}$'
    AND "metaAssignment" IS NOT NULL AND "metaAssignment" > 0));

CREATE FUNCTION pin_whatsapp_meta_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."metaAssignment" IS NOT NULL AND
     ((NEW."id", NEW."tenantId", NEW."provider", NEW."metaWabaId", NEW."metaPhoneNumberId", NEW."metaSynthetic")
      IS DISTINCT FROM
      (OLD."id", OLD."tenantId", OLD."provider", OLD."metaWabaId", OLD."metaPhoneNumberId", OLD."metaSynthetic")
      OR NEW."metaAssignment" IS NULL OR NEW."metaAssignment" < OLD."metaAssignment"
      OR ((NEW."metaCredentialRef", NEW."status") IS DISTINCT FROM (OLD."metaCredentialRef", OLD."status")
        AND NEW."metaAssignment" = OLD."metaAssignment")) THEN
    RAISE EXCEPTION 'Meta assignment is pinned; status and credential changes require a new version';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER whatsapp_meta_binding_immutable BEFORE UPDATE ON "whatsapp_connections"
  FOR EACH ROW EXECUTE FUNCTION pin_whatsapp_meta_binding();

ALTER TABLE "webhook_events"
  ADD COLUMN "metaAssignment" INTEGER,
  ADD COLUMN "metaAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "metaAvailableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "metaLeaseUntil" TIMESTAMP(3);
CREATE INDEX "webhook_events_provider_status_metaAvailableAt_idx"
  ON "webhook_events" ("provider", "status", "metaAvailableAt");

ALTER TABLE "outbound_messages"
  ADD COLUMN "metaSnapshot" JSONB,
  ADD COLUMN "metaConsumedAt" TIMESTAMP(3);
