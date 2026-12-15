import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import https from "node:https";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { test } from "node:test";
import { hashPassword } from "better-auth/crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { GET as listInternal, POST as createInternal } from "../src/app/api/admin/templates/route";
import { GET as listOfficial, POST as submitOfficial } from "../src/app/api/admin/templates/meta/[connectionId]/route";
import { getAuth } from "../src/lib/auth/auth";
import { defaultConfig } from "../src/lib/flows/types";
import { metaOptions, type MetaDraft } from "../src/lib/flows/meta-preview";
import { createOrder } from "../src/lib/commerce/service";
import { getConversation } from "../src/lib/whatsapp/conversations";
import { managedCredential } from "../src/lib/whatsapp/meta/managed-credentials";
import { normalize } from "../src/lib/whatsapp/meta/events";
import { verifyManagedMetaAsset, verifyManagedTemplate } from "../src/lib/whatsapp/meta/managed-graph";
import { lockConnection, sendManagedMetaOutbound } from "../src/lib/whatsapp/meta/outbox";
import { managedOnboardingEnabled, metaProfile } from "../src/lib/whatsapp/meta/profile";
import { hmac } from "../src/lib/whatsapp/meta/security";
import { receiveMeta, verifyMeta } from "../src/lib/whatsapp/meta/webhook";
import { drainMeta, nextMetaWake } from "../src/lib/whatsapp/meta/worker";
import { approveManagedMeta, createMetaConnection, disconnectConnection, listConnections, selectPrimaryConnection, verifyConnection } from "../src/lib/whatsapp/service";

const settings = { appId: "1000", appSecret: "a".repeat(32), version: "v27.0" };
const makeAsset = (value: number) => ({
  wabaId: `${value}001`, phoneNumberId: `${value}002`, number: `1555555010${value}`,
  token: `mock_only_no_external_validity_${value}`,
});
const assetA = makeAsset(1);
const assetB = makeAsset(2);
const betaSettings = { ...settings, appId: "1460613475453846", version: "v25.0" };
const betaAsset = {
  ...assetA, wabaId: "1618870733603299", phoneNumberId: "1396653606873901", number: "15551386246",
};

// The driver ships without declarations. Describe only its simple-query API used by this fixture.
const { Client } = createRequire(import.meta.url)("pg") as {
  Client: new (config: { connectionString: string }) => {
    connect(): Promise<void>;
    end(): Promise<void>;
    query<Row = Record<string, unknown>>(sql: string, params?: string[]): Promise<{ rows: Row[] }>;
  };
};

function graphFixture(asset: typeof assetA, overrides: {
  valid?: boolean;
  subscribed?: boolean;
  status?: string;
  extraTarget?: string;
  codeVerificationStatus?: string;
  hostPlatform?: string;
  expiresAt?: number;
  dataAccessExpiresAt?: number;
  overrideCallback?: string;
  reportedPhoneNumberId?: string;
  issuerAppId?: string;
} = {}, config = settings) {
  return (url: URL, credential: string) => {
    assert.equal(url.origin, "https://graph.facebook.com");
    const path = url.pathname.replace(`/${config.version}/`, "");
    if (path === "debug_token") {
      assert.equal(credential, `${config.appId}|${config.appSecret}`);
      assert.equal(url.searchParams.get("input_token"), asset.token);
      return Promise.resolve({ data: {
        app_id: overrides.issuerAppId ?? config.appId, is_valid: overrides.valid ?? true,
        expires_at: overrides.expiresAt ?? 0, data_access_expires_at: overrides.dataAccessExpiresAt ?? 0,
        granular_scopes: ["whatsapp_business_management", "whatsapp_business_messaging"].map(scope => ({
          scope, target_ids: overrides.extraTarget ? [asset.wabaId, overrides.extraTarget] : [asset.wabaId],
        })),
      } });
    }
    assert.equal(credential, asset.token);
    if (path === `${asset.wabaId}/phone_numbers`) return Promise.resolve({ data: [{
      id: overrides.reportedPhoneNumberId ?? asset.phoneNumberId, status: overrides.status ?? "CONNECTED",
      code_verification_status: overrides.codeVerificationStatus ?? "VERIFIED",
      host_platform: overrides.hostPlatform ?? "CLOUD_API", display_phone_number: `+${asset.number}`,
    }] });
    if (path === `${asset.wabaId}/subscribed_apps`) {
      return Promise.resolve({ data: overrides.subscribed === false ? [] : [{
        whatsapp_business_api_data: { id: config.appId }, override_callback_uri: overrides.overrideCallback,
      }] });
    }
    throw new Error("Unexpected mocked Graph request");
  };
}

test("verificación Graph sin red: token acotado, pertenencia, suscripción y plantilla", async () => {
  const production = { NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "production" } as const;
  assert.equal(managedOnboardingEnabled(production), true);
  assert.equal(managedOnboardingEnabled({ ...production, VERCEL_ENV: "preview" }), false);
  assert.equal(managedOnboardingEnabled({ ...production, META_MANAGED_ONBOARDING_ENABLED: "false" }), false);
  assert.deepEqual(await verifyManagedMetaAsset(assetA, settings, graphFixture(assetA)), { number: assetA.number, expiresAt: null });
  for (const invalid of [{ valid: false }, { status: "PENDING" }, { subscribed: false }, { extraTarget: assetB.wabaId }]) {
    await assert.rejects(verifyManagedMetaAsset(assetA, settings, graphFixture(assetA, invalid)));
  }
  await assert.rejects(verifyManagedMetaAsset({ ...assetA, phoneNumberId: assetB.phoneNumberId }, settings, graphFixture(assetA)));
  const template = { type: "template", name: "confirmed", language: "es_PE" } as const;
  const readTemplate = (text: string) => async (url: URL) => {
    assert.equal(url.pathname, `/${settings.version}/${assetA.wabaId}/message_templates`);
    return { data: [{ name: template.name, language: template.language, status: "APPROVED", components: [{ type: "BODY", text }] }] };
  };
  assert.deepEqual(await verifyManagedTemplate(assetA.wabaId, assetA.token, template, settings, readTemplate("Hola")), template);
  await assert.rejects(verifyManagedTemplate(assetA.wabaId, assetA.token, template, settings, readTemplate("Hola {{1}}")));
});

test("Graph BETA sin red: EXPIRED solo para el número oficial y el tenant autorizado", async t => {
  const previousEnv = process.env;
  t.after(() => { process.env = previousEnv; });
  process.env = {
    NODE_ENV: "production",
    VERCEL: "1", VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production",
    VERCEL_PROJECT_PRODUCTION_URL: "ventas.onetouch.com.pe", META_PROJECT_HOST: "ventas.onetouch.com.pe",
    META_MANAGED_BETA_TEST_TENANT_ID: "beta-tenant",
  };
  const beta = { ...betaAsset, tenantId: "beta-tenant" };
  const expired = { codeVerificationStatus: "EXPIRED" };
  const rejectBeta = (asset = beta, config = betaSettings) =>
    assert.rejects(verifyManagedMetaAsset(asset, config, graphFixture(asset, expired, config)), /no está verificado/);

  await rejectBeta();
  process.env.META_MANAGED_BETA_TEST_NUMBER_ENABLED = "false";
  await rejectBeta();
  process.env.META_MANAGED_BETA_TEST_NUMBER_ENABLED = "true";
  assert.deepEqual(await verifyManagedMetaAsset(beta, betaSettings, graphFixture(beta, expired, betaSettings)),
    { number: beta.number, expiresAt: null });
  for (const asset of [
    { ...beta, tenantId: "otro-tenant" }, { ...beta, wabaId: assetA.wabaId },
    { ...beta, phoneNumberId: assetA.phoneNumberId }, { ...beta, number: assetA.number },
  ]) await rejectBeta(asset);
  await rejectBeta(beta, settings);
  const { tenantId, ...withoutTenant } = beta;
  await assert.rejects(verifyManagedMetaAsset(withoutTenant, betaSettings, graphFixture(beta, expired, betaSettings)), /no está verificado/);

  for (const invalid of [
    { codeVerificationStatus: "NOT_VERIFIED" }, { status: "PENDING" }, { hostPlatform: "ON_PREMISE" },
    { extraTarget: assetA.wabaId }, { valid: false }, { issuerAppId: settings.appId },
    { expiresAt: 1 }, { dataAccessExpiresAt: 1 }, { reportedPhoneNumberId: assetA.phoneNumberId },
    { subscribed: false }, { overrideCallback: "https://example.invalid/callback" },
  ]) {
    await assert.rejects(verifyManagedMetaAsset(beta, betaSettings, graphFixture(beta, { ...expired, ...invalid }, betaSettings)));
  }
  assert.deepEqual(await verifyManagedMetaAsset(assetA, settings, graphFixture(assetA)), { number: assetA.number, expiresAt: null });
  delete process.env.META_MANAGED_BETA_TEST_TENANT_ID;
  await rejectBeta();
  process.env.META_MANAGED_BETA_TEST_TENANT_ID = tenantId;
  process.env.VERCEL_ENV = "preview";
  await rejectBeta();
});

test("Meta comercial bajo ACL/RLS: dos tenants, concurrencia, envío y Checkout manual", async t => {
  const fixture = new URL(process.env.META_MANAGED_TEST_DATABASE_URL ?? "");
  assert.equal(fixture.hostname, "127.0.0.1");
  assert.equal(fixture.pathname, "/postgres");
  assert.equal(fixture.username, "postgres");
  assert(fixture.port && Number(fixture.port) >= 49_152);
  assert(!fixture.search && !fixture.hash);
  const dbRole = "ecommerce_runtime_meta";
  const marker = "f3589546-acc2-4199-a933-ae140b92af30";
  const runtime = new URL(fixture);
  runtime.username = dbRole;
  const runtimePassword = randomUUID();
  runtime.password = runtimePassword;
  const testEnv = {
    DATABASE_URL: fixture.href, META_MANAGED_ONBOARDING_ENABLED: "true", NODE_ENV: "test",
    WHATSAPP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    META_APP_ID: settings.appId, META_APP_SECRET: settings.appSecret, META_GRAPH_VERSION: settings.version,
    META_M42_ENABLE_INGRESS: "false", META_M42_ENABLE_PROCESSING: "false", META_M42_APPROVE_ONE_SEND: "false",
  };
  const oldEnv = { ...process.env };
  Object.assign(process.env, testEnv);
  delete process.env.VERCEL;
  // Production uses one connection per instance; the fixture permits two concurrent transactions.
  const clients = globalThis as typeof globalThis & { prisma?: PrismaClient; metaPrisma?: PrismaClient };
  const previousPrisma = clients.prisma;
  const previousMetaPrisma = clients.metaPrisma;
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: fixture.href, max: 2 }) });
  clients.prisma = db;
  const admin = new Client({ connectionString: fixture.href });
  await admin.connect();
  assert.equal((await admin.query("SHOW server_version_num")).rows[0].server_version_num, "170012");
  await admin.query(`
    DO $$ DECLARE table_name text;
    BEGIN
      FOR table_name IN SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name); END LOOP;
    END $$;
  `);
  const script = (name: string) => readFileSync(new URL(`../docs/sql/meta-runtime-${name}.sql`, import.meta.url), "utf8");
  async function rejectsExtraPrivilege(install: string, remove: string) {
    await admin.query(install);
    try {
      await assert.rejects(admin.query(script("provision")), /Unexpected privilege effective/);
    } finally {
      await admin.query("ROLLBACK");
      await admin.query(remove);
    }
    assert.equal((await admin.query("SELECT to_regrole($1) AS role", [dbRole])).rows[0].role, null);
  }
  await rejectsExtraPrivilege("GRANT SELECT (id) ON public.users TO PUBLIC", "REVOKE SELECT (id) ON public.users FROM PUBLIC");
  await rejectsExtraPrivilege(
    "CREATE FUNCTION public.phase221_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS 'SELECT 1'",
    "DROP FUNCTION public.phase221_definer()",
  );
  await admin.query(script("provision"));
  await db.$executeRawUnsafe(`ALTER ROLE ${dbRole} PASSWORD '${runtimePassword}'`);
  await db.$executeRawUnsafe(`COMMENT ON DATABASE postgres IS 'ecommerce-meta-managed:${marker}'`);
  const workerDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtime.href, max: 2 }) });
  clients.metaPrisma = workerDb;
  const tenants: string[] = [];
  const users: string[] = [];
  const receivedKeys = new Set<string>();
  t.after(async () => {
    process.env = oldEnv;
    clients.prisma = previousPrisma;
    clients.metaPrisma = previousMetaPrisma;
    await workerDb.$disconnect();
    await db.webhookEvent.deleteMany({ where: { dedupeKey: { in: [...receivedKeys] } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await admin.query(script("revert"));
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM pg_roles WHERE rolname = $1", [dbRole])).rows[0].count, 0);
    await admin.query("COMMENT ON DATABASE postgres IS NULL");
    await admin.end();
    await db.$disconnect();
  });

  async function owner() {
    const tenant = await db.tenant.create({ data: { name: "Meta fixture", slug: randomUUID() } });
    tenants.push(tenant.id);
    const user = await db.user.create({
      data: { name: "Fixture", email: `${randomUUID()}@example.invalid`, memberships: { create: { tenantId: tenant.id, role: "OWNER" } } },
    });
    users.push(user.id);
    return { userId: user.id, tenantId: tenant.id, role: "OWNER" as const };
  }
  const a = await owner();
  const b = await owner();
  const legacy = await db.whatsAppConnection.create({
    data: { tenantId: a.tenantId, name: "Wasender existente", provider: "WASENDER", status: "CONNECTED",
      isPrimary: true, credentials: "unchanged-fixture", webhookId: randomUUID() },
  });
  for (const [name, number, synthetic] of [["Meta legacy", "9031", false], ["Meta sintético", "92031", true]] as const) {
    await db.whatsAppConnection.create({
      data: { tenantId: b.tenantId, name, provider: "META", status: "CONNECTED", metaAssignment: 1,
        metaWabaId: "90031", metaPhoneNumberId: number, metaSynthetic: synthetic,
        credentials: "other-profile-fixture", webhookId: randomUUID() },
    });
  }
  const start = (actor: typeof a, asset: typeof assetA, name = "Meta independiente") => createMetaConnection(actor, {
    provider: "META", name, wabaId: asset.wabaId, phoneNumberId: asset.phoneNumberId,
  });
  const [pendingA, pendingB] = await Promise.all([start(a, assetA), start(b, assetB)]);
  assert.equal(pendingA.status, "PENDING");
  assert.equal(pendingB.status, "PENDING");
  assert.equal(pendingA.metaPhoneNumberId, null);
  assert.equal(pendingB.metaPhoneNumberId, null);
  await assert.rejects(db.whatsAppConnection.update({
    where: { id: legacy.id }, data: { metaCredentialExpiresAt: new Date() },
  }), /whatsapp_managed_meta_identity/);
  await assert.rejects(db.whatsAppConnection.update({
    where: { id: pendingA.id }, data: { metaManaged: false },
  }), /Meta connection onboarding mode is immutable/);
  const approve = (actor: typeof a, connection: { id: string; metaAssignment: number | null }, asset: typeof assetA) =>
    approveManagedMeta({ ...asset, tenantId: actor.tenantId, connectionId: connection.id, assignment: connection.metaAssignment },
      settings, (request, config) => verifyManagedMetaAsset(request, config, graphFixture(asset)));
  await assert.rejects(approve(b, pendingA, assetA), /no encontrada/);
  await assert.rejects(selectPrimaryConnection(a, pendingA.id), /verificada/);

  await t.test("BETA PostgreSQL: aprueba la fila del tenant autorizado y conserva las otras solicitudes", async betaTest => {
    const betaA = await start(a, betaAsset, "Meta BETA");
    const betaB = await start(b, betaAsset, "Meta BETA");
    betaTest.after(async () => {
      await db.whatsAppConnection.deleteMany({ where: { id: { in: [betaA.id, betaB.id] } } });
    });
    const before = process.env;
    process.env = {
      ...before, VERCEL: "1", VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "ventas.onetouch.com.pe", META_PROJECT_HOST: "ventas.onetouch.com.pe",
      META_MANAGED_BETA_TEST_NUMBER_ENABLED: "true", META_MANAGED_BETA_TEST_TENANT_ID: a.tenantId,
    };
    try {
      const approveExpired = (actor: typeof a, connection: typeof betaA, asset: typeof assetA) =>
        approveManagedMeta({ ...asset, tenantId: actor.tenantId, connectionId: connection.id, assignment: null },
          betaSettings, (request, config) =>
            verifyManagedMetaAsset(request, config, graphFixture(asset, { codeVerificationStatus: "EXPIRED" }, config)));
      await assert.rejects(approveExpired(b, betaB, betaAsset), /no está verificado/);
      await assert.rejects(approveExpired(b, pendingB, assetB), /no está verificado/);
      assert.deepEqual(await approveExpired(a, betaA, betaAsset), {
        id: betaA.id, status: "CONNECTED", assignment: 1, verifiedPhone: betaAsset.number,
      });
      for (const pending of [betaB, pendingB]) {
        const row = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: pending.id } });
        assert.equal(row.status, "PENDING");
        assert.equal(row.metaAssignment, null);
      }
    } finally {
      process.env = before;
    }
  });

  await t.test("Plantillas oficiales y catálogo interno: sesión, tenant, permisos y Graph simulado", async fixtureTest => {
    const templateAsset = makeAsset(3);
    const otherTemplateAsset = makeAsset(4);
    const templateA = await start(a, templateAsset, "Plantillas A");
    const templateB = await start(b, otherTemplateAsset, "Plantillas B");
    await approve(a, templateA, templateAsset);
    await approve(b, templateB, otherTemplateAsset);
    const connectionA = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: templateA.id } });
    const connectionB = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: templateB.id } });
    fixtureTest.after(async () => {
      await db.whatsAppConnection.deleteMany({ where: { id: { in: [connectionA.id, connectionB.id] } } });
    });
    const origin = "http://localhost:3000";
    Object.assign(process.env, {
      BETTER_AUTH_SECRET: `fixture-${randomUUID()}`, BETTER_AUTH_URL: origin, NEXT_PUBLIC_APP_URL: origin,
      AUTH_COOKIES_SECURE: "false", META_MANAGED_SEND_ENABLED: "false", META_MANAGED_PROCESSING_ENABLED: "false",
    });
    async function login(tenantId: string, role: "OWNER" | "OPERATOR") {
      const password = `fixture-${randomUUID()}`;
      const user = await db.user.create({ data: {
        name: "Fixture", email: `${randomUUID()}@example.invalid`, activeTenantId: tenantId,
        memberships: { create: { tenantId, role } },
      } });
      users.push(user.id);
      await db.account.create({
        data: { providerId: "credential", accountId: user.id, userId: user.id, password: await hashPassword(password) },
      });
      const response = await getAuth().api.signInEmail({ body: { email: user.email, password }, asResponse: true });
      assert.equal(response.status, 200);
      const cookie = response.headers.getSetCookie().find(value => value.startsWith("better-auth.session_token="))?.split(";")[0];
      assert(cookie);
      return cookie;
    }
    const ownerCookie = await login(a.tenantId, "OWNER");
    const operatorCookie = await login(a.tenantId, "OPERATOR");
    const ownerBCookie = await login(b.tenantId, "OWNER");
    function admin(path: string, cookie: string, input?: unknown) {
      return new Request(`${origin}/api/admin/templates${path}`, {
        headers: { cookie, "content-type": "application/json", origin }, method: input ? "POST" : "GET",
        body: input ? JSON.stringify(input) : undefined,
      });
    }
    const context = (connectionId = connectionA.id) => ({ params: Promise.resolve({ connectionId }) });
    const input = { name: "pedido_listo", language: "es", category: "UTILITY", body: "Tu pedido ya está listo para recoger." };
    type Remote = { id: string; name: string; status: string; category: string; language: string; components: { type: string; text: string }[] };
    const remote: Remote[] = ["APPROVED", "REJECTED"].map((status, index) => ({
      id: `${101 + index}`, name: `existing_${index}`, status, category: "UTILITY", language: "es",
      components: [{ type: "BODY", text: "Plantilla oficial existente" }],
    }));
    const calls: string[] = [];
    let writeCount = 0;
    let nextId = 700;
    let result: "success" | "lost" | "lost_empty" | "duplicate" | "rejected" = "success";
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let breakLookup = false;
    const requestMock = fixtureTest.mock.method(https, "request", ((url: URL,
      options: { method: string; headers: { Authorization: string }; signal: AbortSignal },
      callback: (response: Readable) => void,
    ) => {
      assert.equal(url.origin, "https://graph.facebook.com");
      const other = url.pathname === `/v27.0/${otherTemplateAsset.wabaId}/message_templates`;
      const asset = other ? otherTemplateAsset : templateAsset;
      assert.equal(url.pathname, `/v27.0/${asset.wabaId}/message_templates`);
      assert.equal(options.headers.Authorization, `Bearer ${asset.token}`);
      assert.match(url.searchParams.get("appsecret_proof") ?? "", /^[a-f0-9]{64}$/);
      const client = new EventEmitter();
      function reply(statusCode: number, data: unknown) {
        callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), { statusCode }));
      }
      return Object.assign(client, {
        end(payload?: string) {
          queueMicrotask(() => {
            void (async () => {
              const name = url.searchParams.get("name");
              const after = url.searchParams.get("after");
              calls.push(`${options.method}:${name ?? after ?? ""}`);
              if (options.method === "GET") {
                if (other) return reply(200, { data: [{ ...remote[0], id: "200", name: "otro_negocio" }] });
                if (breakLookup) return reply(503, {});
                if (name) return reply(200, { data: remote.filter(row => row.name === name) });
                if (after) return reply(200, { data: remote.slice(1) });
                return reply(200, { data: remote.slice(0, 1), paging: { next: "https://ignored.invalid/private", cursors: { after: "cursor-2" } } });
              }
              writeCount++;
              const body = JSON.parse(payload ?? "");
              assert.deepEqual(body, {
                name: body.name, language: input.language, category: input.category,
                components: [{ type: "BODY", text: input.body }],
              });
              if (body.name === "concurrente") { entered.resolve(); await released.promise; }
              if (result === "rejected") return reply(400, { error: { message: `${templateAsset.token} raw upstream detail` } });
              if (result === "duplicate") return reply(400, { error: { code: 100, error_subcode: 2388024 } });
              if (result === "lost_empty") return client.emit("error", new Error(templateAsset.token));
              const created = { ...body, id: `${nextId++}`, status: "PENDING", category: "MARKETING" };
              remote.push(created);
              if (result === "lost") return client.emit("error", new Error(templateAsset.token));
              reply(200, { id: created.id, status: created.status, category: created.category });
            })().catch(error => client.emit("error", error));
          });
        },
      });
    }) as unknown as typeof https.request);
    syncBuiltinESMExports();
    fixtureTest.after(() => { requestMock.mock.restore(); syncBuiltinESMExports(); });

    const post = (name: string = input.name, cookie = ownerCookie, id = connectionA.id) =>
      submitOfficial(admin(`/meta/${id}`, cookie, { ...input, name }), context(id));
    const get = (query = "", cookie = ownerCookie, id = connectionA.id) =>
      listOfficial(admin(`/meta/${id}${query}`, cookie), context(id));
    assert.equal((await get("", "")).status, 401);
    assert.equal((await get("", ownerBCookie)).status, 404);
    assert.equal((await post(input.name, ownerCookie, connectionB.id)).status, 404);
    assert.equal((await post(input.name, operatorCookie)).status, 403);
    for (const fields of [{ category: "AUTHENTICATION" }, { body: "Hola {{1}}" }, { body: "x".repeat(1025) }, { components: [] }]) {
      assert.equal((await submitOfficial(admin("/meta/test", ownerCookie, { ...input, ...fields }), context())).status, 400);
    }
    await db.whatsAppConnection.update({ where: { id: connectionA.id }, data: { metaCredentialExpiresAt: new Date(1) } });
    assert.deepEqual(await (await get()).json(), {
      code: "INACTIVE_CONNECTION", error: "La conexión Meta está inactiva o su credencial está vencida.",
    });
    assert.equal((await post()).status, 409);
    assert.equal(calls.length, 0);
    await db.whatsAppConnection.update({ where: { id: connectionA.id }, data: { metaCredentialExpiresAt: connectionA.metaCredentialExpiresAt } });

    const internalInput = { name: "Texto interno", type: "MESSAGE", content: "Para el flujo local" };
    const internal = await createInternal(admin("", ownerCookie, internalInput));
    assert.equal(internal.status, 201);
    const internalId = (await internal.json()).template.id;
    assert.equal(calls.length, 0);
    const otherCatalog = await (await get("", ownerBCookie, connectionB.id)).json();
    assert.deepEqual(otherCatalog.templates.map((row: Remote) => row.name), ["otro_negocio"]);
    const first = await get("", operatorCookie);
    assert.equal(first.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await first.json(), {
      templates: [{ id: "101", name: "existing_0", language: "es", status: "APPROVED", category: "UTILITY", body: "Plantilla oficial existente" }],
      nextCursor: "cursor-2",
    });
    const second = await (await get("?after=cursor-2")).json();
    assert.equal(second.templates[0].status, "REJECTED");
    assert.equal(second.nextCursor, null);
    const created = await post();
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), {
      template: { ...input, id: "700", status: "PENDING", category: "MARKETING" }, existing: false,
    });
    assert.equal((await post()).status, 200);
    assert.equal(writeCount, 1);
    const unchanged = await (await listInternal(admin("", ownerCookie))).json();
    assert.deepEqual(unchanged.templates.map((template: { id: string; content: string }) =>
      [template.id, template.content]), [[internalId, internalInput.content]]);

    result = "lost";
    const lost = await post("respuesta_perdida");
    assert.equal(lost.status, 502);
    const lostBody = await lost.text();
    assert.match(lostBody, /UNCONFIRMED/);
    assert(!lostBody.includes(templateAsset.token));
    assert.equal((await (await get("?name=respuesta_perdida&language=es")).json()).templates[0].id, "701");
    const replay = await post("respuesta_perdida");
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).template.id, "701");
    assert.equal(writeCount, 2);

    result = "lost_empty";
    assert.equal((await post("no_confirmada")).status, 502);
    breakLookup = true;
    assert.equal((await post("no_confirmada")).status, 502);
    assert.equal(writeCount, 3);
    breakLookup = false;
    result = "success";
    assert.equal((await post("no_confirmada")).status, 201);
    assert.deepEqual(calls.slice(-2), ["GET:no_confirmada", "POST:"]);

    result = "rejected";
    const rejected = await post("no_valida");
    assert.equal(rejected.status, 422);
    assert(!/raw upstream detail|mock_only/.test(await rejected.text()));
    result = "duplicate";
    assert.equal((await (await post("duplicado_en_meta")).json()).code, "DUPLICATE");

    result = "success";
    const concurrent = post("concurrente");
    try {
      await entered.promise;
      assert.equal((await (await post("concurrente")).json()).code, "IN_PROGRESS");
    } finally {
      released.resolve();
    }
    assert.equal((await concurrent).status, 201);
    assert.equal(remote.filter(row => row.name === "concurrente").length, 1);
  });

  const host = "one-touch-ecommerce.vercel.app";
  const poolHost = "aws-1-us-west-2.pooler.supabase.com";
  Object.assign(process.env, {
    VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: host, META_PROJECT_HOST: host,
    META_MANAGED_INGRESS_ENABLED: "true", META_DB_HOST: poolHost, META_DB_USER: `${dbRole}.fixture`,
    META_DB_MARKER: marker, META_DATABASE_CA_CERT: "-----BEGIN CERTIFICATE-----\nfixture",
    // SQL traffic is pinned to the loopback clients above. This only satisfies profile parsing.
    DATABASE_URL: `postgresql://${dbRole}.fixture:placeholder@${poolHost}:6543/postgres?sslmode=verify-full`,
    META_MANAGED_PROCESSING_ENABLED: "true", META_MANAGED_SEND_ENABLED: "true",
  });
  delete process.env.META_DATABASE_URL;
  const profile = metaProfile();
  assert(profile?.kind === "managed");
  const raw = new Client({ connectionString: runtime.href });
  await raw.connect();
  try {
    const { rows: [identity] } = await raw.query(`
      SELECT session_user, current_user, row_security_active('public.whatsapp_connections') AS rls,
             NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication
                  OR has_schema_privilege('public','CREATE')) AS limited
      FROM pg_roles WHERE rolname = current_user`);
    assert.deepEqual(identity, { session_user: dbRole, current_user: dbRole, rls: true, limited: true });
    const { rows: readable } = await raw.query<{ relname: string; columns: string[] }>(`
      SELECT c.relname, array_agg(a.attname::text ORDER BY a.attname) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_column_privilege(c.oid,a.attnum,'SELECT')
      GROUP BY c.relname ORDER BY c.relname`);
    assert.deepEqual(readable.map(row => row.relname), ["conversation_events", "conversation_messages", "conversations",
      "outbound_messages", "webhook_events", "whatsapp_connections", "whatsapp_contacts"]);
    assert.deepEqual(readable.find(row => row.relname === "whatsapp_connections")?.columns.sort(),
      "id tenantId provider status verifiedPhone metaSynthetic metaManaged metaAssignment metaWabaId metaPhoneNumberId metaCredentialRef metaCredentialExpiresAt"
        .split(" ").sort());
    const { rows: grants } = await raw.query<{ relname: string; priv: string; columns: string[] }>(`
      SELECT c.relname, p.priv, array_agg(a.attname::text ORDER BY a.attname) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      CROSS JOIN (VALUES ('INSERT'),('UPDATE'),('REFERENCES')) p(priv)
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_column_privilege(c.oid,a.attnum,p.priv)
      GROUP BY c.relname,p.priv`);
    const expected = {
      "whatsapp_connections UPDATE": "updatedAt",
      "whatsapp_contacts INSERT": "id tenantId connectionId externalId phone addressingMode createdAt updatedAt",
      "conversations INSERT": "id tenantId connectionId contactId status mode lastMessageAt unreadCount context createdAt updatedAt",
      "conversations UPDATE": "status mode lastMessage lastMessageAt unreadCount updatedAt",
      "conversation_messages INSERT": "id tenantId connectionId conversationId externalId direction kind content media status eventAt createdAt",
      "conversation_messages UPDATE": "status providerStatus externalId",
      "conversation_events INSERT": "id tenantId conversationId type description createdAt",
      "webhook_events INSERT": "id tenantId connectionId provider event dedupeKey payload status error createdAt metaAssignment metaAttempts metaAvailableAt",
      "webhook_events UPDATE": "metaLeaseUntil metaAttempts metaAvailableAt status error processedAt",
      "outbound_messages INSERT": "id tenantId connectionId conversationId conversationMessageId to text kind status attempts nextAttemptAt createdAt metaSnapshot updatedAt",
      "outbound_messages UPDATE": "status attempts nextAttemptAt lastError providerMessageId metaConsumedAt updatedAt",
    };
    assert.deepEqual(Object.fromEntries(grants.map(row => [`${row.relname} ${row.priv}`, row.columns.sort().join(" ")])),
      Object.fromEntries(Object.entries(expected).map(([key, columns]) => [key, columns.split(" ").sort().join(" ")])));
    for (const statement of [
      ...["users", "sessions", "products", "product_variants", "stock_reservations", "orders",
        "sales_flows", "sales_flow_versions", "tenant_memberships", "_prisma_migrations"].map(name => `SELECT * FROM public.${name}`),
      "DELETE FROM public.whatsapp_connections", "TRUNCATE public.webhook_events",
      "CREATE TABLE public.meta_forbidden(id int)",
      "SELECT credentials FROM public.whatsapp_connections",
      'SELECT "webhookSecretHash" FROM public.whatsapp_connections',
      "UPDATE public.whatsapp_connections SET credentials = ''",
      'UPDATE public.whatsapp_connections SET "metaAssignment" = 99',
      'UPDATE public.whatsapp_contacts SET "tenantId" = \'foreign\'',
    ]) await assert.rejects(raw.query(statement), { code: "42501" });
  } finally {
    await raw.end();
  }
  process.env.META_WEBHOOK_VERIFY_TOKEN = "fixture-only-verify-token-for-managed";
  const challenge = new URL("https://example.invalid/api/webhooks/meta/whatsapp");
  challenge.search = new URLSearchParams({ "hub.mode": "subscribe", "hub.challenge": "012+ prueba",
    "hub.verify_token": process.env.META_WEBHOOK_VERIFY_TOKEN }).toString();
  assert.equal(await (await verifyMeta(new Request(challenge))).text(), "012+ prueba");
  const sent: string[] = [];
  const sentTypes: string[] = [];
  let simulateTimeout = false;
  const templateFixture: { duringVerification?: () => Promise<void> } = {};
  const templateLookup = t.mock.method(https, "get", ((url: URL, options: https.RequestOptions, callback: (response: Readable) => void) => {
    assert.equal(url.origin, "https://graph.facebook.com");
    assert.equal(url.pathname, `/v27.0/${assetB.wabaId}/message_templates`);
    assert.equal(url.searchParams.get("name"), "confirmed");
    assert.deepEqual(options.headers, { authorization: `Bearer ${assetB.token}` });
    const request = new EventEmitter();
    void Promise.resolve().then(async () => {
      await templateFixture.duringVerification?.();
      const json = { data: [{ name: "confirmed", language: "es_PE", status: "APPROVED",
        components: [{ type: "BODY", text: "Hola" }] }] };
      callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(json))]), { statusCode: 200 }));
    }).catch(error => request.emit("error", error));
    return request;
  }) as unknown as typeof https.get);
  syncBuiltinESMExports();
  t.after(() => {
    templateLookup.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, "https://graph.facebook.com");
    assert(url.pathname.endsWith("/messages"));
    sent.push(`${url.pathname}:${new Headers(init.headers).get("authorization")}`);
    sentTypes.push(JSON.parse(String(init.body)).type);
    if (simulateTimeout) throw new DOMException("Fixture timeout", "TimeoutError");
    return Response.json({ messages: [{ id: `wamid.test${sent.length}` }] });
  });
  const entry = (asset: typeof assetA, message: Record<string, unknown>, field = "messages") => ({
    id: asset.wabaId, changes: [{ field: "messages", value: { metadata: { phone_number_id: asset.phoneNumberId }, [field]: [message] } }],
  });
  let wakes = 0;
  const deliverEntries = (entries: ReturnType<typeof entry>[], signature?: string) => {
    const payload = { object: "whatsapp_business_account", entry: entries };
    for (const event of normalize(payload)) {
      receivedKeys.add(`meta:${event.dedupe_key}`);
      receivedKeys.add(`meta:quarantine:${event.dedupe_key}`);
    }
    const raw = JSON.stringify(payload);
    return receiveMeta(new Request("https://example.invalid/api/webhooks/meta/whatsapp", {
      method: "POST", body: raw, headers: { "x-hub-signature-256": signature ?? `sha256=${hmac(settings.appSecret, Buffer.from(raw)).toString("hex")}` },
    }), () => { wakes++; });
  };
  const deliver = (asset: typeof assetA, message: Record<string, unknown>, signature?: string, field = "messages") =>
    deliverEntries([entry(asset, message, field)], signature);
  const sender = "15555550199";
  const incoming = (id: string) => ({
    id, from: sender, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Hola" },
  });
  assert.equal((await deliver(assetA, incoming("wamid.pending"))).status, 200);
  assert.equal(await db.conversation.count(), 0);
  await assert.rejects(sendManagedMetaOutbound(a, { operationId: randomUUID(), tenantId: a.tenantId, conversationId: "unknown", text: "Pendiente" }));
  assert.equal(sent.length, 0);
  const [approvedA, approvedB] = await Promise.all([approve(a, pendingA, assetA), approve(b, pendingB, assetB)]);
  assert.equal(approvedA.verifiedPhone, assetA.number);
  assert.equal(approvedB.verifiedPhone, assetB.number);
  const claim = await start(b, { ...assetA, phoneNumberId: "1099" }, "Otro número del mismo WABA");
  await assert.rejects(approve(b, claim, { ...assetA, phoneNumberId: "1099" }), /ya está asignado/);
  const sameNumber = { ...assetB, wabaId: "5001", phoneNumberId: assetA.phoneNumberId };
  const duplicate = await start(b, sameNumber, "Número ya reclamado");
  await assert.rejects(approve(b, duplicate, sameNumber), /ya está asignado/);
  assert.equal((await db.whatsAppConnection.findUniqueOrThrow({ where: { id: legacy.id } })).isPrimary, true);
  await selectPrimaryConnection(a, approvedA.id);
  assert.deepEqual((await listConnections(a)).filter(row => row.isPrimary).map(row => row.id), [approvedA.id]);
  const listed = JSON.stringify(await listConnections(a));
  assert.doesNotMatch(listed, /credentials|metaCredentialRef|mock_only/);
  assert(!listed.includes(approvedB.id));
  const storedA = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: approvedA.id } });
  const storedB = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: approvedB.id } });
  assert(!storedA.credentials.includes(assetA.token));
  assert.equal(managedCredential(storedA)?.token, assetA.token);
  assert.equal(managedCredential(storedB)?.token, assetB.token);
  assert.equal(managedCredential({ ...storedB, credentials: storedA.credentials }), null);

  assert.equal((await deliver(assetA, incoming("wamid.bad"), `sha256=${"0".repeat(64)}`)).status, 401);
  const mixed = [entry(assetA, incoming("wamid.inA")), entry(assetB, incoming("wamid.inB")),
    entry({ ...assetA, wabaId: assetB.wabaId }, incoming("wamid.wrongWaba")),
    entry({ ...assetA, phoneNumberId: "999999" }, incoming("wamid.unknown"))];
  assert.equal((await deliverEntries(mixed)).status, 200);
  assert.equal((await deliverEntries(mixed)).status, 200);
  assert.equal(wakes, 2);
  assert.equal(await workerDb.webhookEvent.count({ where: { error: "META_QUARANTINED" } }), 0);
  assert.equal(await db.webhookEvent.count({ where: { error: "META_QUARANTINED" } }), 3);
  assert.equal(await nextMetaWake(profile), 1);
  await workerDb.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM public.webhook_events WHERE "connectionId" = ${pendingA.id} FOR UPDATE`;
    assert.equal(await drainMeta(1), 1);
    assert.equal(await db.conversation.count({ where: { connectionId: pendingA.id } }), 0);
    assert.equal(await db.conversation.count({ where: { connectionId: pendingB.id } }), 1);
  });
  assert.equal((await Promise.all([drainMeta(), drainMeta()])).reduce((sum, count) => sum + count), 1);
  assert.equal(await nextMetaWake(profile), null);
  const chatA = await db.conversation.findFirstOrThrow({ where: { connectionId: pendingA.id } });
  const chatB = await db.conversation.findFirstOrThrow({ where: { connectionId: pendingB.id } });
  assert.equal(chatA.tenantId, a.tenantId);
  assert.equal(chatB.tenantId, b.tenantId);
  assert.equal(await db.conversationMessage.count({ where: { direction: "INBOUND" } }), 2);
  await assert.rejects(getConversation(a, chatB.id));
  assert.deepEqual((await workerDb.whatsAppConnection.findMany({ select: { id: true } })).map(row => row.id).sort(),
    [pendingA.id, pendingB.id].sort());
  await assert.rejects(workerDb.conversationMessage.create({
    data: { tenantId: a.tenantId, connectionId: pendingA.id, conversationId: chatB.id, direction: "INBOUND", status: "DELIVERED" },
  }), /row-level security/);
  await assert.rejects(workerDb.$executeRaw`
    UPDATE public.whatsapp_connections SET "updatedAt" = now() WHERE id = ${pendingA.id}`, /row-level security/);
  await workerDb.$transaction(async tx => {
    assert.equal((await lockConnection(tx, pendingA.id, a.tenantId, profile))?.id, pendingA.id);
    await assert.rejects(db.$transaction(async other => {
      await other.$executeRaw`SET LOCAL lock_timeout TO '150ms'`;
      await other.$executeRaw`
        UPDATE public.whatsapp_connections SET "metaAssignment" = "metaAssignment" + 1 WHERE id = ${pendingA.id}`;
    }), /lock timeout/);
  });

  const draft: MetaDraft = { type: "button", body: "Comprar", buttons: [{ id: "BUY_NOW", title: "Comprar" }] };
  const flow = await db.salesFlow.create({ data: {
    tenantId: a.tenantId, slug: randomUUID(), name: "Prueba", scope: "GLOBAL", createdById: a.userId, updatedById: a.userId,
  } });
  const node = (id: string, type: "MESSAGE" | "DECISION" | "CHECKOUT", config: object) =>
    ({ id, type, position: { x: 0, y: 0 }, config: { ...defaultConfig(type), ...config } });
  const version = await db.salesFlowVersion.create({ data: {
    tenantId: a.tenantId, flowId: flow.id, version: 1,
    templates: [], globalFlows: [], createdById: a.userId,
    nodes: [node("offer", "MESSAGE", { metaDraft: draft }), node("choice", "DECISION", { options: metaOptions(draft) }),
      node("checkout", "CHECKOUT", {})],
    edges: [{ id: "offer-choice", source: "offer", target: "choice" },
      { id: "choice-checkout", source: "choice", sourceHandle: "BUY_NOW", target: "checkout" }],
  } });
  const outboundA = { tenantId: a.tenantId, conversationId: chatA.id, operationId: randomUUID(), flowVersionId: version.id, messageNode: "offer" };
  await assert.rejects(sendManagedMetaOutbound(b, { ...outboundA, tenantId: b.tenantId }));
  await assert.rejects(sendManagedMetaOutbound(b, { ...outboundA, tenantId: b.tenantId, conversationId: chatB.id }));
  await assert.rejects(sendManagedMetaOutbound({ ...a, userId: b.userId }, outboundA));
  assert.equal((await sendManagedMetaOutbound(a, outboundA)).status, "ACCEPTED");
  assert.equal((await sendManagedMetaOutbound(a, outboundA)).status, "ACCEPTED");
  assert.equal((await sendManagedMetaOutbound(b, {
    tenantId: b.tenantId, conversationId: chatB.id, operationId: randomUUID(), text: "Hola negocio B",
  })).status, "ACCEPTED");
  assert.deepEqual(sent, [`/v27.0/${assetA.phoneNumberId}/messages:Bearer ${assetA.token}`,
    `/v27.0/${assetB.phoneNumberId}/messages:Bearer ${assetB.token}`]);
  const selection = { ...incoming("wamid.replyA"), type: "interactive", context: { id: "wamid.test1" },
    interactive: { type: "button_reply", button_reply: { id: "BUY_NOW" } } };
  await Promise.all([deliver(assetA, selection), deliver(assetA, selection), deliver(assetA, { ...selection, id: "wamid.replyA2" })]);
  await drainMeta();
  assert.equal(await db.conversationEvent.count({ where: { conversationId: chatA.id, description: { startsWith: "CHECKOUT_SIMULATED" } } }), 1);
  assert.equal(await db.order.count(), 0);
  const detail = await getConversation(a, chatA.id);
  assert.equal(detail.metaCheckout, true);
  assert.equal(detail.manualOrderBlock, null);
  assert.equal(detail.context.products, undefined);
  const product = await db.product.create({
    data: { tenantId: a.tenantId, name: "Producto", slug: randomUUID(), status: "ACTIVE" },
  });
  const variant = await db.productVariant.create({
    data: { tenantId: a.tenantId, productId: product.id, name: "Unidad", sku: randomUUID(), price: 10, stockPhysical: 5 },
  });
  const purchase = { customerName: "Fixture", customerPhone: "15555550999", deliveryMode: "PICKUP" as const,
    paymentMethod: "CASH_ON_DELIVERY" as const, items: [{ variantId: variant.id, quantity: 1 }] };
  const context = { conversationId: chatA.id, metaManual: true as const };
  const orderKey = randomUUID();
  await assert.rejects(createOrder(b, purchase, orderKey, context), /Conversación no encontrada/);
  await assert.rejects(createOrder(b, purchase, randomUUID(), { ...context, conversationId: chatB.id }), /catálogo del negocio/);
  const [manual, replay] = await Promise.all([
    createOrder(a, purchase, orderKey, context),
    createOrder(a, purchase, orderKey, context),
  ]);
  assert.equal(replay.id, manual.id);
  assert.equal(manual.customerPhone, sender);
  assert.equal(manual.total, "10.00");
  assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockReserved, 1);
  assert.equal((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).conversationId, chatA.id);
  const competingPurchase = { ...purchase, items: [{ variantId: variant.id, quantity: 3 }] };
  const competing = await Promise.allSettled([
    createOrder(a, competingPurchase, randomUUID(), context),
    createOrder(a, competingPurchase, randomUUID(), context),
  ]);
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  const rejected = competing.find(result => result.status === "rejected");
  assert.match(String(rejected?.reason), /Stock insuficiente/);
  assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockReserved, 4);

  simulateTimeout = true;
  const ambiguous = { tenantId: b.tenantId, conversationId: chatB.id, operationId: randomUUID(), text: "Resultado ambiguo" };
  assert.equal((await sendManagedMetaOutbound(b, ambiguous)).status, "UNCONFIRMED");
  assert.equal((await sendManagedMetaOutbound(b, ambiguous)).status, "UNCONFIRMED");
  await assert.rejects(sendManagedMetaOutbound(b, { ...ambiguous, operationId: randomUUID() }), /Reconcilie/);
  assert.equal(sent.length, 3);
  assert.equal((await deliver(assetB, {
    ...selection, id: "wamid.awaiting", context: { id: "wamid.recovered" },
  })).status, 200);
  await drainMeta();
  const deferred = await db.webhookEvent.findFirstOrThrow({ where: { connectionId: pendingB.id, error: "META_AWAITING_WAMID" } });
  assert.equal(deferred.status, "RECEIVED");
  assert.equal(deferred.metaAttempts, 1);
  assert.equal(deferred.metaLeaseUntil, null);
  assert(deferred.metaAvailableAt > new Date());
  const status = { id: "wamid.recovered", timestamp: String(Math.floor(Date.now() / 1000)),
    status: "delivered", recipient_id: sender, biz_opaque_callback_data: ambiguous.operationId };
  await deliver(assetB, status, undefined, "statuses");
  await drainMeta();
  assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: ambiguous.operationId } })).status, "ACCEPTED");
  const recovered = await db.outboundMessage.findUniqueOrThrow({ where: { id: ambiguous.operationId }, include: { message: true } });
  assert.equal(recovered.message.externalId, "wamid.recovered");
  assert.equal(recovered.message.status, "DELIVERED");
  await db.webhookEvent.update({ where: { id: deferred.id }, data: { metaAvailableAt: new Date(0) } });
  await drainMeta();
  assert.equal((await db.webhookEvent.findUniqueOrThrow({ where: { id: deferred.id } })).metaAttempts, 2);
  simulateTimeout = false;

  const listDraft: MetaDraft = { type: "list", body: "Opciones", header: "", button: "Ver",
    sections: [{ title: "Compra", rows: [{ id: "BUY_NOW", title: "Comprar" }] }] };
  const listVersion = await db.salesFlowVersion.create({ data: {
    tenantId: a.tenantId, flowId: flow.id, version: 2, templates: [], globalFlows: [], createdById: a.userId,
    nodes: [node("offer", "MESSAGE", { metaDraft: listDraft }), node("choice", "DECISION", { options: metaOptions(listDraft) }),
      node("checkout", "CHECKOUT", {})],
    edges: [{ id: "offer-choice", source: "offer", target: "choice" },
      { id: "choice-checkout", source: "choice", sourceHandle: "BUY_NOW", target: "checkout" }],
  } });
  const listSend = await sendManagedMetaOutbound(a, { ...outboundA, operationId: randomUUID(), flowVersionId: listVersion.id });
  assert.equal(listSend.status, "ACCEPTED");
  const listWamid = (await db.outboundMessage.findUniqueOrThrow({ where: { id: listSend.operationId } })).providerMessageId;
  await deliver(assetA, { ...selection, id: "wamid.listReply", timestamp: incoming("wamid.listReply").timestamp,
    context: { id: listWamid }, interactive: { type: "list_reply", list_reply: { id: "BUY_NOW" } } });
  await drainMeta();
  assert.equal(await db.conversationEvent.count({ where: { conversationId: chatA.id, description: { startsWith: "CHECKOUT_SIMULATED" } } }), 2);

  const oldPhone = "15555550198";
  await deliver(assetB, { ...incoming("wamid.old"), from: oldPhone,
    timestamp: String(Math.floor(Date.now() / 1000) - 86_500) });
  await drainMeta();
  const oldChat = await db.conversation.findFirstOrThrow({ where: { connectionId: pendingB.id, contact: { phone: oldPhone } } });
  const outsideWindow = await sendManagedMetaOutbound(b, {
    operationId: randomUUID(), tenantId: b.tenantId, conversationId: oldChat.id, text: "Sin ventana",
  });
  assert.equal(outsideWindow.status, "FAILED");
  assert.equal(sent.length, 4);

  const templateFlow = await db.salesFlow.create({ data: {
    tenantId: b.tenantId, slug: randomUUID(), name: "Plantilla", scope: "GLOBAL", createdById: b.userId, updatedById: b.userId,
  } });
  const templateVersion = await db.salesFlowVersion.create({ data: {
    tenantId: b.tenantId, flowId: templateFlow.id, version: 1, templates: [], globalFlows: [], createdById: b.userId,
    nodes: [node("offer", "MESSAGE", { metaDraft: { type: "template", name: "confirmed", language: "es_PE" } })], edges: [],
  } });
  templateFixture.duringVerification = async () => {
    await db.salesFlowVersion.update({ where: { id: templateVersion.id },
      data: { revision: { increment: 1 }, nodes: [node("offer", "MESSAGE", { metaDraft: { type: "text", body: "Editado" } })] } });
  };
  const templateInput = {
    operationId: randomUUID(), tenantId: b.tenantId, conversationId: oldChat.id, flowVersionId: templateVersion.id, messageNode: "offer",
  };
  assert.equal((await sendManagedMetaOutbound(b, templateInput)).status, "ACCEPTED");
  assert.equal((await sendManagedMetaOutbound(b, templateInput)).status, "ACCEPTED");
  assert.equal(templateLookup.mock.callCount(), 1);
  const templateSent = await db.outboundMessage.findUniqueOrThrow({ where: { id: templateInput.operationId } });
  assert.equal((templateSent.metaSnapshot as { revision?: number }).revision, templateVersion.revision);
  assert.deepEqual(sentTypes, ["interactive", "text", "text", "interactive", "template"]);

  assert.equal((await deliver(assetA, incoming("wamid.oldLease"))).status, 200);
  await db.webhookEvent.updateMany({
    where: { connectionId: pendingA.id, status: "RECEIVED" },
    data: { metaAttempts: 1, metaLeaseUntil: new Date(Date.now() - 1000) },
  });
  await db.outboundMessage.update({
    where: { id: outboundA.operationId }, data: { status: "SENDING", nextAttemptAt: new Date(Date.now() - 1000) },
  });
  const disconnected = await disconnectConnection(a, pendingA.id);
  assert.equal(disconnected.isPrimary, false);
  await assert.rejects(createOrder(a, purchase, randomUUID(), context), /verificada y activa/);
  const revoked = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: pendingA.id } });
  assert.equal(managedCredential(revoked), null);
  await drainMeta();
  assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: outboundA.operationId } })).status, "UNCONFIRMED");
  assert.equal(await db.webhookEvent.count({ where: { connectionId: pendingA.id, error: "META_ASSIGNMENT_CHANGED", metaAttempts: 2 } }), 1);
  assert.equal((await deliver(assetA, { ...status, id: "wamid.test1", biz_opaque_callback_data: outboundA.operationId },
    undefined, "statuses")).status, 200);
  assert.equal(await drainMeta(), 0);
  assert.equal((await verifyConnection(a, pendingA.id)).status, "PENDING");
  assert.equal((await db.whatsAppConnection.findUniqueOrThrow({ where: { id: legacy.id } })).credentials, "unchanged-fixture");
});
