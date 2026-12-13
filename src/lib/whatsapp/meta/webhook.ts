import "server-only";
import type { Prisma } from "@prisma/client";
import { metaTransaction, verifyMetaDatabase } from "./database";
import { normalize, type InboundEvent } from "./events";
import { activeMeta, isSyntheticSecret, metaBindingSelect, metaIdentity, metaProfile, type MetaProfile } from "./profile";
import { BodyError, equalSecret, hmac, readWebBytes, validSignature } from "./security";

function text(status: number, body: string) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export async function verifyMeta(request: Request) {
  const profile = metaProfile();
  const token = profile?.kind === "local" ? process.env.META_M4_VERIFY_TOKEN : process.env.META_WEBHOOK_VERIFY_TOKEN;
  if (!profile || !validSecret(profile, token)) return text(404, "not found");
  const query = new URL(request.url).searchParams;
  const challenge = query.get("hub.challenge");
  const candidate = query.get("hub.verify_token");
  if (query.get("hub.mode") !== "subscribe" || !candidate || !equalSecret(candidate, token)) return text(403, "forbidden");
  if (challenge === null) return text(400, "missing challenge");
  if (profile.database) {
    try { await metaTransaction(tx => verifyMetaDatabase(tx, profile)); }
    catch { return text(503, "temporarily unavailable"); }
  }
  return text(200, challenge);
}

function validSecret(profile: MetaProfile, value?: string): value is string {
  return profile.synthetic ? isSyntheticSecret(value) : !!value && /^[\x21-\x7e]{24,256}$/.test(value) && !value.startsWith("synthetic-");
}

async function persist(events: InboundEvent[], profile: MetaProfile) {
  return metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const ids = [...new Set(events.flatMap(event => event.phone_number_id ? [event.phone_number_id] : []))];
    const bindings = await tx.whatsAppConnection.findMany({
      where: { metaPhoneNumberId: { in: ids } }, select: metaBindingSelect,
    });
    const byNumber = new Map(bindings.map(binding => [binding.metaPhoneNumberId, binding]));
    const data: Prisma.WebhookEventCreateManyInput[] = events.map(event => {
      const binding = byNumber.get(event.phone_number_id) ?? null;
      const matched = activeMeta(binding, profile) && binding.metaWabaId === event.waba_id ? binding : null;
      const participant = event.kind === "STATUS" ? event.payload.recipient
        : event.kind === "TEXT" || event.kind === "INTERACTIVE" ? event.payload.sender : undefined;
      const accepted = matched && metaIdentity(profile, participant);
      return {
        provider: "META", dedupeKey: `${accepted ? "meta" : "meta:quarantine"}:${event.dedupe_key}`, event: event.kind,
        status: accepted ? "RECEIVED" : "IGNORED",
        tenantId: accepted ? matched.tenantId : null, connectionId: accepted ? matched.id : null,
        metaAssignment: accepted ? matched.metaAssignment : null,
        payload: accepted ? event as Prisma.InputJsonValue : { category: "quarantined" },
        error: accepted ? null : "META_QUARANTINED",
      };
    });
    await tx.webhookEvent.createMany({ skipDuplicates: true, data });
    const pending = data.filter(event => event.status === "RECEIVED").map(event => event.dedupeKey);
    // A replay can wake an earlier committed job when its first signal was lost.
    return pending.length > 0 && Boolean(await tx.webhookEvent.findFirst({
      where: { dedupeKey: { in: pending }, status: "RECEIVED" }, select: { id: true },
    }));
  });
}

export async function receiveMeta(request: Request, wake?: () => void) {
  const profile = metaProfile();
  const secret = profile?.kind === "local" ? process.env.META_M4_APP_SECRET : process.env.META_APP_SECRET;
  if (!profile || !validSecret(profile, secret)) return text(404, "not found");
  let events: InboundEvent[];
  try {
    const signature = request.headers.get("x-hub-signature-256") ?? undefined;
    if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return text(401, "invalid signature");
    const body = await readWebBytes(request, 256 * 1024, 5000);
    if (!validSignature(signature, hmac(secret, body))) return text(401, "invalid signature");
    events = normalize(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch (error) {
    return text(error instanceof BodyError ? error.status : 400, "invalid body");
  }
  let queued: boolean;
  try {
    queued = await persist(events, profile);
  } catch {
    return text(503, "temporarily unavailable");
  }
  if (queued && wake) {
    try { wake(); } catch { console.warn("meta_wake_registration_failed"); }
  }
  return text(200, "EVENT_RECEIVED");
}
