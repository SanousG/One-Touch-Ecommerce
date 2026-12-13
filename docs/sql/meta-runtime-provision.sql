-- PostgreSQL 17. Run as the authorized owner on the verified target.
-- The password, database comment and Vercel configuration are separate steps.
BEGIN;
SET LOCAL search_path TO pg_catalog, public;
SET LOCAL lock_timeout TO '3s';
SET LOCAL statement_timeout TO '15s';

DO $$
BEGIN
  IF current_database() <> 'postgres'
     OR EXISTS (SELECT FROM pg_roles WHERE rolname = 'ecommerce_runtime_meta')
  THEN RAISE EXCEPTION 'Wrong database or preexisting Meta role'; END IF;
END $$;

LOCK TABLE public.whatsapp_connections, public.whatsapp_contacts, public.conversations,
  public.conversation_messages, public.conversation_events, public.webhook_events, public.outbound_messages
  IN SHARE ROW EXCLUSIVE MODE;

CREATE ROLE ecommerce_runtime_meta LOGIN NOINHERIT NOSUPERUSER
  NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD NULL;

DO $$
DECLARE
  target oid := 'ecommerce_runtime_meta'::regrole;
  tables text[] := ARRAY['whatsapp_connections','webhook_events',
    'whatsapp_contacts','conversations','conversation_messages',
    'conversation_events','outbound_messages'];
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY(tables) AND c.relkind = 'r'
        AND c.relrowsecurity AND NOT c.relforcerowsecurity AND c.relowner = 'postgres'::regrole
        AND NOT EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = c.oid)) <> 7
  THEN RAISE EXCEPTION 'Unexpected ownership, RLS or existing policy'; END IF;

  IF EXISTS (SELECT FROM pg_auth_members WHERE member = target OR
             (roleid = target AND (inherit_option OR set_option)))
     OR has_database_privilege(target, current_database(), 'CREATE')
     OR EXISTS (SELECT FROM pg_namespace WHERE has_schema_privilege(target, oid, 'CREATE'))
     OR EXISTS (
       SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname NOT IN ('pg_catalog','information_schema')
         AND n.nspname NOT LIKE 'pg_toast%'
         AND CASE
           WHEN c.relkind IN ('r','p','v','m','f') THEN
             has_table_privilege(target,c.oid,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
             OR has_any_column_privilege(target,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
           WHEN c.relkind = 'S' THEN has_sequence_privilege(target,c.oid,'USAGE,SELECT,UPDATE')
           ELSE false
         END
     )
     OR EXISTS (
       SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')
         AND (n.nspname = 'public' OR has_schema_privilege(target,n.oid,'USAGE'))
         AND has_function_privilege(target,p.oid,'EXECUTE')
     )
  THEN RAISE EXCEPTION 'Unexpected privilege effective through PUBLIC or membership'; END IF;
END $$;

GRANT CONNECT ON DATABASE postgres TO ecommerce_runtime_meta;
GRANT USAGE ON SCHEMA public TO ecommerce_runtime_meta;

-- The existing Prisma projections/RETURNING use complete rows on these tables.
GRANT SELECT ON public.webhook_events,
  public.whatsapp_contacts, public.conversations, public.conversation_messages,
  public.conversation_events, public.outbound_messages TO ecommerce_runtime_meta;
GRANT SELECT (id,"tenantId",provider,status,"verifiedPhone","metaSynthetic","metaManaged","metaAssignment",
              "metaWabaId","metaPhoneNumberId","metaCredentialRef","metaCredentialExpiresAt")
  ON public.whatsapp_connections TO ecommerce_runtime_meta;

-- PostgreSQL requires column UPDATE plus an applicable USING for FOR SHARE.
-- The policy rejects every updated row in WITH CHECK.
GRANT UPDATE ("updatedAt") ON public.whatsapp_connections TO ecommerce_runtime_meta;

-- Prisma emits values for schema defaults as well as fields supplied in data.
GRANT INSERT (id,"tenantId","connectionId",provider,event,"dedupeKey",payload,status,error,
              "createdAt","metaAssignment","metaAttempts","metaAvailableAt")
  ON public.webhook_events TO ecommerce_runtime_meta;
GRANT UPDATE ("metaLeaseUntil","metaAttempts","metaAvailableAt",status,error,"processedAt")
  ON public.webhook_events TO ecommerce_runtime_meta;

GRANT INSERT (id,"tenantId","connectionId","externalId",phone,"addressingMode","createdAt","updatedAt")
  ON public.whatsapp_contacts TO ecommerce_runtime_meta;

GRANT INSERT (id,"tenantId","connectionId","contactId",status,mode,"lastMessageAt",
              "unreadCount",context,"createdAt","updatedAt")
  ON public.conversations TO ecommerce_runtime_meta;
GRANT UPDATE (status,mode,"lastMessage","lastMessageAt","unreadCount","updatedAt")
  ON public.conversations TO ecommerce_runtime_meta;

GRANT INSERT (id,"tenantId","connectionId","conversationId","externalId",direction,kind,
              content,media,status,"eventAt","createdAt")
  ON public.conversation_messages TO ecommerce_runtime_meta;
GRANT UPDATE (status,"providerStatus","externalId") ON public.conversation_messages TO ecommerce_runtime_meta;

GRANT INSERT (id,"tenantId","conversationId",type,description,"createdAt")
  ON public.conversation_events TO ecommerce_runtime_meta;

GRANT INSERT (id,"tenantId","connectionId","conversationId","conversationMessageId","to",text,kind,
              status,attempts,"nextAttemptAt","createdAt","metaSnapshot","updatedAt")
  ON public.outbound_messages TO ecommerce_runtime_meta;
GRANT UPDATE (status,attempts,"nextAttemptAt","lastError","providerMessageId","metaConsumedAt","updatedAt")
  ON public.outbound_messages TO ecommerce_runtime_meta;

-- Predicates use visible parents and matching foreign keys, without RLS cycles.
-- This is a cross-tenant service role. Scope is managed Meta, not one tenant.
DO $policies$
DECLARE rule record;
BEGIN
  FOR rule IN
    WITH predicates(rel, scope) AS (VALUES
      ('whatsapp_connections', $p$
        provider = 'META' AND "metaManaged" AND NOT "metaSynthetic" AND "metaAssignment" > 0
      $p$),
      ('whatsapp_contacts', $p$
        EXISTS (SELECT FROM public.whatsapp_connections c
                WHERE c.id = whatsapp_contacts."connectionId"
                  AND c."tenantId" = whatsapp_contacts."tenantId")
      $p$),
      ('conversations', $p$
        EXISTS (SELECT FROM public.whatsapp_contacts p
                WHERE p.id = conversations."contactId"
                  AND p."tenantId" = conversations."tenantId"
                  AND p."connectionId" = conversations."connectionId")
      $p$),
      ('conversation_messages', $p$
        EXISTS (SELECT FROM public.conversations c
                WHERE c.id = conversation_messages."conversationId"
                  AND c."tenantId" = conversation_messages."tenantId"
                  AND c."connectionId" = conversation_messages."connectionId")
      $p$),
      ('conversation_events', $p$
        "actorId" IS NULL AND type IN ('MESSAGE_IN','MODE_CHANGED')
        AND EXISTS (SELECT FROM public.conversations c
                    WHERE c.id = conversation_events."conversationId"
                      AND c."tenantId" = conversation_events."tenantId")
      $p$),
      ('webhook_events', $p$
        provider = 'META' AND "metaAssignment" > 0
        AND EXISTS (SELECT FROM public.whatsapp_connections c
                    WHERE c.id = webhook_events."connectionId"
                      AND c."tenantId" = webhook_events."tenantId")
      $p$),
      ('outbound_messages', $p$
        jsonb_typeof("metaSnapshot") = 'object'
        AND EXISTS (SELECT FROM public.conversation_messages m
                    WHERE m.id = outbound_messages."conversationMessageId"
                      AND m."tenantId" = outbound_messages."tenantId"
                      AND m."connectionId" = outbound_messages."connectionId"
                      AND m."conversationId" = outbound_messages."conversationId"
                      AND m.direction = 'OUTBOUND'
                      AND m.media #>> '{meta,format}' IN ('text','button','list','template'))
      $p$)
    ),
    rules AS (
      SELECT rel, 'SELECT' AS op, scope AS visible, NULL::text AS allowed FROM predicates
      UNION ALL
      SELECT rel, 'INSERT', NULL,
        CASE rel
          WHEN 'webhook_events' THEN format($p$
            ((%s) AND status = 'RECEIVED' AND error IS NULL AND "metaAttempts" = 0
             AND event IN ('TEXT','INTERACTIVE','STATUS') AND payload->>'kind' = event
             AND "dedupeKey" = 'meta:' || (payload->>'dedupe_key')
             AND "dedupeKey" ~ '^meta:[0-9a-f]{64}$'
             AND EXISTS (SELECT FROM public.whatsapp_connections c
                         WHERE c.id = webhook_events."connectionId"
                           AND c."tenantId" = webhook_events."tenantId"
                           AND c.status = 'CONNECTED'
                           AND c."metaAssignment" = webhook_events."metaAssignment"
                           AND c."metaPhoneNumberId" = payload->>'phone_number_id'
                           AND c."metaWabaId" = payload->>'waba_id'))
            OR (provider = 'META' AND status = 'IGNORED' AND error = 'META_QUARANTINED'
                AND "tenantId" IS NULL AND "connectionId" IS NULL AND "metaAssignment" IS NULL AND "metaAttempts" = 0
                AND event IN ('TEXT','INTERACTIVE','STATUS','UNKNOWN','UNSUPPORTED')
                AND "dedupeKey" ~ '^meta:quarantine:[0-9a-f]{64}$'
                AND payload = '{"category":"quarantined"}'::jsonb)
          $p$, scope)
          WHEN 'outbound_messages' THEN format($p$
            (%s) AND "to" ~ '^[1-9][0-9]{6,14}$' AND status = 'PENDING' AND attempts = 0 AND kind = 'TEXT'
            AND EXISTS (SELECT FROM public.whatsapp_connections c
                        WHERE c.id = outbound_messages."connectionId"
                          AND c."tenantId" = outbound_messages."tenantId"
                          AND c.status = 'CONNECTED'
                          AND c."metaAssignment"::text = "metaSnapshot"->>'assignment'
                          AND c."metaWabaId" = "metaSnapshot"->>'wabaId'
                          AND c."metaPhoneNumberId" = "metaSnapshot"->>'phoneNumberId')
          $p$, scope)
          WHEN 'conversations' THEN format($p$(%s) AND status = 'PENDING' AND mode = 'HUMAN'
            AND "unreadCount" = 0 AND context = '{}'::jsonb$p$, scope)
          WHEN 'conversation_messages' THEN format($p$(%s) AND kind = 'TEXT'
            AND ((direction = 'INBOUND' AND status = 'DELIVERED')
                 OR (direction = 'OUTBOUND' AND status = 'PENDING'
                     AND media #>> '{meta,format}' IN ('text','button','list','template')))$p$, scope)
          ELSE scope
        END
      FROM predicates WHERE rel <> 'whatsapp_connections'
      UNION ALL
      SELECT rel, 'UPDATE',
        CASE rel
          WHEN 'conversation_messages' THEN format($p$(%s) AND direction = 'OUTBOUND'
            AND media #>> '{meta,format}' IN ('text','button','list','template')$p$, scope)
          WHEN 'webhook_events' THEN format($p$(%s) AND status = 'RECEIVED'$p$, scope)
          ELSE scope
        END,
        CASE rel
          WHEN 'whatsapp_connections' THEN 'false'
          WHEN 'conversation_messages' THEN format($p$(%s) AND direction = 'OUTBOUND'
            AND media #>> '{meta,format}' IN ('text','button','list','template')$p$, scope)
          ELSE scope
        END
      FROM predicates WHERE rel NOT IN ('whatsapp_contacts','conversation_events')
    )
    SELECT * FROM rules
  LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR %s TO ecommerce_runtime_meta%s%s',
      'meta22_' || lower(rule.op), rule.rel, rule.op,
      CASE WHEN rule.visible IS NOT NULL THEN format(' USING (%s)', rule.visible) ELSE '' END,
      CASE WHEN rule.allowed IS NOT NULL THEN format(' WITH CHECK (%s)', rule.allowed) ELSE '' END);
  END LOOP;
END $policies$;
COMMIT;
