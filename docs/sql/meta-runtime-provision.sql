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
  owner_role oid := 'postgres'::regrole;
  auto_rls oid := to_regprocedure('public.rls_auto_enable()');
  stats_views oid[];
  tables text[] := ARRAY['whatsapp_connections','webhook_events',
    'whatsapp_contacts','conversations','conversation_messages',
    'conversation_events','outbound_messages'];
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY(tables) AND c.relkind = 'r'
        AND c.relrowsecurity AND NOT c.relforcerowsecurity AND c.relowner = owner_role
        AND NOT EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = c.oid)) <> 7
  THEN RAISE EXCEPTION 'Unexpected ownership, RLS or existing policy'; END IF;

  IF has_schema_privilege(target, to_regnamespace('extensions'), 'USAGE')
  THEN RAISE EXCEPTION 'Unexpected USAGE on extensions'; END IF;

  -- The only preexisting relation ACLs tolerated outside the system catalogs:
  -- SELECT on both genuine extension views, unreachable without schema USAGE.
  SELECT array_agg(c.oid) INTO stats_views
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.objsubid = 0
    AND d.refclassid = 'pg_extension'::regclass AND d.refobjsubid = 0 AND d.deptype = 'e'
  JOIN pg_extension e ON e.oid = d.refobjid AND e.extnamespace = n.oid
  WHERE n.nspname = 'extensions' AND e.extname = 'pg_stat_statements'
    AND c.relname IN ('pg_stat_statements','pg_stat_statements_info')
    AND c.relkind = 'v' AND c.relowner = owner_role
    AND NOT has_schema_privilege(target,n.oid,'USAGE')
    AND has_table_privilege(target,c.oid,'SELECT')
    AND NOT has_table_privilege(target,c.oid,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
    AND NOT has_any_column_privilege(target,c.oid,'INSERT,UPDATE,REFERENCES');
  IF cardinality(stats_views) IS DISTINCT FROM 2 THEN stats_views := ARRAY[]::oid[]; END IF;

  -- No implicit trust in a name or a substring of a PL/pgSQL body. The
  -- administrator must pin the complete, separately reviewed definition.
  IF auto_rls IS NOT NULL OR EXISTS (SELECT FROM pg_event_trigger WHERE evtname = 'ensure_rls') THEN
    IF NOT EXISTS (
      SELECT FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      JOIN pg_event_trigger t ON t.evtfoid = p.oid
      WHERE p.oid = auto_rls AND p.proowner = owner_role AND p.prokind = 'f'
        AND p.prorettype = 'event_trigger'::regtype AND p.pronargs = 0 AND NOT p.proretset
        AND p.prosecdef AND p.prosupport = 0 AND l.lanname = 'plpgsql'
        AND p.proconfig = ARRAY['search_path=pg_catalog']
        AND encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex') =
            current_setting('meta_runtime.reviewed_rls_sha256', true)
        AND t.evtname = 'ensure_rls' AND t.evtevent = 'ddl_command_end' AND t.evtenabled = 'O'
        AND pg_get_userbyid(t.evtowner) = current_setting('meta_runtime.reviewed_rls_event_owner', true)
        AND cardinality(t.evttags) = 3 AND t.evttags @> ARRAY['CREATE TABLE','CREATE TABLE AS','SELECT INTO']
        AND NOT EXISTS (SELECT FROM pg_event_trigger other WHERE other.evtfoid = p.oid AND other.oid <> t.oid)
    ) THEN RAISE EXCEPTION 'Unexpected ensure_rls event or unreviewed rls_auto_enable definition'; END IF;
  END IF;

  IF EXISTS (SELECT FROM pg_auth_members WHERE member = target OR
             (roleid = target AND (inherit_option OR set_option)))
     OR has_database_privilege(target, current_database(), 'CREATE')
     OR EXISTS (SELECT FROM pg_namespace WHERE has_schema_privilege(target, oid, 'CREATE'))
     OR EXISTS (
       SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid <> ALL(coalesce(stats_views, ARRAY[]::oid[]))
          AND (c.oid >= 16384 OR n.nspname NOT IN ('pg_catalog','information_schema'))
         AND CASE
           WHEN c.relkind IN ('r','p','v','m','f') THEN
             has_table_privilege(target,c.oid,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
             OR has_any_column_privilege(target,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
           WHEN c.relkind = 'S' THEN has_sequence_privilege(target,c.oid,'USAGE,SELECT,UPDATE')
           ELSE false
         END
     )
  THEN RAISE EXCEPTION 'Unexpected privilege effective through PUBLIC or membership'; END IF;

  -- An invoker wrapper can also expose extension statistics (for example a
  -- parsed SQL body with pre-resolved OIDs). Do not try to parse arbitrary
  -- routines for dependencies. Fail closed on all other reachable routines
  -- outside the PostgreSQL core, including extensions installed in pg_catalog
  -- and functions reached via existing application table triggers.
  IF EXISTS (
    SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (p.prosecdef OR p.oid >= 16384 OR n.nspname NOT IN ('pg_catalog','information_schema'))
      AND (
        ((n.nspname = 'public' OR has_schema_privilege(target,n.oid,'USAGE'))
          AND has_function_privilege(target,p.oid,'EXECUTE'))
        OR EXISTS (
          SELECT FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE t.tgfoid = p.oid AND NOT t.tgisinternal AND t.tgenabled <> 'D'
            AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY(tables)
        )
      )
      AND p.oid IS DISTINCT FROM auto_rls
      AND NOT (
        n.nspname = 'public' AND p.proowner = owner_role AND NOT p.prosecdef
        AND p.prokind = 'f' AND NOT p.proretset AND p.proconfig IS NULL AND p.prosupport = 0
        AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
        AND EXISTS (
          SELECT FROM (VALUES
            ('next_order_number', '25'::oidvector, 'integer'::regtype,
             'ef3ca2147db0743306b0d75db14891eaed10a082cb52ad201ea1c20310cdc022'),
            ('pin_whatsapp_meta_binding', ''::oidvector, 'trigger'::regtype,
             'e87523debbad3728b4f098ad3fbc798c5137f0b85017f4e0c7ef1d1bcf47a901'),
            ('preserve_managed_meta_mode', ''::oidvector, 'trigger'::regtype,
             'dbcf07727fa8f028973ba3fe024735cfc405365eefcce776f38945639c2057ad')
          ) AS reviewed(name,args,result,body_sha256)
          WHERE p.proname = reviewed.name AND p.proargtypes = reviewed.args AND p.prorettype = reviewed.result
            AND encode(sha256(convert_to(replace(p.prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex') = reviewed.body_sha256
        )
      )
  ) THEN RAISE EXCEPTION 'Unexpected privilege effective on an unreviewed routine'; END IF;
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
