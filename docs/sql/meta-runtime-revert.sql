-- Disable application use and drain this login's pool before running.
-- This transaction only reverses meta-runtime-provision.sql.
-- Preserve existing PUBLIC ACLs, extensions and automatic RLS event triggers.
BEGIN;
SET LOCAL lock_timeout TO '3s';
DO $$
BEGIN
  IF current_database() <> 'postgres' THEN RAISE EXCEPTION 'Wrong database'; END IF;
  IF EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'ecommerce_runtime_meta')
  THEN RAISE EXCEPTION 'Drain active Meta database sessions first'; END IF;
END $$;
ALTER ROLE ecommerce_runtime_meta NOLOGIN;

DROP POLICY meta22_select ON public.whatsapp_connections;
DROP POLICY meta22_update ON public.whatsapp_connections;
DROP POLICY meta22_select ON public.whatsapp_contacts;
DROP POLICY meta22_insert ON public.whatsapp_contacts;
DROP POLICY meta22_select ON public.conversations;
DROP POLICY meta22_insert ON public.conversations;
DROP POLICY meta22_update ON public.conversations;
DROP POLICY meta22_select ON public.conversation_messages;
DROP POLICY meta22_insert ON public.conversation_messages;
DROP POLICY meta22_update ON public.conversation_messages;
DROP POLICY meta22_select ON public.conversation_events;
DROP POLICY meta22_insert ON public.conversation_events;
DROP POLICY meta22_select ON public.webhook_events;
DROP POLICY meta22_insert ON public.webhook_events;
DROP POLICY meta22_update ON public.webhook_events;
DROP POLICY meta22_select ON public.outbound_messages;
DROP POLICY meta22_insert ON public.outbound_messages;
DROP POLICY meta22_update ON public.outbound_messages;

REVOKE SELECT, UPDATE ON public.whatsapp_connections FROM ecommerce_runtime_meta;
REVOKE SELECT, INSERT ON public.whatsapp_contacts, public.conversation_events FROM ecommerce_runtime_meta;
REVOKE SELECT, INSERT, UPDATE ON public.conversations, public.conversation_messages,
  public.webhook_events, public.outbound_messages FROM ecommerce_runtime_meta;
REVOKE USAGE ON SCHEMA public FROM ecommerce_runtime_meta;
REVOKE CONNECT ON DATABASE postgres FROM ecommerce_runtime_meta;
DROP ROLE ecommerce_runtime_meta;
COMMIT;
