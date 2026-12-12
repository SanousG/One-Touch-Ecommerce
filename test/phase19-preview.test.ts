import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "../src/proxy";
import { restrictedDeployment } from "../src/lib/deployment";
import { getPrisma } from "../src/lib/db/prisma";
import { getAuth } from "../src/lib/auth/auth";
import { metaTransaction } from "../src/lib/whatsapp/meta/database";
import { managedOnboardingEnabled, metaProfile, metaRegistrationProfile } from "../src/lib/whatsapp/meta/profile";
import { publishMetaWake } from "../src/lib/whatsapp/meta/wake";
import { reconcileMeta } from "../src/lib/whatsapp/meta/serverless";
import { verifyMeta } from "../src/lib/whatsapp/meta/webhook";
import { managedGraph } from "../src/lib/whatsapp/meta/graph";
import { downloadFromDrive } from "../src/lib/storage/google-drive";
import { generateSalesFlowPlan } from "../src/lib/flows/ai-generator";
import { wasenderRequest, wasenderUploadMedia } from "../src/lib/whatsapp/providers/wasender/client";
import { POST as wasenderWebhook } from "../src/app/api/webhooks/whatsapp/wasender/[webhookId]/route";
import { POST as queueCallback } from "../src/app/api/internal/meta/queue/route";
import { metaMessage } from "../src/lib/whatsapp/meta/messages";
import { mapWasenderMessage } from "../src/lib/whatsapp/providers/wasender/mapper";

test("entornos incompletos, Preview, custom y build offline cierran; Production y local mantienen acceso", () => {
  assert.equal(restrictedDeployment({}), false);
  const production = { VERCEL: "1", VERCEL_ENV: "production" };
  assert.equal(restrictedDeployment(production), false);
  assert.equal(restrictedDeployment({ ...production, VERCEL_TARGET_ENV: "production" }), false);
  for (const env of [
    { VERCEL: "1" }, { VERCEL_ENV: "production" }, { VERCEL_ENV: "preview" }, { VERCEL_URL: "preview.invalid" },
    { ...production, VERCEL_ENV: "preview" }, { ...production, VERCEL_TARGET_ENV: "staging" },
    { ...production, ECOMMERCE_OFFLINE_BUILD: "1" }, { VERCEL: "0" },
  ]) assert.equal(restrictedDeployment(env), true);
});

test("Preview bloquea incluso al invocar los servicios sin pasar por Proxy", async t => {
  const prior = process.env;
  t.after(() => { process.env = prior; });
  process.env = {
    NODE_ENV: "test", VERCEL: "1", VERCEL_ENV: "preview", META_REGISTRATION_ENABLED: "true",
    META_MANAGED_ONBOARDING_ENABLED: "true", META_MANAGED_INGRESS_ENABLED: "true",
    META_MANAGED_PROCESSING_ENABLED: "true", DATABASE_URL: "postgresql://fixture@127.0.0.1/fixture",
    META_DATABASE_URL: "postgresql://fixture@127.0.0.1/fixture", OPENAI_API_KEY: "fixture-no-network",
  };
  const external = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network"); });
  for (const path of ["/", "/dashboard", "/tienda/a", "/api/admin/orders", "/api/webhooks/meta/whatsapp", "/_next/image"]) {
    const response = proxy(new NextRequest(`https://preview.invalid${path}`));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.throws(getPrisma, /no disponible/);
  assert.throws(getAuth, /no disponible/);
  assert.throws(() => metaTransaction(async () => null), /no disponible/);
  assert.equal(metaProfile(), null);
  assert.equal(metaRegistrationProfile("tenant-a"), null);
  assert.equal(managedOnboardingEnabled(), false);
  assert.equal(await publishMetaWake(), false);
  const request = new Request("https://preview.invalid");
  assert.equal((await verifyMeta(request)).status, 404);
  assert.equal((await reconcileMeta(request)).status, 404);
  assert.equal((await queueCallback(request)).status, 404);
  assert.equal((await wasenderWebhook(request, { params: Promise.resolve({ webhookId: "fixture" }) })).status, 404);
  await assert.rejects(downloadFromDrive("fixture"), /no disponible/);
  const credentials = { apiKey: "fixture", webhookSecret: "fixture" };
  await assert.rejects(wasenderRequest(credentials, "/api/status"), /no disponible/);
  await assert.rejects(wasenderUploadMedia(credentials, {
    bytes: Buffer.from("fixture"), mimeType: "image/png", fileName: "fixture.png",
  }), /no disponible/);
  await assert.rejects(generateSalesFlowPlan({
    productContext: "fixture", objective: "", instructions: "", tone: "", complexity: "",
    allowImage: false, allowVideo: false,
  }), /no disponible/);
  const send = managedGraph({ appId: "1000", appSecret: "a".repeat(32), version: "v27.0" }, "fixture", "123", "15555550000");
  await assert.rejects(send({
    phoneNumberId: "123", recipient: "15555550000", operationId: "fixture", draft: { type: "text", body: "fixture" },
  }), /no disponible/);
  assert.equal(external.mock.callCount(), 0);
});

test("Wasender mantiene las credenciales por conexión y mapea ubicación en local y Production", async t => {
  const prior = process.env;
  t.after(() => { process.env = prior; });
  const send = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://wasender.fixture/api/status");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-connection");
    return Response.json({ status: "connected" });
  });
  for (const env of [{}, { VERCEL: "1", VERCEL_ENV: "production" }]) {
    process.env = { NODE_ENV: "test", WASENDER_API_BASE_URL: "https://wasender.fixture", ...env };
    assert.deepEqual(await wasenderRequest({ apiKey: "test-connection", webhookSecret: "test-secret" }, "/api/status"),
      { status: "connected" });
  }
  assert.equal(send.mock.callCount(), 2);
  const [event] = mapWasenderMessage({
    key: { id: "test", remoteJid: "99900000001@s.whatsapp.net" },
    message: { locationMessage: { degreesLatitude: -12, degreesLongitude: -77 } },
  }, "messages.upsert");
  assert(event.type === "message");
  assert.equal(event.location?.latitude, -12);
  assert.equal(event.location?.longitude, -77);
});

test("Meta construye texto, botones, listas y plantillas aprobadas sin red", () => {
  const template = { type: "template" as const, name: "confirmed", language: "es_PE" };
  const reply = { id: "BUY_NOW", title: "Comprar" };
  assert.deepEqual(metaMessage({ type: "text", body: "Hola" }), { type: "text", text: { body: "Hola" } });
  assert.equal(metaMessage({ type: "button", body: "Hola", buttons: [reply] }).interactive?.type, "button");
  assert.equal(metaMessage({ type: "list", body: "Hola", button: "Ver", sections: [{ title: "Catálogo", rows: [reply] }] }).interactive?.type, "list");
  assert.deepEqual(metaMessage(template, template), { type: "template", template: { name: "confirmed", language: { code: "es_PE" } } });
  assert.throws(() => metaMessage(template), /not approved/);
  assert.throws(() => metaMessage({ type: "button", body: "Hola", buttons: [reply, reply] }), /duplicate/);
});
