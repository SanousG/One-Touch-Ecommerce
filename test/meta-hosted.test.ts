import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { checkSendWindow, officialGraph } from "../src/lib/whatsapp/meta/graph";
import { metaIdentity, metaProfile, metaRegistrationProfile, metaWamid } from "../src/lib/whatsapp/meta/profile";
import { acceptsMetaWake, signedMetaWake } from "../src/lib/whatsapp/meta/queue-policy";

function fixture() {
  return {
    NODE_ENV: "production" as const,
    VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "one-touch-ecommerce.vercel.app",
    META_M42_PROJECT_HOST: "one-touch-ecommerce.vercel.app",
    META_M42_MODE: "official-test", META_M42_ENABLE_INGRESS: "true", META_M42_DB_MARKER: randomUUID(),
    META_M42_DB_HOST: "aws-1-us-west-2.pooler.supabase.com", META_M42_DB_USER: "ecommerce_runtime_test.fixture",
    DATABASE_URL: "postgresql://ecommerce_runtime_test.fixture:fixture@aws-1-us-west-2.pooler.supabase.com:6543/postgres?sslmode=verify-full",
    DATABASE_CA_CERT: "-----BEGIN CERTIFICATE-----\nfixture",
    META_APP_ID: "10001", META_M42_TEST_WABA_ID: "10002", META_M42_TEST_PHONE_NUMBER_ID: "10003",
    META_M42_TEST_TENANT_ID: "tenant-a", META_M42_TEST_CONNECTION_ID: "connection-a",
    META_M42_TEST_RECIPIENT: "99900000001", META_M42_TEST_BSUID: "UNIT.fixture",
    META_M42_APPROVE_ONE_SEND: "true", META_M42_TEST_OPERATION_ID: randomUUID(),
    META_GRAPH_VERSION: "v25.0", META_M42_CREDENTIAL_REF: "fixture-v1",
    META_GRAPH_TOKEN: "mockOnly_token_has_no_external_validity",
  };
}

test("perfil alojado: proyecto, Preview, flags, TLS, credenciales separadas y destinatario", () => {
  const env = fixture();
  const profile = metaProfile(env);
  assert(profile);
  assert.equal(profile.database?.role, "ecommerce_runtime_test");
  assert.equal(metaIdentity(profile, { phone: env.META_M42_TEST_RECIPIENT }), "phone:99900000001");
  assert.equal(metaIdentity(profile, { bsuid: "UNIT.fixture" }), "bsuid:UNIT.fixture");
  assert.equal(metaIdentity(profile, { phone: "99900000002", bsuid: "UNIT.fixture" }), null);
  assert.equal(metaWamid(profile, "wamid.synthetic-m4.fixture"), false);
  assert.equal(metaWamid(profile, "wamid.ABCxyz_123=="), true);
  assert(metaProfile({ ...env, META_M42_PROJECT_HOST: "ventas.onetouch.com.pe", VERCEL_PROJECT_PRODUCTION_URL: "ventas.onetouch.com.pe" }));
  for (const change of [
    { VERCEL_ENV: "preview" }, { VERCEL_PROJECT_PRODUCTION_URL: "other.vercel.app" },
    { META_M42_ENABLE_INGRESS: "false" }, { META_M42_DB_MARKER: "" },
    { META_M42_DB_USER: "postgres.fixture" }, { DATABASE_CA_CERT: "" },
    { DATABASE_URL: env.DATABASE_URL.replace(":6543", ":5432") },
    { DATABASE_URL: env.DATABASE_URL.replace("verify-full", "require") },
    { DATABASE_URL: `${env.DATABASE_URL}&sslmode=disable` },
  ]) assert.equal(metaProfile({ ...env, ...change }), null);
});

test("registro habilitado para la asignación sin abrir perfil operativo ni Graph", () => {
  const env = {
    ...fixture(), META_REGISTRATION_ENABLED: "true",
    META_M42_ENABLE_INGRESS: "false", META_M42_ENABLE_PROCESSING: "false", META_M42_APPROVE_ONE_SEND: "false",
  };
  assert.equal(metaRegistrationProfile("tenant-a", { ...env, META_REGISTRATION_ENABLED: undefined }), null);
  assert.equal(metaRegistrationProfile("tenant-b", env), null);
  assert.equal(metaRegistrationProfile("tenant-a", { ...env, META_M42_TEST_CONNECTION_ID: "" }), null);
  assert.equal(metaRegistrationProfile("tenant-a", { ...env, META_M42_TEST_PHONE_NUMBER_ID: "invalid" }), null);
  assert(metaRegistrationProfile("tenant-a", env));
  assert.equal(metaProfile(env), null);
  assert.equal(officialGraph(env.META_M42_TEST_OPERATION_ID, env), null);
});

test("alojado sintético: una asignación y mismo proyecto Supabase con DSN Meta dedicada", () => {
  const env = fixture();
  const synthetic = {
    ...env, META_M42_MODE: "hosted-synthetic", META_M42_TEST_WABA_ID: "900123", META_M42_TEST_PHONE_NUMBER_ID: "920123",
    META_M42_TEST_BSUID: "TEST.fixture", META_DATABASE_URL: env.DATABASE_URL,
    DATABASE_URL: env.DATABASE_URL.replace("ecommerce_runtime_test.fixture", "postgres.fixture")
      .replace("6543", "5432").replace("verify-full", "require"),
  };
  const profile = metaProfile(synthetic);
  assert(profile?.synthetic && profile.binding);
  assert.equal(metaIdentity(profile, { phone: env.META_M42_TEST_RECIPIENT }), "phone:99900000001");
  assert.equal(metaIdentity(profile, { phone: "99900000002" }), null);
  assert.equal(metaProfile({ ...synthetic, META_M42_TEST_WABA_ID: "" }), null);
  assert.equal(metaProfile({ ...synthetic, DATABASE_URL: synthetic.DATABASE_URL.replace("postgres.fixture", "postgres.other") }), null);
  assert.equal(officialGraph(env.META_M42_TEST_OPERATION_ID, synthetic), null);
});

test("Queue: el tópico y la versión no sustituyen la firma de una señal vigente", () => {
  const secret = "synthetic-queue-signature-fixture-only";
  const now = Date.now();
  const wake = signedMetaWake(secret, now);
  assert(acceptsMetaWake(wake, secret, now));
  assert(!acceptsMetaWake({ version: 1 }, secret, now));
  assert(!acceptsMetaWake({ ...wake, nonce: randomUUID() }, secret, now));
  assert(!acceptsMetaWake(wake, "another-synthetic-queue-signing-secret", now));
  assert(!acceptsMetaWake(wake, secret, now + 3_661_000));
});

test("Graph oficial: sin activación por defecto; alcance, URL, plantilla y ambigüedad bajo mock sin red", async t => {
  const env = fixture();
  const operationId = env.META_M42_TEST_OPERATION_ID;
  assert.equal(officialGraph(operationId, { ...env, META_GRAPH_TOKEN: "" }), null);
  assert.equal(officialGraph(operationId, { ...env, META_M42_APPROVE_ONE_SEND: "" }), null);
  assert.equal(officialGraph(randomUUID(), env), null);
  let mode = "accepted";
  const post = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://graph.facebook.com/v25.0/10003/messages");
    assert.equal(init.redirect, "error");
    const body = JSON.parse(String(init.body));
    assert.equal(body.to, env.META_M42_TEST_RECIPIENT);
    assert.equal(body.biz_opaque_callback_data, operationId);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${env.META_GRAPH_TOKEN}`);
    if (mode === "timeout") throw new DOMException("timeout", "TimeoutError");
    assert.deepEqual(body.template, { name: "approved_notice", language: { code: "es_PE" } });
    return Response.json({ messages: [{ id: "wamid.ABCxyz_123==" }] });
  });
  const transport = officialGraph(operationId, {
    ...env, META_M42_TEMPLATE_NAME: "approved_notice", META_M42_TEMPLATE_LANGUAGE: "es_PE",
  });
  assert(transport?.template);
  const input = { operationId, phoneNumberId: "10003", recipient: env.META_M42_TEST_RECIPIENT, draft: transport.template };
  assert.deepEqual(await transport.send({ ...input, phoneNumberId: "10004" }), { state: "unauthorized" });
  assert.deepEqual(await transport.send({ ...input, recipient: "99900000002" }), { state: "unauthorized" });
  await assert.rejects(transport.send({ ...input, draft: { ...transport.template, name: "not_approved" } }));
  assert.equal(post.mock.callCount(), 0);
  assert.equal(checkSendWindow(null, "template", new Date(), true), null);
  assert.deepEqual(await transport.send(input), { state: "accepted", wamid: "wamid.ABCxyz_123==" });
  mode = "timeout";
  assert.deepEqual(await transport.send({ ...input, draft: { type: "text", body: "fixture" } }), { state: "unconfirmed" });
  assert.equal(post.mock.callCount(), 2);
});
