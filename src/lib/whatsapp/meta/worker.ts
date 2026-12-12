import "server-only";
import type { Prisma, WebhookEvent } from "@prisma/client";
import { metaScope, metaTransaction, verifyMetaDatabase } from "./database";
import { type InboundEvent, statusRank } from "./events";
import { finalizeMetaSend, lockConnection, lockOutbound, readPlan, recoverMetaSends } from "./outbox";
import { metaIdentity, metaProfile, metaWamid, type MetaProfile } from "./profile";

const MAX_ATTEMPTS = 8;
const DAY_MS = 86_400_000;
type Claim = { id: string; metaAttempts: number };

async function claim(profile: MetaProfile) {
  return metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const [job] = await tx.$queryRaw<Claim[]>`
    WITH next AS (
      SELECT w.id FROM "webhook_events" w JOIN "whatsapp_connections" c ON c.id = w."connectionId"
      WHERE ${metaScope(profile)} AND w.provider = 'META' AND w.status = 'RECEIVED' AND w."metaAssignment" IS NOT NULL
        AND w."metaAvailableAt" <= now() AND (w."metaLeaseUntil" IS NULL OR w."metaLeaseUntil" <= now())
      ORDER BY w."metaAvailableAt", w.id LIMIT 1 FOR UPDATE OF w SKIP LOCKED
    )
    UPDATE "webhook_events" w SET "metaLeaseUntil" = now() + interval '30 seconds', "metaAttempts" = w."metaAttempts" + 1
    FROM next WHERE w.id = next.id RETURNING w.id, w."metaAttempts"
    `;
    return job;
  });
}

async function defer(job: Claim, reason: string, profile: MetaProfile) {
  const terminal = job.metaAttempts >= MAX_ATTEMPTS;
  await metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    await tx.webhookEvent.updateMany({
    where: { id: job.id, status: "RECEIVED", metaAttempts: job.metaAttempts },
    data: {
      status: terminal ? "FAILED" : "RECEIVED", error: reason, metaLeaseUntil: null,
      metaAvailableAt: new Date(Date.now() + Math.min(2 ** job.metaAttempts, 300) * 1000),
      processedAt: terminal ? new Date() : null,
    },
    });
  });
}

type Work = { tenantId: string; connectionId: string; assignment: number; profile: MetaProfile };
type StatusEvent = Extract<InboundEvent, { kind: "STATUS" }>;
const messageStatus = { sent: "SENT", delivered: "DELIVERED", read: "READ", played: "READ", failed: "FAILED" } as const;

async function projectStatus(tx: Prisma.TransactionClient, scope: Work, event: StatusEvent) {
  const { wamid, recipient, correlationId, timestamp, status, participantKey } = event.payload;
  if (!metaWamid(scope.profile, wamid) || participantKey) return "META_STATUS_NOT_CORRELATED";
  const refs = { tenantId: scope.tenantId, connectionId: scope.connectionId };
  const row = await tx.outboundMessage.findFirst({
    where: { ...refs, OR: [{ providerMessageId: wamid }, ...(correlationId ? [{ id: correlationId }] : [])] },
    orderBy: { providerMessageId: { sort: "asc", nulls: "last" } },
  });
  if (!row || metaIdentity(scope.profile, recipient) !== `phone:${row.to}`) return "META_STATUS_NOT_CORRELATED";
  const current = await lockOutbound(tx, row.id);
  if (!current || readPlan(current)?.assignment !== scope.assignment ||
      (correlationId && correlationId !== current.id)) return "META_STATUS_NOT_CORRELATED";
  if (current.status === "SENDING" || current.status === "UNCONFIRMED") {
    const start = current.nextAttemptAt.getTime() - 30_000;
    if (correlationId !== current.id || timestamp * 1000 < Math.floor(start / 1000) * 1000 ||
        timestamp * 1000 > Date.now() + 60_000 || timestamp * 1000 > start + DAY_MS) return "META_STATUS_NOT_CORRELATED";
    await finalizeMetaSend(tx, current, { state: "accepted", wamid });
  } else if (current.status !== "ACCEPTED" || current.providerMessageId !== wamid) {
    return "META_STATUS_NOT_CORRELATED";
  }
  const message = await tx.conversationMessage.findUniqueOrThrow({ where: { id: current.conversationMessageId } });
  const rank = Object.hasOwn(statusRank, message.providerStatus ?? "")
    ? statusRank[message.providerStatus as keyof typeof statusRank] : 0;
  if (statusRank[status] > rank) {
    await tx.conversationMessage.update({
      where: { id: message.id }, data: { status: messageStatus[status], providerStatus: status },
    });
  }
  return null;
}

type InboundMessage = Extract<InboundEvent, { kind: "TEXT" | "INTERACTIVE" }>;

async function projectMessage(tx: Prisma.TransactionClient, scope: Work, event: InboundMessage) {
  const { sender, wamid, timestamp } = event.payload;
  const externalId = metaIdentity(scope.profile, sender);
  if (!externalId || !metaWamid(scope.profile, wamid)) return "META_IDENTITY_INVALID";
  const eventAt = new Date(timestamp * 1000);
  if (eventAt.getTime() > Date.now() + 60_000) return "META_FUTURE_TIMESTAMP";
  const { tenantId, connectionId } = scope;
  const key = JSON.stringify([connectionId, externalId]);
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const replay = await tx.conversationMessage.findUnique({
    where: { connectionId_externalId: { connectionId, externalId: wamid } },
    select: { id: true },
  });
  if (replay) return event.kind === "INTERACTIVE" ? "META_REPLY_WITHOUT_TRANSITION" : null;
  const contact = await tx.whatsAppContact.upsert({
    where: { connectionId_externalId: { connectionId, externalId } },
    create: { tenantId, connectionId, externalId, phone: sender.phone, addressingMode: sender.phone ? "PHONE" : "BSUID" },
    update: {},
  });
  if (contact.tenantId !== tenantId) return "META_CONTACT_SCOPE_MISMATCH";
  const conversation = await tx.conversation.upsert({
    where: { connectionId_contactId: { connectionId, contactId: contact.id } },
    create: { tenantId, connectionId, contactId: contact.id, lastMessageAt: eventAt },
    update: {},
  });
  if (conversation.tenantId !== tenantId) return "META_CONVERSATION_SCOPE_MISMATCH";
  const refs = { tenantId, connectionId, conversationId: conversation.id };
  let branch: { nodeId: string; outcome: string; preview?: string } | undefined;
  if (event.kind === "INTERACTIVE" && event.payload.contextWamid) {
    const reply = event.payload;
    const prior = await tx.outboundMessage.findFirst({ where: { ...refs, providerMessageId: reply.contextWamid } });
    const outbound = prior && await lockOutbound(tx, prior.id);
    const plan = outbound && readPlan(outbound);
    if (!outbound) {
      const awaiting = await tx.outboundMessage.findFirst({
        where: { ...refs, status: { in: ["SENDING", "UNCONFIRMED"] } }, select: { id: true },
      });
      if (awaiting) return "META_AWAITING_WAMID";
    } else if (plan?.assignment === scope.assignment && plan.replyType === reply.replyType &&
        outbound.status === "ACCEPTED" && !outbound.metaConsumedAt && outbound.to === sender.phone &&
        eventAt.getTime() >= Math.floor((outbound.nextAttemptAt.getTime() - 30_000) / 1000) * 1000 &&
        eventAt.getTime() <= outbound.nextAttemptAt.getTime() - 30_000 + DAY_MS &&
        Object.hasOwn(plan.options, reply.optionId)) {
      branch = plan.options[reply.optionId];
      await tx.outboundMessage.update({ where: { id: outbound.id }, data: { metaConsumedAt: new Date() } });
      const preview = branch.preview ? ` · Vista previa: ${branch.preview}` : "";
      const description = `${branch.outcome} · ${reply.optionId} → ${branch.nodeId}${preview} · ${outbound.id}`;
      await tx.conversationEvent.create({
        data: { tenantId, conversationId: conversation.id, type: branch.outcome === "HANDOFF_SIMULATED" ? "MODE_CHANGED" : "MESSAGE_IN", description },
      });
    }
  }
  const content = event.kind === "TEXT" ? event.payload.body : `Selección Meta: ${event.payload.optionId}`;
  const inserted = await tx.conversationMessage.createMany({
    skipDuplicates: true,
    data: {
      ...refs, externalId: wamid, direction: "INBOUND", content, status: "DELIVERED", eventAt,
      ...(event.kind === "INTERACTIVE" ? { media: { meta: {
        optionId: event.payload.optionId, replyType: event.payload.replyType, contextWamid: event.payload.contextWamid ?? null,
      } } } : {}),
    },
  });
  if (inserted.count || branch?.outcome === "HANDOFF_SIMULATED") {
    await tx.conversation.update({
      where: { id: conversation.id }, data: {
        ...(inserted.count ? { unreadCount: { increment: 1 } } : {}),
        ...(inserted.count && eventAt >= conversation.lastMessageAt ? { lastMessage: content, lastMessageAt: eventAt } : {}),
        ...(branch?.outcome === "HANDOFF_SIMULATED" ? { status: "HUMAN", mode: "HUMAN" } : {}),
      },
    });
  }
  return event.kind === "INTERACTIVE" && !branch ? "META_REPLY_WITHOUT_TRANSITION" : null;
}

async function project(tx: Prisma.TransactionClient, row: WebhookEvent, profile: MetaProfile) {
  if (!row.tenantId || !row.connectionId || row.metaAssignment === null) return "META_ASSIGNMENT_MISSING";
  const event = row.payload as InboundEvent;
  const connection = await lockConnection(tx, row.connectionId, row.tenantId, profile);
  if (!connection || connection.metaAssignment !== row.metaAssignment || connection.metaPhoneNumberId !== event.phone_number_id ||
      connection.metaWabaId !== event.waba_id) return "META_ASSIGNMENT_CHANGED";
  const scope = { tenantId: row.tenantId, connectionId: row.connectionId, assignment: row.metaAssignment, profile };
  if (event.kind === "STATUS") return projectStatus(tx, scope, event);
  if (event.kind === "TEXT" || event.kind === "INTERACTIVE") return projectMessage(tx, scope, event);
  return "META_UNSUPPORTED";
}

/** No HTTP calls or commercial side effects. Stop admitting work before the Function deadline. */
export async function drainMeta(limit = 10, deadline = performance.now() + 12_000) {
  const profile = metaProfile();
  if (!profile || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("Lote Meta no permitido");
  await recoverMetaSends(profile);
  let processed = 0;
  for (; processed < limit && performance.now() < deadline; processed++) {
    const job = await claim(profile);
    if (!job) break;
    try {
      const waiting = await metaTransaction(async tx => {
        await verifyMetaDatabase(tx, profile);
        await tx.$queryRaw`SELECT id FROM "webhook_events" WHERE id = ${job.id} FOR UPDATE`;
        const row = await tx.webhookEvent.findUnique({ where: { id: job.id } });
        if (!row || row.metaAttempts !== job.metaAttempts || row.status !== "RECEIVED") return false;
        if (job.metaAttempts > MAX_ATTEMPTS) return true;
        const note = await project(tx, row, profile);
        if (note === "META_AWAITING_WAMID") return true;
        await tx.webhookEvent.update({
          where: { id: row.id }, data: {
            status: note && note !== "META_REPLY_WITHOUT_TRANSITION" ? "IGNORED" : "PROCESSED",
            error: note, processedAt: new Date(), metaLeaseUntil: null,
          },
        });
        return false;
      });
      if (waiting) await defer(job, "META_AWAITING_WAMID", profile);
    } catch {
      await defer(job, "META_PROCESSING_RETRY", profile);
    }
  }
  return processed;
}

export async function nextMetaWake(profile: MetaProfile) {
  return metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const [result] = await tx.$queryRaw<{ delay: number | null }[]>`
      SELECT LEAST(300, GREATEST(1, ceil(extract(epoch FROM (min(due) - now())))))::int AS delay
      FROM (
        SELECT greatest(w."metaAvailableAt", w."metaLeaseUntil") AS due
        FROM "webhook_events" w JOIN "whatsapp_connections" c ON c.id = w."connectionId"
        WHERE ${metaScope(profile)} AND w.provider = 'META' AND w.status = 'RECEIVED' AND w."metaAssignment" IS NOT NULL
        UNION ALL
        SELECT o."nextAttemptAt" FROM "outbound_messages" o JOIN "whatsapp_connections" c ON c.id = o."connectionId"
        WHERE ${metaScope(profile)} AND o.status = 'SENDING' AND o."metaSnapshot" IS NOT NULL
      ) pending
      HAVING count(*) > 0
    `;
    return result?.delay ?? null;
  });
}
