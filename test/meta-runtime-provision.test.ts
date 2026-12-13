import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const { Client } = createRequire(import.meta.url)("pg") as {
  Client: new (config: { connectionString: string }) => {
    connect(): Promise<void>;
    end(): Promise<void>;
    query<Row = Record<string, unknown>>(sql: string, params?: string[]): Promise<{ rows: Row[] }>;
  };
};

const script = (name: string) =>
  readFileSync(new URL(`../docs/sql/meta-runtime-${name}.sql`, import.meta.url), "utf8");
const target = "ecommerce_runtime_meta";
const operationalTables = [
  "conversation_events", "conversation_messages", "conversations", "outbound_messages",
  "webhook_events", "whatsapp_connections", "whatsapp_contacts",
];

// Fixture only: recreate the observed behavior, not the hosted function bytes.
const automaticRls = `
  CREATE OR REPLACE FUNCTION public.rls_auto_enable() RETURNS event_trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $body$
  DECLARE cmd record;
  BEGIN
    FOR cmd IN SELECT * FROM pg_event_trigger_ddl_commands()
      WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
        AND object_type IN ('table', 'partitioned table')
    LOOP
      IF cmd.schema_name = 'public' THEN
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', cmd.object_identity);
      END IF;
    END LOOP;
  END;
  $body$;
`;

// Compare effective permissions for existing roles and application tables, not
// literal ACL arrays (explicit grants can materialize default ACL entries).
const existingPrivileges = `
  SELECT r.rolname, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner,
         has_database_privilege(r.oid,current_database(),'CONNECT') AS connect,
         has_database_privilege(r.oid,current_database(),'TEMP') AS temp,
         has_schema_privilege(r.oid,n.oid,'USAGE') AS schema_usage,
         has_schema_privilege(r.oid,n.oid,'CREATE') AS schema_create,
         ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE',
           'REFERENCES','TRIGGER','MAINTAIN']) AS p WHERE has_table_privilege(r.oid,c.oid,p)) AS acl,
         ARRAY(SELECT a.attname || ':' || p FROM pg_attribute a
               CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) AS p
               WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                 AND has_column_privilege(r.oid,c.oid,a.attnum,p)
               ORDER BY a.attnum,p) AS column_acl
  FROM pg_roles r CROSS JOIN pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid
  WHERE r.rolname IN ('postgres','anon','authenticated','service_role')
    AND n.nspname = 'public' AND c.relkind = 'r'
  ORDER BY r.rolname,c.relname
`;

const extensionAndEvent = `
  SELECT jsonb_build_object(
    'database', (SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname = 'postgres'),
    'schema', (SELECT to_jsonb(n) FROM pg_namespace n WHERE nspname = 'extensions'),
    'extension', (SELECT to_jsonb(e) FROM pg_extension e WHERE extname = 'pg_stat_statements'),
    'views', (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.relname) FROM pg_class c
              WHERE c.relnamespace = 'extensions'::regnamespace AND c.relkind = 'v'),
    'event', (SELECT to_jsonb(e) FROM pg_event_trigger e WHERE evtname = 'ensure_rls'),
    'function', (SELECT to_jsonb(p) FROM pg_proc p WHERE p.oid = 'public.rls_auto_enable()'::regprocedure)
  ) AS state
`;

test("Supabase-shaped PostgreSQL 17.12: narrow preflight exceptions and scoped reversal", async t => {
  const fixture = new URL(process.env.META_SUPABASE_FIXTURE_DATABASE_URL ?? "");
  const rootUrl = new URL(process.env.META_SUPABASE_FIXTURE_ROOT_URL ?? "");
  assert.equal(fixture.username, "postgres");
  assert.equal(rootUrl.username, "fixture_root");
  for (const url of [fixture, rootUrl]) {
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/postgres");
    assert(url.port && Number(url.port) >= 49_152);
    assert(!url.search && !url.hash);
  }
  assert.equal(fixture.port, rootUrl.port);
  const root = new Client({ connectionString: rootUrl.href });
  const admin = new Client({ connectionString: fixture.href });
  await root.connect();
  t.after(() => root.end());
  await admin.connect();
  t.after(() => admin.end());
  assert.deepEqual((await admin.query(`
    SELECT current_user, current_setting('server_version_num') AS version,
           current_setting('createrole_self_grant') AS self_grant,
           current_setting('password_encryption') AS password_encryption,
           rolsuper, rolcreaterole
    FROM pg_roles WHERE rolname = current_user
  `)).rows, [{ current_user: "postgres", version: "170012", self_grant: "",
    password_encryption: "scram-sha-256", rolsuper: false, rolcreaterole: true }]);

  await root.query(`
    CREATE SCHEMA extensions AUTHORIZATION postgres;
    CREATE EXTENSION pg_stat_statements WITH SCHEMA extensions;
    ALTER VIEW extensions.pg_stat_statements OWNER TO postgres;
    ALTER VIEW extensions.pg_stat_statements_info OWNER TO postgres;
    GRANT SELECT ON extensions.pg_stat_statements, extensions.pg_stat_statements_info TO PUBLIC;
    GRANT SELECT (subname,subenabled) ON pg_catalog.pg_subscription TO PUBLIC;
    COMMENT ON DATABASE postgres IS 'default administrative connection database';
    ${automaticRls}
    ALTER FUNCTION public.rls_auto_enable() OWNER TO postgres;
    CREATE EVENT TRIGGER ensure_rls ON ddl_command_end
      WHEN TAG IN ('CREATE TABLE','CREATE TABLE AS','SELECT INTO')
      EXECUTE FUNCTION public.rls_auto_enable();
  `);
  await admin.query(`
    DO $$ DECLARE tbl text;
    BEGIN
      FOR tbl IN SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl); END LOOP;
    END $$;
  `);

  const provision = script("provision");
  const revert = script("revert");
  const baseline = (await admin.query(existingPrivileges)).rows;
  assert.equal(baseline.length, 35 * 4);
  const managedObjects = (await admin.query(extensionAndEvent)).rows;
  const { rows: [review] } = await root.query<{ hash: string; owner: string }>(`
    SELECT encode(sha256(convert_to(pg_get_functiondef(evtfoid),'UTF8')),'hex') AS hash,
           pg_get_userbyid(evtowner) AS owner
    FROM pg_event_trigger WHERE evtname = 'ensure_rls'
  `);
  assert.equal(review.owner, "fixture_root"); // Stock PG requires a superuser to own the event.

  async function rejected(change: string, error: RegExp) {
    // Run the script as postgres, with a temporary change from the fixture
    // bootstrap admin. Roll back both the change and the failed provisioning.
    const checks = provision.replace(/^BEGIN;\r?$/m, "").replace(/^COMMIT;\r?$/m, "");
    await root.query("BEGIN");
    try {
      if (change) await root.query(change);
      await root.query("SET LOCAL ROLE postgres");
      await assert.rejects(root.query(checks), error);
    } finally {
      await root.query("ROLLBACK");
    }
    assert.deepEqual((await admin.query("SELECT to_regrole('ecommerce_runtime_meta') AS role")).rows, [{ role: null }]);
  }

  const pin = (connection: InstanceType<typeof Client>) => connection.query(`
    SELECT set_config('meta_runtime.reviewed_rls_sha256',$1,false),
           set_config('meta_runtime.reviewed_rls_event_owner',$2,false)
  `, [review.hash, review.owner]);
  await t.test("rejects missing review, changed body, event identity, and disabled event", async () => {
    await rejected("", /unreviewed rls_auto_enable/);
    await pin(root);
    await rejected(automaticRls.replace("END LOOP;", "END LOOP; NULL;"), /unreviewed rls_auto_enable/);
    await rejected("ALTER EVENT TRIGGER ensure_rls RENAME TO other_event", /Unexpected ensure_rls/);
    await rejected("ALTER EVENT TRIGGER ensure_rls DISABLE", /Unexpected ensure_rls/);
  });
  await t.test("rejects extensions USAGE, substituted views, and unrelated table grants", async () => {
    await rejected("GRANT USAGE ON SCHEMA extensions TO PUBLIC", /Unexpected USAGE on extensions/);
    await rejected("ALTER VIEW extensions.pg_stat_statements OWNER TO fixture_root", /Unexpected privilege effective/);
    await rejected("GRANT SELECT (id) ON public.users TO PUBLIC", /Unexpected privilege effective/);
  });
  await t.test("rejects reachable definer, invoker wrapper and an indirectly fired trigger", async () => {
    await rejected(
      "CREATE FUNCTION public.fixture_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
      /unreviewed routine/,
    );
    await rejected(
      "CREATE FUNCTION public.fixture_stats_wrapper() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM extensions.pg_stat_statements_info)",
      /unreviewed routine/,
    );
    await rejected(`
      CREATE SCHEMA fixture_private;
      CREATE FUNCTION fixture_private.fixture_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog AS 'BEGIN RETURN NEW; END;';
      CREATE TRIGGER fixture_indirect BEFORE UPDATE ON public.whatsapp_connections
        FOR EACH ROW EXECUTE FUNCTION fixture_private.fixture_trigger();
    `, /unreviewed routine/);
  });

  await pin(admin);
  await admin.query(provision);
  const password = randomUUID();
  const workerUrl = new URL(fixture.href);
  workerUrl.username = target;
  workerUrl.password = password;
  const worker = new Client({ connectionString: workerUrl.href });
  try {
    await admin.query(`ALTER ROLE ${target} PASSWORD '${password}'`);
    await worker.connect();
    await t.test("limited login, exact scope, extension and event are inaccessible", async () => {
      assert.deepEqual((await worker.query(`
        SELECT session_user, current_user, rolcanlogin,
               rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication AS privileged,
               has_schema_privilege('public','CREATE') AS public_create,
               has_schema_privilege('extensions','USAGE') AS extension_usage,
               has_database_privilege('postgres','CONNECT') AS postgres_connect,
               has_database_privilege('postgres','TEMP') AS postgres_temp,
               has_database_privilege('template1','CONNECT') AS template_connect
        FROM pg_roles WHERE rolname = current_user
      `)).rows, [{ session_user: target, current_user: target, rolcanlogin: true, privileged: false,
        public_create: false, extension_usage: false, postgres_connect: true, postgres_temp: true, template_connect: true }]);
      assert.deepEqual((await worker.query(`
        SELECT rolname FROM pg_roles WHERE rolname <> current_user
          AND (pg_has_role(oid,'MEMBER') OR pg_has_role(oid,'USAGE') OR pg_has_role(oid,'SET'))
      `)).rows, []);
      assert.deepEqual((await worker.query(`
        SELECT relname, row_security_active(c.oid) AS rls
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND has_any_column_privilege(c.oid,'SELECT')
        ORDER BY relname
      `)).rows, operationalTables.map(relname => ({ relname, rls: true })));
      assert.deepEqual((await worker.query(`
        SELECT relname FROM pg_class c WHERE relnamespace = 'extensions'::regnamespace
          AND has_table_privilege(c.oid,'SELECT') ORDER BY relname
      `)).rows, ["pg_stat_statements", "pg_stat_statements_info"].map(relname => ({ relname })));
      assert.deepEqual((await admin.query(`
        SELECT count(*)::int AS policies, array_agg(DISTINCT tablename::text ORDER BY tablename::text) AS tables
        FROM pg_policies WHERE schemaname = 'public' AND roles = ARRAY['ecommerce_runtime_meta']::name[]
      `)).rows, [{ policies: 18, tables: operationalTables }]);
      assert.deepEqual((await worker.query(`
        SELECT has_column_privilege('pg_catalog.pg_subscription','subname','SELECT') AS visible,
               has_column_privilege('pg_catalog.pg_subscription','subconninfo','SELECT') AS connection_info
      `)).rows, [{ visible: true, connection_info: false }]);
      for (const sql of [
        "SELECT * FROM extensions.pg_stat_statements",
        "SELECT * FROM extensions.pg_stat_statements_info",
        "SELECT * FROM extensions.pg_stat_statements(true)",
        "SET ROLE postgres",
        "ALTER FUNCTION public.rls_auto_enable() SET search_path TO public",
        "ALTER EVENT TRIGGER ensure_rls DISABLE",
        "CREATE TABLE public.fixture_forbidden (id int)",
      ]) await assert.rejects(worker.query(sql), { code: "42501" });
      await assert.rejects(worker.query("SELECT public.rls_auto_enable()"), /trigger functions can only be called as triggers/);
    });

    await t.test("temporary variants cannot change public objects; administrator auto-RLS still runs", async () => {
      await worker.query("BEGIN");
      try {
        await worker.query(`
          CREATE TEMP TABLE whatsapp_connections (id int);
          CREATE TEMP TABLE fixture_as AS SELECT 1 AS id;
          SELECT 1 AS id INTO TEMP fixture_into;
        `);
        assert.deepEqual((await worker.query(`
          SELECT relname,relrowsecurity FROM pg_class WHERE relnamespace = pg_my_temp_schema() ORDER BY relname
        `)).rows, ["fixture_as", "fixture_into", "whatsapp_connections"].map(relname => ({ relname, relrowsecurity: false })));
        assert.deepEqual((await admin.query(existingPrivileges)).rows, baseline);
      } finally {
        await worker.query("ROLLBACK");
      }
      await admin.query("BEGIN");
      try {
        await admin.query(`
          CREATE TABLE public.fixture_table (id int);
          CREATE TABLE public.fixture_as AS SELECT 1 AS id;
          SELECT 1 AS id INTO public.fixture_into;
        `);
        assert.deepEqual((await admin.query(`
          SELECT relname,relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace
            AND relname IN ('fixture_as','fixture_into','fixture_table') ORDER BY relname
        `)).rows, ["fixture_as", "fixture_into", "fixture_table"].map(relname => ({ relname, relrowsecurity: true })));
      } finally {
        await admin.query("ROLLBACK");
      }
    });
  } finally {
    await worker.end();
    await admin.query(revert);
  }
  assert.deepEqual((await admin.query(existingPrivileges)).rows, baseline);
  assert.deepEqual((await admin.query(extensionAndEvent)).rows, managedObjects);
  assert.deepEqual((await admin.query(`
    SELECT to_regrole('ecommerce_runtime_meta') AS role, (SELECT count(*)::int FROM pg_policies) AS policies
  `)).rows, [{ role: null, policies: 0 }]);
});
