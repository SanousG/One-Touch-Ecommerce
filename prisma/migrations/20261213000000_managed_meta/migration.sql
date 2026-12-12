ALTER TABLE "whatsapp_connections"
  ADD COLUMN "metaManaged" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "metaCredentialExpiresAt" TIMESTAMP(3),
  ADD CONSTRAINT "whatsapp_managed_meta_identity" CHECK (
    ("metaManaged" OR "metaCredentialExpiresAt" IS NULL) AND
    (NOT "metaManaged" OR (
      "provider" = 'META' AND NOT "metaSynthetic" AND
      ("status" <> 'CONNECTED' OR (
        "metaAssignment" IS NOT NULL AND "verifiedPhone" ~ '^[1-9][0-9]{6,14}$' AND
        "verifiedPhone" IS NOT NULL AND "metaCredentialRef" IS NOT NULL
      ))
    ))
  );

CREATE FUNCTION preserve_managed_meta_mode() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."metaManaged" IS DISTINCT FROM OLD."metaManaged" THEN
    RAISE EXCEPTION 'Meta connection onboarding mode is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER whatsapp_managed_meta_mode_immutable BEFORE UPDATE ON "whatsapp_connections"
  FOR EACH ROW EXECUTE FUNCTION preserve_managed_meta_mode();
