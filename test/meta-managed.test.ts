import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { defaultConfig } from "../src/lib/flows/types";
import { metaOptions, type MetaDraft } from "../src/lib/flows/meta-preview";
import { createOrder } from "../src/lib/commerce/service";
import { getConversation } from "../src/lib/whatsapp/conversations";
import { managedCredential } from "../src/lib/whatsapp/meta/managed-credentials";
import { normalize } from "../src/lib/whatsapp/meta/events";
import { verifyManagedMetaAsset, verifyManagedTemplate } from "../src/lib/whatsapp/meta/managed-graph";
import { sendManagedMetaOutbound } from "../src/lib/whatsapp/meta/outbox";
import { managedOnboardingEnabled } from "../src/lib/whatsapp/meta/profile";
import { hmac } from "../src/lib/whatsapp/meta/security";
import { receiveMeta } from "../src/lib/whatsapp/meta/webhook";
import { drainMeta } from "../src/lib/whatsapp/meta/worker";
import { approveManagedMeta, createMetaConnection, disconnectConnection, listConnections, selectPrimaryConnection, verifyConnection } from "../src/lib/whatsapp/service";

const settings = { appId: "1000", appSecret: "a".repeat(32), version: "v27.0" };
const makeAsset = (value: number) => ({
  wabaId: `${value}001`, phoneNumberId: `${value}002`, number: `1555555010${value}`,
  token: `mock_only_no_external_validity_${value}`,
});
const assetA = makeAsset(1);
const assetB = makeAsset(2);

function graphFixture(asset: typeof assetA, overrides: { valid?: boolean; subscribed?: boolean; status?: string; extraTarget?: string } = {}) {
  return (url: URL, credential: string) => {
    assert.equal(url.origin, "https://graph.facebook.com");
    const path = url.pathname.replace("/v27.0/", "");
    if (path === "debug_token") {
      assert.equal(credential, `${settings.appId}|${settings.appSecret}`);
      assert.equal(url.searchParams.get("input_token"), asset.token);
      return Promise.resolve({ data: {
        app_id: settings.appId, is_valid: overrides.valid ?? true, expires_at: 0, data_access_expires_at: 0,
        granular_scopes: ["whatsapp_business_management", "whatsapp_business_messaging"].map(scope => ({
          scope, target_ids: overrides.extraTarget ? [asset.wabaId, overrides.extraTarget] : [asset.wabaId],
        })),
      } });
    }
    assert.equal(credential, asset.token);
    if (path === `${asset.wabaId}/phone_numbers`) return Promise.resolve({ data: [{
      id: asset.phoneNumberId, status: overrides.status ?? "CONNECTED", code_verification_status: "VERIFIED",
      host_platform: "CLOUD_API", display_phone_number: `+${asset.number}`,
    }] });
    if (path === `${asset.wabaId}/subscribed_apps`) {
      return Promise.resolve({ data: overrides.subscribed === false ? [] : [{ whatsapp_business_api_data: { id: settings.appId } }] });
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

test("Meta comercial: dos conexiones, webhook, envío y Checkout manual en PostgreSQL aislado", async t => {
  const fixture = new URL(process.env.META_MANAGED_TEST_DATABASE_URL ?? "");
  assert.equal(fixture.hostname, "127.0.0.1");
  assert.equal(fixture.pathname, "/postgres");
  assert.equal(fixture.username, "meta_m4");
  assert(fixture.port && Number(fixture.port) >= 49_152);
  assert(!fixture.search && !fixture.hash);
  const dbRole = "ecommerce_runtime_managed_fixture";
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
  await db.$executeRawUnsafe(`CREATE ROLE ${dbRole} LOGIN PASSWORD '${runtimePassword}'`);
  await db.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${dbRole}`);
  await db.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${dbRole}`);
  await db.$executeRawUnsafe("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  await db.$executeRawUnsafe(`COMMENT ON DATABASE postgres IS 'ecommerce-meta-managed:${marker}'`);
  const workerDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtime.href, max: 1 }) });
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
    await db.$executeRawUnsafe(`DROP OWNED BY ${dbRole}`);
    await db.$executeRawUnsafe(`DROP ROLE ${dbRole}`);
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
  const sent: string[] = [];
  let simulateTimeout = false;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    sent.push(`${url.pathname}:${new Headers(init.headers).get("authorization")}`);
    if (simulateTimeout) throw new DOMException("Fixture timeout", "TimeoutError");
    return Response.json({ messages: [{ id: `wamid.test${sent.length}` }] });
  });
  const deliver = (asset: typeof assetA, message: Record<string, unknown>, signature?: string, field = "messages") => {
    const payload = { object: "whatsapp_business_account", entry: [{ id: asset.wabaId, changes: [
      { field: "messages", value: { metadata: { phone_number_id: asset.phoneNumberId }, [field]: [message] } },
    ] }] };
    for (const event of normalize(payload)) {
      receivedKeys.add(`meta:${event.dedupe_key}`);
      receivedKeys.add(`meta:quarantine:${event.dedupe_key}`);
    }
    const raw = JSON.stringify(payload);
    return receiveMeta(new Request("https://example.invalid/api/webhooks/meta/whatsapp", {
      method: "POST", body: raw, headers: { "x-hub-signature-256": signature ?? `sha256=${hmac(settings.appSecret, Buffer.from(raw)).toString("hex")}` },
    }));
  };
  const sender = "15555550199";
  const incoming = (id: string) => ({
    id, from: sender, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Hola" },
  });
  assert.equal((await deliver(assetA, incoming("wamid.pending"))).status, 200);
  assert.equal(await db.conversation.count(), 0);
  await assert.rejects(sendManagedMetaOutbound({ operationId: randomUUID(), tenantId: a.tenantId, conversationId: "unknown", text: "Pendiente" }));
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
  await deliver({ ...assetA, wabaId: assetB.wabaId }, incoming("wamid.wrongWaba"));
  await Promise.all([deliver(assetA, incoming("wamid.inA")), deliver(assetB, incoming("wamid.inB")), deliver(assetA, incoming("wamid.inA"))]);
  await drainMeta();
  const chatA = await db.conversation.findFirstOrThrow({ where: { connectionId: pendingA.id } });
  const chatB = await db.conversation.findFirstOrThrow({ where: { connectionId: pendingB.id } });
  assert.equal(chatA.tenantId, a.tenantId);
  assert.equal(chatB.tenantId, b.tenantId);
  assert.equal(await db.conversationMessage.count({ where: { direction: "INBOUND" } }), 2);
  await assert.rejects(getConversation(a, chatB.id));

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
  await assert.rejects(sendManagedMetaOutbound({ ...outboundA, tenantId: b.tenantId }));
  await assert.rejects(sendManagedMetaOutbound({ ...outboundA, tenantId: b.tenantId, conversationId: chatB.id }));
  assert.equal((await sendManagedMetaOutbound(outboundA)).status, "ACCEPTED");
  assert.equal((await sendManagedMetaOutbound(outboundA)).status, "ACCEPTED");
  assert.equal((await sendManagedMetaOutbound({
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
  assert.equal((await sendManagedMetaOutbound(ambiguous)).status, "UNCONFIRMED");
  assert.equal((await sendManagedMetaOutbound(ambiguous)).status, "UNCONFIRMED");
  await assert.rejects(sendManagedMetaOutbound({ ...ambiguous, operationId: randomUUID() }), /Reconcilie/);
  assert.equal(sent.length, 3);
  const status = { id: "wamid.recovered", timestamp: String(Math.floor(Date.now() / 1000)),
    status: "delivered", recipient_id: sender, biz_opaque_callback_data: ambiguous.operationId };
  await deliver(assetB, status, undefined, "statuses");
  await drainMeta();
  assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: ambiguous.operationId } })).status, "ACCEPTED");

  const disconnected = await disconnectConnection(a, pendingA.id);
  assert.equal(disconnected.isPrimary, false);
  await assert.rejects(createOrder(a, purchase, randomUUID(), context), /verificada y activa/);
  const revoked = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: pendingA.id } });
  assert.equal(managedCredential(revoked), null);
  assert.equal((await verifyConnection(a, pendingA.id)).status, "PENDING");
  assert.equal((await db.whatsAppConnection.findUniqueOrThrow({ where: { id: legacy.id } })).credentials, "unchanged-fixture");
});
