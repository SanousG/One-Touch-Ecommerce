import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { promisify } from "node:util";
import { hashPassword } from "better-auth/crypto";
import { getPrisma } from "../src/lib/db/prisma";
import { defaultConfig, type FlowBlockType, type FlowDTO } from "../src/lib/flows/types";
import { metaOptions, type MetaDraft } from "../src/lib/flows/meta-preview";
import type { ConversationDetailDTO, ConversationDTO } from "../src/lib/whatsapp/conversations";
import { decryptSecret, encryptSecret } from "../src/lib/whatsapp/crypto";
import { processOutboundBatch } from "../src/lib/whatsapp/outbox";
import { normalize } from "../src/lib/whatsapp/meta/events";
import { checkSendWindow, localGraph } from "../src/lib/whatsapp/meta/graph";
import { metaMessage } from "../src/lib/whatsapp/meta/messages";
import { prepareMetaOutbound, readPlan, sendMetaOutbound } from "../src/lib/whatsapp/meta/outbox";
import { isSyntheticSecret, localMetaEnabled } from "../src/lib/whatsapp/meta/profile";
import { hmac } from "../src/lib/whatsapp/meta/security";
import { drainMeta } from "../src/lib/whatsapp/meta/worker";
import type { ConnectionDTO } from "../src/lib/whatsapp/service";

const origin = process.env.META_M4_TEST_ORIGIN ?? "http://127.0.0.1:58544";
const secret = process.env.META_M4_APP_SECRET;
const verifyToken = process.env.META_M4_VERIFY_TOKEN;
const graphToken = "synthetic-m4-local-graph-token";
const ref = "local-test-credential";
const recipient = "99900000001";
const otherRecipient = "99900000002";
const cronSecret = "synthetic-m42-reconcile-secret";
const wamid = () => `wamid.synthetic-m4.${randomUUID()}`;
const stamp = () => String(Math.floor(Date.now() / 1000));

function signature(raw: string, key: string) {
  return `sha256=${hmac(key, Buffer.from(raw)).toString("hex")}`;
}

function envelope(...entry: unknown[]) {
  return { object: "whatsapp_business_account", entry };
}

function entry(waba: string, number: string, payload: Record<string, unknown>) {
  return { id: waba, changes: [{ field: "messages", value: { metadata: { phone_number_id: number }, ...payload } }] };
}

function text(id: string, from = recipient) {
  return { type: "text", id, from, timestamp: stamp(), text: { body: "Hola desde Ecommerce 📦" } };
}

function reply(id: string, context: string, type: "button_reply" | "list_reply", option: string, from = recipient) {
  return {
    type: "interactive", id, from, timestamp: stamp(), context: { id: context },
    interactive: { type, [type]: { id: option, title: "Etiqueta irrelevante" } },
  };
}

function diagram(draft: MetaDraft) {
  const node = (id: string, type: FlowBlockType, config = {}) =>
    ({ id, type, position: { x: 0, y: 0 }, config: { ...defaultConfig(type), ...config } });
  return {
    nodes: [node("start", "START"), node("offer", "MESSAGE", { metaDraft: draft }),
      node("decision", "DECISION", { options: metaOptions(draft) }), node("checkout", "CHECKOUT"),
      node("advisor", "END", { endMode: "HANDOFF" }), node("end", "END"),
      node("details", "MESSAGE", { metaDraft: { type: "text", body: "Información del producto de prueba" } })],
    edges: [
      { id: "start_offer", source: "start", target: "offer" },
      { id: "offer_decision", source: "offer", target: "decision" },
      { id: "buy", source: "decision", target: "checkout", sourceHandle: "BUY_NOW" },
      { id: "info", source: "decision", target: "details", sourceHandle: "MORE_INFO" },
      { id: "details_end", source: "details", target: "end" },
      { id: "human", source: "decision", target: "advisor", sourceHandle: "HUMAN_AGENT" },
    ],
  };
}

const buttonDraft: MetaDraft = {
  type: "button", body: "Elija una acción",
  buttons: [{ id: "BUY_NOW", title: "Comprar" }, { id: "MORE_INFO", title: "Detalles" }, { id: "HUMAN_AGENT", title: "Asesor" }],
};
const listDraft: MetaDraft = {
  type: "list", body: "Elija una opción", header: "", button: "Ver opciones",
  sections: [{ title: "Ayuda", rows: [{ id: "HUMAN_AGENT", title: "Asesor" }] }],
};

test("M4 · Ecommerce Next + PostgreSQL + Graph loopback", { timeout: 100_000 }, async t => {
  assert(localMetaEnabled() && isSyntheticSecret(secret) && isSyntheticSecret(verifyToken));
  assert(/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin));
  const db = getPrisma();
  const wakeSignals = new EventEmitter();
  const signals: { version: number; delaySeconds: number; visible: boolean }[] = [];
  let dropWake = false;
  let watchWamid: string | null = null;
  const wake = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/wake") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const packet = JSON.parse(Buffer.concat(chunks).toString()) as { version: number; delaySeconds: number };
    assert.deepEqual(Object.keys(packet).sort(), ["delaySeconds", "version"]);
    const visible = !watchWamid || !!await db.webhookEvent.findFirst({
      where: { payload: { path: ["payload", "wamid"], equals: watchWamid } },
    });
    signals.push({ ...packet, visible });
    response.writeHead(dropWake ? 503 : 204).end();
    wakeSignals.emit("wake");
  });
  await new Promise<void>(resolve => wake.listen(0, "127.0.0.1", resolve));
  t.after(() => { wake.closeAllConnections(); wake.close(); });
  const wakeAddress = wake.address();
  assert(wakeAddress && typeof wakeAddress === "object");
  const appEnv = {
    ...process.env, BETTER_AUTH_URL: origin, NEXT_PUBLIC_APP_URL: origin,
    BETTER_AUTH_SECRET: `synthetic-${randomUUID()}`, AUTH_COOKIES_SECURE: "false",
    HOSTNAME: "127.0.0.1", PORT: new URL(origin).port,
    META_REGISTRATION_ENABLED: "true",
    META_M42_ENABLE_PROCESSING: "true", CRON_SECRET: cronSecret,
    META_M42_TEST_WAKE_URL: `http://127.0.0.1:${wakeAddress.port}/wake`,
  };
  async function startApp(overrides?: Partial<NodeJS.ProcessEnv>) {
    const child = spawn(process.execPath, [".next/standalone/server.js"], {
      env: { ...appEnv, ...overrides }, stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Next local no inició")), 10_000);
        child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Next local terminó: ${code}`)); });
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.stdout.on("data", chunk => {
          if (String(chunk).includes("Ready")) { clearTimeout(timeout); resolve(); }
        });
        child.stderr.on("data", chunk => process.stderr.write(chunk));
      });
      return child;
    } catch (error) {
      child.kill();
      throw error;
    }
  }
  async function stopApp(child: Awaited<ReturnType<typeof startApp>>) {
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.kill();
    await exited;
  }
  let app = await startApp();
  t.after(() => { app.kill(); });
  const suffix = String(randomInt(100000000, 999999999));
  const tenants: string[] = [];
  const users: string[] = [];
  const quarantineKeys: string[] = [];
  t.after(async () => {
    try {
      await db.webhookEvent.deleteMany({
        where: { provider: "META", OR: [{ tenantId: { in: tenants } }, { dedupeKey: { in: quarantineKeys } }] },
      });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    } finally {
      await db.$disconnect();
    }
  });
  const url = `${origin}/api/webhooks/meta/whatsapp`;
  const post = (input: unknown, override?: string) => {
    const raw = typeof input === "string" ? input : JSON.stringify(input);
    return fetch(url, { method: "POST", body: raw, headers: { "x-hub-signature-256": override ?? signature(raw, secret) } });
  };
  async function makeBinding(index: number, active = true) {
    const tenant = await db.tenant.create({ data: { name: `M4 fixture ${index}`, slug: `m4-${suffix}-${index}` } });
    tenants.push(tenant.id);
    return db.whatsAppConnection.create({ data: {
      tenantId: tenant.id, provider: "META", name: "Meta sintética", webhookId: randomUUID(), credentials: "",
      status: active ? "CONNECTED" : "DISCONNECTED", metaWabaId: `900${suffix}${index}`,
      metaPhoneNumberId: `920${suffix}${index}`, metaAssignment: 1, metaCredentialRef: ref, metaSynthetic: true,
    } });
  }
  const [a, b, inactive] = await Promise.all([makeBinding(1), makeBinding(2), makeBinding(3, false)]);
  async function login(tenantId: string, role: "OWNER" | "OPERATOR" = "OWNER") {
    const email = `${randomUUID()}@example.invalid`;
    const password = `synthetic-${randomUUID()}`;
    const user = await db.user.create({
      data: { email, name: "Operador sintético", activeTenantId: tenantId, memberships: { create: { tenantId, role } } },
    });
    users.push(user.id);
    await db.account.create({
      data: { providerId: "credential", accountId: user.id, userId: user.id, password: await hashPassword(password) },
    });
    const response = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200, await response.text());
    const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
    assert(cookie);
    return cookie;
  }
  const cookieA = await login(a.tenantId);
  const cookieB = await login(b.tenantId);
  await t.test("Dashboard Plantillas conserva el catálogo interno y ofrece la pestaña oficial", async () => {
    const headers = { cookie: cookieA };
    const internal = await fetch(`${origin}/dashboard/templates`, { headers });
    assert.equal(internal.status, 200);
    assert.match(await internal.text(), /Contenido reutilizable por los bloques Mensaje y Checkout/);
    const official = await fetch(`${origin}/dashboard/templates?tab=meta`, { headers });
    assert.equal(official.status, 200);
    const html = await official.text();
    assert.match(html, /Plantillas internas/);
    assert.match(html, /Plantillas oficiales Meta/);
    assert.match(html, /No hay conexiones Meta activas/);
  });
  const admin = (
    path: string, cookie = cookieA, method = "GET", input?: unknown, extraHeaders?: Record<string, string>,
  ) => fetch(`${origin}/api/admin/${path}`, {
    method, headers: { cookie, origin, "content-type": "application/json", ...extraHeaders },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  async function result<T>(response: Promise<Response>, key: string, expected = 200): Promise<T> {
    const received = await response;
    const data = await received.json();
    assert.equal(received.status, expected, JSON.stringify(data));
    return data[key] as T;
  }
  const listConversations = (cookie = cookieA) => result<ConversationDTO[]>(admin("conversations", cookie), "conversations");
  const getConversation = (id: string) => result<ConversationDetailDTO>(admin(`conversations/${id}`), "conversation");
  const createFlow = (name: string) => result<FlowDTO>(admin("flows", cookieA, "POST", { scope: "GLOBAL", name }), "flow", 201);
  const saveFlow = (id: string, input: unknown) => result<FlowDTO>(admin(`flows/${id}`, cookieA, "PATCH", input), "flow");
  const packet = (binding: typeof a, messages: unknown[]) => entry(binding.metaWabaId!, binding.metaPhoneNumberId!, { messages });
  const deliver = async (binding: typeof a, ...messages: unknown[]) => {
    assert.equal((await post(envelope(packet(binding, messages)))).status, 200);
  };
  const eventsWithWamid = (id: string) => db.webhookEvent.findMany({
    where: { provider: "META", payload: { path: ["payload", "wamid"], equals: id } },
  });
  const runWorker = () => promisify(execFile)(process.execPath, [
    "--conditions=react-server", "--import", "tsx", "worker/meta.ts", "drain",
  ]);
  const reconcile = (token = cronSecret) => fetch(`${origin}/api/internal/meta/reconcile`, {
    method: "POST", headers: { authorization: `Bearer ${token}` },
  });
  const runFunction = async () => {
    const response = await reconcile();
    assert.equal(response.status, 200);
    return await response.json() as { processed: number; scheduled: boolean };
  };

  await t.test("Alta oficial autenticada con ingreso, procesamiento y Graph apagados", async () => {
    const tenant = await db.tenant.create({ data: { name: "Registro Meta", slug: `registro-${suffix}` } });
    tenants.push(tenant.id);
    const owner = await login(tenant.id);
    const operator = await login(tenant.id, "OPERATOR");
    const connectionId = randomUUID();
    const input = { provider: "META", name: "One Touch Connect", wabaId: `100${suffix}`, phoneNumberId: `101${suffix}` };
    const create = (cookie = owner, fields = {}) =>
      admin("whatsapp/connections", cookie, "POST", { ...input, ...fields });
    const providers = async (cookie = owner) =>
      result<{ kind: string; available: boolean }[]>(admin("whatsapp/providers", cookie), "providers");
    const officialEnv = {
      META_M4_MODE: "", META_M42_MODE: "official-test",
      META_M42_ENABLE_INGRESS: "false", META_M42_ENABLE_PROCESSING: "false", META_M42_APPROVE_ONE_SEND: "false",
      META_M42_TEST_TENANT_ID: tenant.id, META_M42_TEST_CONNECTION_ID: connectionId,
      META_M42_TEST_WABA_ID: input.wabaId, META_M42_TEST_PHONE_NUMBER_ID: input.phoneNumberId,
      META_DATABASE_URL: "unused-operational-database", META_GRAPH_TOKEN: "fixture-never-exposed",
    };
    await stopApp(app);
    app = await startApp({ ...officialEnv, META_REGISTRATION_ENABLED: undefined });
    assert.equal((await providers()).find(item => item.kind === "META")?.available, false);
    assert.equal((await create()).status, 409);
    await stopApp(app);
    app = await startApp({ ...officialEnv, META_REGISTRATION_ENABLED: "true" });
    try {
      assert.deepEqual((await providers()).map(({ kind, available }) => [kind, available]), [["META", true], ["WASENDER", true]]);
      assert.equal((await providers(cookieB)).find(item => item.kind === "META")?.available, false);
      assert.equal((await create("")).status, 401);
      assert.equal((await create(operator)).status, 403);
      assert.equal((await create(cookieB)).status, 403);
      assert.equal((await create(owner, { wabaId: "invalid" })).status, 400);
      assert.equal((await create(owner, { phoneNumberId: "1".repeat(33) })).status, 400);
      assert.equal((await create(owner, { phoneNumberId: "12345" })).status, 403);

      const attempts = await Promise.all([create(), create()]);
      assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
      const created = attempts.find(response => response.status === 201)!;
      const body = await created.text();
      const { connection } = JSON.parse(body) as { connection: ConnectionDTO };
      const stored = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: connectionId } });
      assert.equal(connection.id, connectionId);
      assert.equal(connection.status, "PENDING");
      assert.equal(connection.available, false);
      assert.equal(connection.verifiedPhone, null);
      assert.equal(connection.metaSynthetic, false);
      assert.equal(stored.tenantId, tenant.id);
      assert.equal(stored.metaAssignment, 1);
      assert.equal(stored.metaCredentialRef, null);
      assert.equal(decryptSecret(stored.credentials), "{}");
      assert.doesNotMatch(body, /credentials|metaCredentialRef|fixture-never-exposed/);
      const otherConnections = await result<ConnectionDTO[]>(admin("whatsapp/connections", cookieB), "connections");
      assert(!otherConnections.some(item => item.id === connectionId));
      assert.equal((await admin(`whatsapp/connections/${connectionId}/verify`, cookieB, "POST")).status, 404);
      assert.equal((await admin(`whatsapp/connections/${connectionId}/verify`, owner, "POST")).status, 409);
      await assert.rejects(db.whatsAppConnection.update({
        where: { id: connectionId }, data: { status: "CONNECTED" },
      }), /Meta assignment is pinned/);
      await assert.rejects(db.whatsAppConnection.update({
        where: { id: connectionId }, data: { metaAssignment: 2, metaWabaId: "12345" },
      }), /Meta assignment is pinned/);
      assert.equal((await fetch(url)).status, 404);
      assert.equal((await post(envelope())).status, 404);
      assert.equal((await reconcile()).status, 404);
      const scope = { tenantId: tenant.id };
      assert.equal(await db.whatsAppConnection.count({ where: scope }), 1);
      assert.equal(await db.outboundMessage.count({ where: scope }), 0);
      assert.equal(await db.webhookEvent.count({ where: scope }), 0);
      assert.equal(await db.order.count({ where: scope }), 0);
      assert.equal(await db.paymentVoucher.count({ where: scope }), 0);
      assert.equal(await db.stockReservation.count({ where: scope }), 0);
    } finally {
      await stopApp(app);
      app = await startApp();
    }
  });

  await t.test("Alta habitual por sesión: Meta primero para dos tenants, Wasender como alternativa", async () => {
    await stopApp(app);
    app = await startApp({
      VERCEL: "1", VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "one-touch-ecommerce.vercel.app",
      META_M4_MODE: "", META_REGISTRATION_ENABLED: "false",
      META_M42_ENABLE_INGRESS: "false", META_M42_ENABLE_PROCESSING: "false", META_M42_APPROVE_ONE_SEND: "false",
      META_MANAGED_ONBOARDING_ENABLED: "true", META_MANAGED_INGRESS_ENABLED: "false",
      META_MANAGED_PROCESSING_ENABLED: "false", META_MANAGED_SEND_ENABLED: "false",
      META_MANAGED_APPROVAL_SECRET: undefined,
    });
    try {
      const operator = await login(a.tenantId, "OPERATOR");
      const payload = { provider: "META", name: `Managed ${suffix}`, wabaId: `110${suffix}`, phoneNumberId: `120${suffix}` };
      assert.equal((await admin("whatsapp/connections", operator, "POST", payload)).status, 403);
      assert.equal((await admin("whatsapp/connections", "", "POST", payload)).status, 401);
      const otherOrigin = await fetch(`${origin}/api/admin/whatsapp/connections`, {
        method: "POST", headers: { cookie: cookieA, origin: "https://other.example.invalid", "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(otherOrigin.status, 403);
      for (const cookie of [cookieA, cookieB]) {
        const providers = await result<{ kind: string; available: boolean }[]>(admin("whatsapp/providers", cookie), "providers");
        assert.deepEqual(providers.map(({ kind, available }) => [kind, available]), [["META", true], ["WASENDER", true]]);
        const response = await admin("whatsapp/connections", cookie, "POST", payload);
        assert.equal(response.status, 201);
        const raw = await response.text();
        assert.doesNotMatch(raw, /credentials|metaCredentialRef/);
        const { connection } = JSON.parse(raw) as { connection: ConnectionDTO };
        assert.equal(connection.status, "PENDING");
        assert.equal(connection.metaManaged, true);
        assert.equal(connection.metaPhoneNumberId, null);
        assert.equal(connection.isPrimary, false);
        assert.equal((await admin(`whatsapp/connections/${connection.id}/primary`, cookie, "POST")).status, 409);
        const other = cookie === cookieA ? cookieB : cookieA;
        assert.equal((await admin(`whatsapp/connections/${connection.id}/disconnect`, other, "POST")).status, 404);
      }
      assert.equal((await fetch(url)).status, 404);
      assert.equal((await post(envelope())).status, 404);
      assert.equal((await reconcile()).status, 404);
      assert.equal((await fetch(`${origin}/api/internal/meta/approval`, { method: "POST" })).status, 404);
    } finally {
      await stopApp(app);
      app = await startApp();
    }
  });

  await t.test("1–5: challenge literal, token, HMAC, bytes alterados y envelope inválido", async () => {
    const query = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": verifyToken, "hub.challenge": "010+&  ñ" });
    const verify = await fetch(`${url}?${query}`);
    assert.equal(verify.status, 200);
    assert.equal(await verify.text(), "010+&  ñ");
    query.set("hub.verify_token", "wrong");
    assert.equal((await fetch(`${url}?${query}`)).status, 403);
    query.set("hub.verify_token", verifyToken);
    query.set("hub.mode", "unsubscribe");
    assert.equal((await fetch(`${url}?${query}`)).status, 403);
    const raw = JSON.stringify(envelope(packet(a, [text(wamid())])));
    assert.equal((await post(raw, signature(raw, "wrong"))).status, 401);
    assert.equal((await post(` ${raw}`, signature(raw, secret))).status, 401);
    assert.equal((await post({ object: "other" })).status, 400);
    assert.equal((await post(" ".repeat(256 * 1024 + 1))).status, 413);
    assert.equal(await db.webhookEvent.count({ where: { tenantId: a.tenantId } }), 0);
  });

  await t.test("6–11,16: aislamiento, lote, replay concurrente, commit previo al ACK y BSUID", async () => {
    const id = wamid();
    const bsuid = `TEST.${suffix}`;
    const request = envelope(
      packet(a, [text(id), { ...text(wamid()), from: undefined, from_user_id: bsuid }]),
      packet(b, [text(id)]), packet(inactive, [text(wamid())]),
      entry(a.metaWabaId!, b.metaPhoneNumberId!, { messages: [text(wamid())] }),
      entry(a.metaWabaId!, "9209999999999", { messages: [text(wamid())] }),
    );
    quarantineKeys.push(...normalize(request).slice(-3).map(event => `meta:quarantine:${event.dedupe_key}`));
    const responses = await Promise.all([post(request), post(request)]);
    assert.deepEqual(responses.map(response => response.status), [200, 200]);
    const received = await eventsWithWamid(id);
    assert.deepEqual(new Set(received.map(row => row.tenantId)), new Set([a.tenantId, b.tenantId]));
    assert.equal(received.length, 2);
    assert(received.every(row => row.status === "RECEIVED"));
    assert.equal(await db.conversation.count({ where: { tenantId: { in: tenants } } }), 0);
    assert.equal(await db.webhookEvent.count({
      where: { dedupeKey: { in: quarantineKeys }, provider: "META", tenantId: null, error: "META_QUARANTINED" },
    }), 3);
    await Promise.all([drainMeta(), drainMeta()]);
    const inboxA = await listConversations();
    const inboxB = await listConversations(cookieB);
    assert.equal(inboxA.length, 2);
    assert.equal(inboxB.length, 1);
    assert.equal(inboxA.find(row => row.contactName === `bsuid:${bsuid}`)?.contactPhone, null);
    assert.equal(inboxA.find(row => row.contactBsuid === bsuid)?.provider, "META");
    assert.equal(inboxA.find(row => row.contactPhone === recipient)?.lastMessage, "Hola desde Ecommerce 📦");
    assert.equal((await admin(`conversations/${inboxB[0].id}`)).status, 404);
    assert.equal(await db.conversation.count({ where: { tenantId: inactive.tenantId } }), 0);
    await assert.rejects(db.whatsAppConnection.update({ where: { id: a.id }, data: { tenantId: b.tenantId } }));
  });

  await t.test("10,19,20: fallo SQL revierte el lote, 503, lease vencido y reinicio del procesador", async () => {
    const poisoned = wamid();
    const prior = wamid();
    await db.$executeRawUnsafe(`CREATE FUNCTION m4_fixture_reject() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.payload #>> '{payload,wamid}' = '${poisoned}' THEN RAISE EXCEPTION 'fixture'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRaw`CREATE TRIGGER m4_fixture_reject BEFORE INSERT ON "webhook_events" FOR EACH ROW EXECUTE FUNCTION m4_fixture_reject()`;
      const response = await post(envelope(packet(a, [text(prior), text(poisoned)])));
      assert.equal(response.status, 503);
      assert.equal((await eventsWithWamid(prior)).length, 0);
    } finally {
      await db.$executeRaw`DROP TRIGGER IF EXISTS m4_fixture_reject ON "webhook_events"`;
      await db.$executeRaw`DROP FUNCTION m4_fixture_reject()`;
    }
    await deliver(a, text(prior));
    const [job] = await eventsWithWamid(prior);
    await db.webhookEvent.update({
      where: { id: job.id }, data: { metaAttempts: 1, metaLeaseUntil: new Date(Date.now() + 60_000) },
    });
    await runWorker();
    assert.equal((await eventsWithWamid(prior))[0].status, "RECEIVED");
    await db.webhookEvent.update({ where: { id: job.id }, data: { metaLeaseUntil: new Date(0) } });
    await Promise.all([runWorker(), runWorker()]);
    await deliver(a, text(prior));
    const [row] = await eventsWithWamid(prior);
    assert.equal(row.status, "PROCESSED");
    assert.equal(row.metaAttempts, 2);
    assert.equal(await db.conversationMessage.count({ where: { externalId: prior } }), 1);
  });

  await t.test("M4.2: wake posterior al commit, señal perdida, reconciliación privada y límite por invocación", async () => {
    assert.equal((await reconcile("wrong")).status, 401);
    assert.equal((await fetch(`${origin}/api/internal/meta/queue`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`${origin}/api/internal/meta/operator`, { method: "POST" })).status, 404);
    const id = wamid();
    watchWamid = id;
    dropWake = true;
    const waiting = once(wakeSignals, "wake", { signal: AbortSignal.timeout(5000) });
    await deliver(a, text(id), ...Array.from({ length: 7 }, () => text(wamid())));
    await waiting;
    watchWamid = null;
    dropWake = false;
    assert.deepEqual(signals.at(-1), { version: 1, visible: true, delaySeconds: 0 });
    assert.equal((await eventsWithWamid(id))[0].status, "RECEIVED");
    const first = await runFunction();
    assert.deepEqual(first, { processed: 6, scheduled: true });
    assert.equal(signals.at(-1)?.delaySeconds, 1);
    assert.deepEqual(await runFunction(), { processed: 2, scheduled: false });
    assert.equal((await eventsWithWamid(id))[0].status, "PROCESSED");
    assert.deepEqual(await runFunction(), { processed: 0, scheduled: false });
  });

  const conversation = (await listConversations()).find(row => row.contactPhone === recipient)!;
  assert(conversation);
  const flow = await createFlow("Compras sintéticas");
  const head = await db.salesFlow.findUniqueOrThrow({ where: { id: flow.id } });
  const scoped = { tenantId: a.tenantId, conversationId: conversation.id, flowVersionId: head.draftVersionId!, messageNode: "offer" };
  const prepare = (id = randomUUID()) => prepareMetaOutbound({ ...scoped, operationId: id });
  const graphOperations: Record<string, unknown>[] = [];
  let behavior: "accept" | "drop" = "accept";
  let pendingGraphWamid = "";
  const graph = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    if (req.method !== "POST" || req.url !== `/v25.0/${a.metaPhoneNumberId}/messages` ||
        req.headers.authorization !== `Bearer ${graphToken}` || body.to !== recipient) {
      res.writeHead(403).end(JSON.stringify({ error: { code: 190 } }));
      return;
    }
    graphOperations.push(body);
    pendingGraphWamid = wamid();
    if (behavior === "drop") req.socket.destroy();
    else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: [{ id: pendingGraphWamid }] }));
  });
  await new Promise<void>(resolve => graph.listen(0, "127.0.0.1", resolve));
  t.after(() => { graph.closeAllConnections(); graph.close(); });
  const address = graph.address();
  assert(address && typeof address === "object");
  const graphUrl = `http://127.0.0.1:${address.port}/`;
  const send = (id: string) => sendMetaOutbound(id, graphUrl, { ref, token: graphToken });
  const status = (id: string, state: string, operationId?: string, to = recipient) => ({
    id, status: state, recipient_id: to, timestamp: stamp(), biz_opaque_callback_data: operationId,
  });
  const transitionCount = (outcome: string) => db.conversationEvent.count({
    where: { conversationId: conversation.id, description: { startsWith: outcome } },
  });

  await t.test("12,14,18,24,25: editor, tres botones, WAMID, snapshot y una transición Checkout", async () => {
    const saved = await saveFlow(flow.id, { diagram: diagram(buttonDraft) });
    assert.equal((await admin(`flows/${flow.id}/publish`, cookieA, "POST")).status, 422);
    assert.equal(saved.version.diagram.nodes[1].config.metaDraft?.type, "button");
    await assert.rejects(prepareMetaOutbound({ ...scoped, tenantId: b.tenantId, operationId: randomUUID() }));
    const op = randomUUID();
    const [first, second] = await Promise.all([prepare(op), prepare(op)]);
    assert.equal(first.id, second.id);
    assert.equal(first.status, "PENDING");
    assert.equal((await processOutboundBatch()).processed, 0);
    await assert.rejects(sendMetaOutbound(op, graphUrl, { ref: "wrong", token: graphToken }));
    await Promise.all([send(op), send(op)]);
    const outbound = await db.outboundMessage.findUniqueOrThrow({ where: { id: op } });
    assert.equal(outbound.status, "ACCEPTED");
    assert.equal(outbound.providerMessageId, pendingGraphWamid);
    assert.equal(graphOperations.length, 1);
    assert.deepEqual(graphOperations[0].interactive, metaMessage(buttonDraft).interactive);
    assert.equal(graphOperations[0].biz_opaque_callback_data, op);
    const snapshot = readPlan(outbound);
    const newDraft = await saveFlow(flow.id, { diagram: diagram(listDraft), expectedRevision: saved.version.revision });
    assert(newDraft.version.revision > (snapshot?.revision ?? 0));

    const context = outbound.providerMessageId!;
    const response = reply(wamid(), context, "button_reply", "BUY_NOW");
    const secondConnection = await db.whatsAppConnection.create({ data: {
      provider: "META", tenantId: a.tenantId, name: "Segunda conexión sintética", webhookId: randomUUID(),
      credentials: "", status: "CONNECTED", metaWabaId: a.metaWabaId, metaPhoneNumberId: `920${suffix}4`,
      metaAssignment: 1, metaSynthetic: true,
    } });
    await deliver(secondConnection, reply(wamid(), context, "button_reply", "BUY_NOW"));
    await deliver(b, reply(wamid(), context, "button_reply", "BUY_NOW"));
    await deliver(a, reply(wamid(), context, "button_reply", "BUY_NOW", otherRecipient));
    await deliver(a, reply(wamid(), context, "list_reply", "BUY_NOW"));
    await drainMeta();
    assert.equal(await transitionCount("CHECKOUT_SIMULATED"), 0);
    const notified = once(wakeSignals, "wake", { signal: AbortSignal.timeout(5000) });
    await Promise.all([deliver(a, response), deliver(a, response, reply(wamid(), context, "button_reply", "BUY_NOW"))]);
    await notified;
    await Promise.all([runFunction(), runFunction()]);
    assert.equal(await transitionCount("CHECKOUT_SIMULATED · BUY_NOW → checkout"), 1);
    const history = await getConversation(conversation.id);
    assert(history.messages.some(row => row.content === "Hola desde Ecommerce 📦"));
    assert(history.messages.some(row => row.content === "Selección Meta: BUY_NOW"));
    assert(history.messages.some(row => row.direction === "OUTBOUND" && row.status === "ACCEPTED"));
    console.log(`Demo M4: WAMID=${context}; BUY_NOW → checkout; transiciones=1`);
  });

  await t.test("13,15,17,21: lista, WAMID desconocido, ambigüedad sin reenvío y STATUS firmado", async () => {
    const unknown = reply(wamid(), wamid(), "list_reply", "HUMAN_AGENT");
    await deliver(a, unknown);
    await drainMeta();
    assert.equal((await eventsWithWamid(unknown.id))[0].error, "META_REPLY_WITHOUT_TRANSITION");
    assert.equal(await transitionCount("HANDOFF_SIMULATED"), 0);

    behavior = "drop";
    const op = await prepare();
    assert.equal(await send(op.id), "UNCONFIRMED");
    const context = pendingGraphWamid;
    assert.deepEqual(graphOperations.at(-1)?.interactive, metaMessage(listDraft).interactive);
    assert.equal(await send(op.id), "UNCONFIRMED");
    assert.equal(graphOperations.length, 2);
    await assert.rejects(prepare());
    const early = reply(wamid(), context, "list_reply", "HUMAN_AGENT");
    await deliver(a, early);
    await runFunction();
    assert.equal((await eventsWithWamid(early.id))[0].status, "RECEIVED");
    assert((signals.at(-1)?.delaySeconds ?? 0) > 0);
    assert.equal(await transitionCount("HANDOFF_SIMULATED"), 0);
    await post(envelope(entry(a.metaWabaId!, a.metaPhoneNumberId!, {
      statuses: [status(wamid(), "delivered"), status(context, "delivered", op.id, otherRecipient)],
    })));
    await drainMeta();
    assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: op.id } })).status, "UNCONFIRMED");
    await post(envelope(entry(a.metaWabaId!, a.metaPhoneNumberId!, {
      statuses: [status(context, "read", op.id), status(context, "sent", op.id)],
    })));
    await drainMeta();
    assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: op.id } })).providerMessageId, context);
    const [deferred] = await eventsWithWamid(early.id);
    await db.webhookEvent.update({ where: { id: deferred.id }, data: { metaAvailableAt: new Date(0) } });
    await runFunction();
    assert.equal(await transitionCount("HANDOFF_SIMULATED · HUMAN_AGENT → advisor"), 1);
    const inbox = await getConversation(conversation.id);
    assert.equal(inbox.status, "HUMAN");
    assert(inbox.messages.some(row => row.direction === "OUTBOUND" && row.status === "READ"));
  });

  await t.test("Texto Graph por la misma conexión y cierre del perfil oficial", async () => {
    behavior = "accept";
    await saveFlow(flow.id, { diagram: diagram({ type: "text", body: "Texto de prueba" }) });
    const textOperation = await prepare();
    assert.equal(await send(textOperation.id), "ACCEPTED");
    assert.equal(graphOperations.at(-1)?.type, "text");
    assert.deepEqual(graphOperations.at(-1)?.text, { body: "Texto de prueba" });
    assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: textOperation.id } })).providerMessageId, pendingGraphWamid);
    assert.equal(localMetaEnabled({ ...process.env, META_M4_MODE: "official-test" }), false);
  });

  await t.test("M4.2: segunda sesión con MORE_INFO y Graph definitivo sin reintento", async () => {
    await saveFlow(flow.id, { diagram: diagram(buttonDraft) });
    const info = await prepare();
    assert.equal(await send(info.id), "ACCEPTED");
    const context = pendingGraphWamid;
    await deliver(a, reply(wamid(), context, "button_reply", "MORE_INFO"));
    await runFunction();
    assert.equal(await transitionCount("CONTINUE_SIMULATED · MORE_INFO → details · Vista previa: Información del producto de prueba"), 1);
    const denied = await prepare();
    const rejectedServer = createServer((_request, response) =>
      response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 190 } })));
    await new Promise<void>(resolve => rejectedServer.listen(0, "127.0.0.1", resolve));
    try {
      const deniedAddress = rejectedServer.address();
      assert(deniedAddress && typeof deniedAddress === "object");
      const dispatch = () => sendMetaOutbound(denied.id, `http://127.0.0.1:${deniedAddress.port}/`, { ref, token: graphToken });
      assert.equal(await dispatch(), "FAILED");
      assert.equal(await dispatch(), "FAILED");
      assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: denied.id } })).attempts, 1);
    } finally {
      rejectedServer.closeAllConnections();
      rejectedServer.close();
    }
  });

  await t.test("M4.2: reinicio del standalone conserva WAMID e historial; un replay no reabre la sesión", async () => {
    await stopApp(app);
    app = await startApp();
    const [checkout] = await db.conversationEvent.findMany({
      where: { conversationId: conversation.id, description: { startsWith: "CHECKOUT_SIMULATED" } },
    });
    const outbound = await db.outboundMessage.findUniqueOrThrow({ where: { id: checkout.description.split(" · ").at(-1) } });
    assert(outbound.providerMessageId);
    await deliver(a, reply(wamid(), outbound.providerMessageId, "button_reply", "BUY_NOW"));
    await runFunction();
    assert.equal(await transitionCount("CHECKOUT_SIMULATED"), 1);
    assert.equal(await transitionCount("HANDOFF_SIMULATED"), 1);
    assert((await getConversation(conversation.id)).messages.some(message => message.content === "Selección Meta: BUY_NOW"));
  });

  await t.test("20,22,23: recovery de SENDING, ventana cerrada y plantillas pendientes", async () => {
    const at = new Date();
    assert.equal(checkSendWindow(new Date(+at - 86_400_000), "button", at), "TEMPLATE_REQUIRED");
    assert.equal(checkSendWindow(new Date(+at - 86_399_999), "list", at), null);
    assert.equal(checkSendWindow(at, "template", at), "TEMPLATE_NOT_SUPPORTED");
    assert.throws(() => metaMessage({ type: "template", name: "unapproved" }));
    assert.throws(() => metaMessage({ ...buttonDraft, buttons: [...buttonDraft.buttons, { id: "extra", title: "Extra" }] }));

    const queued = wamid();
    await deliver(a, text(queued));
    await db.whatsAppConnection.update({ where: { id: a.id }, data: { metaAssignment: 2 } });
    await drainMeta();
    assert.equal((await eventsWithWamid(queued))[0].error, "META_ASSIGNMENT_CHANGED");
    assert.equal(await db.conversationMessage.count({ where: { externalId: queued } }), 0);
    const closed = await prepare();
    assert.equal(await send(closed.id), "FAILED");
    assert.equal((await db.outboundMessage.findUniqueOrThrow({ where: { id: closed.id } })).lastError, "template_required");
    const crashed = await prepare();
    await db.outboundMessage.update({
      where: { id: crashed.id }, data: { status: "SENDING", attempts: 1, nextAttemptAt: new Date(0) },
    });
    await runWorker();
    assert.equal(await send(crashed.id), "UNCONFIRMED");
    assert.equal(graphOperations.length, 4);
  });

  await t.test("24–30: historial Wasender, flujo previo, secretos, ausencia de actividad comercial y migración", async () => {
    const legacyToken = "synthetic-legacy-secret";
    const legacy = await db.whatsAppConnection.create({ data: {
      provider: "WASENDER", tenantId: a.tenantId, name: "Historial Wasender", status: "CONNECTED", webhookId: randomUUID(),
      credentials: encryptSecret(JSON.stringify({ apiKey: "synthetic-legacy-key", webhookSecret: legacyToken, sessionId: "local" })),
    } });
    const contact = await db.whatsAppContact.create({ data: {
      tenantId: a.tenantId, connectionId: legacy.id, externalId: "99900000099@s.whatsapp.net", phone: "99900000099",
    } });
    const oldConversation = await db.conversation.create({ data: {
      tenantId: a.tenantId, connectionId: legacy.id, contactId: contact.id,
    } });
    const oldMessage = await db.conversationMessage.create({ data: {
      tenantId: a.tenantId, connectionId: legacy.id, conversationId: oldConversation.id,
      direction: "OUTBOUND", content: "Mensaje anterior", externalId: `legacy-${suffix}`,
    } });
    const legacyUrl = `${origin}/api/webhooks/whatsapp/wasender/${legacy.webhookId}`;
    const payload = { event: "message.sent", data: { success: true, key: { id: oldMessage.externalId, fromMe: true } } };
    const request = (key: string) => fetch(legacyUrl, {
      method: "POST", body: JSON.stringify(payload), headers: { "x-webhook-signature": key },
    });
    assert.equal((await request("wrong")).status, 401);
    assert.equal((await request(legacyToken)).status, 200);
    assert.equal((await request(legacyToken)).status, 200);
    assert.equal(await db.webhookEvent.count({ where: { connectionId: legacy.id, provider: "WASENDER" } }), 1);
    assert.equal((await getConversation(oldConversation.id)).messages[0].content, "Mensaje anterior");
    assert.equal((await fetch(`${origin}/api/webhooks/whatsapp/wasender/${a.webhookId}`, { method: "POST" })).status, 404);
    const oldFlow = await createFlow("Flujo anterior");
    await saveFlow(oldFlow.id, { diagram: {
      ...oldFlow.version.diagram, edges: [{ id: "legacy_start_end", source: "start", target: "end" }],
    } });
    assert.equal((await result<FlowDTO>(admin(`flows/${oldFlow.id}/publish`, cookieA, "POST"), "flow")).isPublished, true);
    assert.equal((await admin(`conversations/${conversation.id}/messages`, cookieA, "POST", { text: "No enviar" })).status, 409);
    assert.throws(() => localGraph("https://graph.facebook.com/", graphToken), /deshabilitado/);
    assert.throws(() => localGraph(graphUrl, "nonsynthetic"), /deshabilitado/);
    assert.equal(localMetaEnabled({ ...process.env, VERCEL: "1" }), false);
    assert(!JSON.stringify(await db.outboundMessage.findMany({ where: { tenantId: a.tenantId } })).includes(graphToken));
    assert(!JSON.stringify(await db.webhookEvent.findMany({ where: { tenantId: a.tenantId } })).includes(secret));
    const scope = { tenantId: { in: tenants } };
    assert.equal(await db.order.count({ where: scope }), 0);
    assert.equal(await db.paymentVoucher.count({ where: scope }), 0);
    assert.equal(await db.stockReservation.count({ where: scope }), 0);
    const [migration] = await db.$queryRaw<{ finished_at: Date | null }[]>`
      SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = '20261212000000_meta_ecommerce'
    `;
    assert(migration?.finished_at instanceof Date);
  });

  await t.test("regresión Ecommerce: catálogo, carrito, inventario, pedidos y aislamiento con sesión", async () => {
    const tenant = await db.tenant.findUniqueOrThrow({ where: { id: a.tenantId } });
    const other = await db.tenant.findUniqueOrThrow({ where: { id: b.tenantId } });
    const product = await db.product.create({
      data: { tenantId: tenant.id, name: "Fixture Ecommerce", slug: "fixture-ecommerce", status: "ACTIVE", storeVisible: true },
    });
    const variant = await db.productVariant.create({
      data: { tenantId: tenant.id, productId: product.id, sku: "M42-TEST", name: "Fixture", price: "12.50", stockPhysical: 5 },
    });
    const catalog = await result<{ id: string }[]>(admin("products"), "products");
    assert(catalog.some(item => item.id === product.id));
    assert.deepEqual(await result(admin("products", cookieB), "products"), []);
    assert.equal((await result<unknown[]>(admin("inventory"), "items")).length, 1);
    assert.deepEqual(await result(admin("orders"), "orders"), []);
    const cart = (slug: string) => fetch(`${origin}/api/store/${slug}/cart/validate`, {
      method: "POST", body: JSON.stringify({ items: [{ variantId: variant.id, quantity: 2 }] }),
    });
    assert.equal(await result(cart(tenant.slug), "subtotal"), "25.00");
    assert.deepEqual(await result(cart(other.slug), "invalidVariantIds"), [variant.id]);
    const persisted = await db.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    assert.equal(persisted.stockReserved, 0);
    assert.equal(persisted.stockPhysical, 5);
  });

  await t.test("Conexiones e Inbox: alta Meta junto a Wasender, borrador real, replay y desconexión", async () => {
    const input = { provider: "META", name: "Meta desde configuración", wabaId: `900${suffix}5`, phoneNumberId: `920${suffix}5` };
    const create = (cookie = cookieA) => admin("whatsapp/connections", cookie, "POST", input);
    const connection = await result<ConnectionDTO>(create(), "connection", 201);
    assert.equal(connection.provider, "META");
    assert.equal(connection.metaSynthetic, true);
    assert.equal(connection.status, "PENDING");
    assert.equal((await create(cookieB)).status, 409);
    assert.equal((await admin(`whatsapp/connections/${connection.id}/disconnect`, cookieB, "POST")).status, 404);
    const all = await result<{ provider: string }[]>(admin("whatsapp/connections"), "connections");
    assert(all.some(item => item.provider === "WASENDER"));

    const binding = await db.whatsAppConnection.findUniqueOrThrow({ where: { id: connection.id } });
    const inbound = text(wamid());
    const disconnect = () => admin(`whatsapp/connections/${connection.id}/disconnect`, cookieA, "POST");
    assert.equal((await disconnect()).status, 200);
    await deliver(binding, inbound);
    const [event] = normalize(envelope(packet(binding, [inbound])));
    quarantineKeys.push(`meta:quarantine:${event.dedupe_key}`);
    assert.equal((await admin(`whatsapp/connections/${connection.id}/verify`, cookieA, "POST")).status, 200);
    assert.equal((await db.whatsAppConnection.findUniqueOrThrow({ where: { id: binding.id } })).metaAssignment, 3);
    await deliver(binding, inbound);
    await runFunction();
    const chat = (await listConversations()).find(item => item.connectionId === binding.id);
    assert(chat?.metaSimulation);
    const simulate = (payload: Record<string, unknown>, cookie = cookieA) =>
      admin(`conversations/${chat.id}/messages`, cookie, "POST", { mode: "meta-simulation", ...payload });
    const op = { operationId: randomUUID(), text: "Texto sintético desde bandeja" };
    assert.equal((await simulate(op, cookieB)).status, 409);
    const outgoing = await Promise.all([simulate(op), simulate(op)]);
    assert(outgoing.every(response => response.status === 201));
    assert.equal(await db.conversationMessage.count({ where: { conversationId: chat.id, content: op.text } }), 1);

    const flowOp = { operationId: randomUUID(), flowVersionId: head.draftVersionId, messageNode: "offer" };
    assert.equal(await result(simulate(flowOp), "status", 201), "ACCEPTED");
    const sent = await db.outboundMessage.findUniqueOrThrow({ where: { id: flowOp.operationId } });
    assert(sent.providerMessageId && sent.providerMessageId.startsWith("wamid.synthetic-m4."));
    const tap = reply(wamid(), sent.providerMessageId, "button_reply", "BUY_NOW");
    await deliver(binding, tap, tap, reply(wamid(), sent.providerMessageId, "button_reply", "BUY_NOW"));
    await runFunction();
    const details = await getConversation(chat.id);
    assert.equal(details.events.filter(item => item.description.startsWith("CHECKOUT_SIMULATED")).length, 1);
    const blockedOrder = await admin(`conversations/${chat.id}/order`, cookieA, "POST", {
      customerName: "Contacto sintético", deliveryMode: "PICKUP", paymentMethod: "CASH_ON_DELIVERY",
      items: [{ variantId: "unused-variant", quantity: 1 }],
    }, { "Idempotency-Key": randomUUID() });
    assert.equal(blockedOrder.status, 409);
    assert.match((await blockedOrder.json()).error, /conexión Meta oficial/);
    assert.equal(await db.order.count({ where: { conversationId: chat.id } }), 0);
    const page = await fetch(`${origin}/dashboard/conversations?connection=${binding.id}&conversation=${chat.id}`, { headers: { cookie: cookieA } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Simular envío/);
    assert.equal((await disconnect()).status, 200);
    assert.equal((await simulate({ ...op, operationId: randomUUID() })).status, 409);
    assert.equal((await admin(`whatsapp/connections/${connection.id}`, cookieA, "DELETE")).status, 409);
    assert((await getConversation(chat.id)).messages.some(message => message.content === op.text));
  });

  await t.test("Wasender: la bandeja encola y su adaptador envía mediante un transporte simulado", async t => {
    const chat = (await listConversations()).find(item => item.provider === "WASENDER");
    assert(chat);
    const message = await result<{ id: string; status: string }>(
      admin(`conversations/${chat.id}/messages`, cookieA, "POST", { text: "Fixture Wasender" }), "message", 201,
    );
    assert.equal(message.status, "PENDING");
    const original = process.env.WASENDER_API_BASE_URL;
    process.env.WASENDER_API_BASE_URL = "http://127.0.0.1:9";
    t.after(() => {
      if (original === undefined) delete process.env.WASENDER_API_BASE_URL;
      else process.env.WASENDER_API_BASE_URL = original;
    });
    const outgoing = t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      assert.equal(url, "http://127.0.0.1:9/api/send-message");
      assert.deepEqual(JSON.parse(String(init?.body)), { to: "99900000099", text: "Fixture Wasender" });
      return Response.json({ success: true, data: { msgId: "fixture-wasender-send" } });
    });
    assert.deepEqual(await processOutboundBatch(), { processed: 1, sent: 1, failed: 0 });
    assert.equal(outgoing.mock.callCount(), 1);
    assert.equal((await db.outboundMessage.findFirstOrThrow({ where: { conversationMessageId: message.id } })).providerMessageId,
      "fixture-wasender-send");
  });
});
