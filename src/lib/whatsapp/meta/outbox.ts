import "server-only";
import { randomUUID } from "node:crypto";
import type { OutboundMessage, Prisma } from "@prisma/client";
import { prepareMetaDecision, resolveMetaReply, type MetaDraft } from "../../flows/meta-preview";
import { normalizeDiagram } from "../../flows/validation";
import { metaScope, metaTransaction, verifyMetaDatabase } from "./database";
import { checkSendWindow, localGraph, managedGraph, officialGraph } from "./graph";
import type { GraphResult } from "./graph-result";
import { metaMessage, type ApprovedMetaTemplate } from "./messages";
import { activeMeta, metaIdentity, metaProfile, operationIdPattern, type MetaProfile } from "./profile";
import { managedCredential } from "./managed-credentials";
import { managedGraphSettings, verifyManagedTemplate } from "./managed-graph";

export type MetaPlan = {
  assignment: number;
  wabaId: string;
  phoneNumberId: string;
  flowVersionId: string | null;
  revision: number | null;
  messageNode: string | null;
  replyType: string | null;
  draft: MetaDraft;
  options: Record<string, { nodeId: string; outcome: string; preview?: string }>;
};

export function readPlan(row: Pick<OutboundMessage, "metaSnapshot">) {
  return row.metaSnapshot as MetaPlan | null;
}

export async function lockConnection(tx: Prisma.TransactionClient, id: string, tenantId: string, profile: MetaProfile) {
  await tx.$queryRaw`SELECT id FROM "whatsapp_connections" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR SHARE`;
  const connection = await tx.whatsAppConnection.findFirst({ where: { id, tenantId } });
  return activeMeta(connection, profile) ? connection : null;
}

export async function lockOutbound(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM "outbound_messages" WHERE id = ${id} FOR UPDATE`;
  return tx.outboundMessage.findUnique({ where: { id } });
}

type Prepare = { operationId: string; tenantId: string; conversationId: string } & (
  | { flowVersionId: string; messageNode: string; useApprovedTemplate?: boolean; text?: never }
  | { text: string; flowVersionId?: never; messageNode?: never; useApprovedTemplate?: never }
);

/** Called by the operator with a verified tenant; Graph input cannot select it. */
export async function prepareMetaOutbound(input: Prepare, managed?: { ref: string; template?: ApprovedMetaTemplate }) {
  const profile = metaProfile();
  const official = profile?.kind === "official-test" ? officialGraph(input.operationId) : null;
  if (!profile || !operationIdPattern.test(input.operationId) ||
      (profile.kind === "official-test" && (!official || input.text !== undefined)) ||
      (profile.kind === "managed" && (!managed || !managedSendEnabled(profile))) ||
      (input.useApprovedTemplate && !official?.template)) {
    throw new Error("Operación Meta no autorizada");
  }
  return metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${input.operationId}, 0))`;
    const prior = await tx.outboundMessage.findUnique({ where: { id: input.operationId } });
    if (prior) {
      const plan = readPlan(prior);
      if (!plan || prior.tenantId !== input.tenantId || prior.conversationId !== input.conversationId ||
          plan.flowVersionId !== (input.flowVersionId ?? null) || plan.messageNode !== (input.messageNode ?? null) ||
          (input.text !== undefined && prior.text !== input.text) ||
          (input.useApprovedTemplate && plan.draft.type !== "template")) {
        throw new Error("Operación Meta ya reservada");
      }
      return prior;
    }
    const scope = await tx.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId },
      select: { connectionId: true },
    });
    const connection = scope && await lockConnection(tx, scope.connectionId, input.tenantId, profile);
    if (!connection) throw new Error("Conexión Meta no habilitada para el negocio");
    if (managed && connection.metaCredentialRef !== managed.ref) throw new Error("La autorización Meta cambió");
    await tx.$queryRaw`SELECT id FROM "conversations" WHERE id = ${input.conversationId} AND "tenantId" = ${input.tenantId} FOR UPDATE`;
    const conversation = await tx.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId, status: { not: "RESOLVED" } },
      include: { contact: true },
    });
    const recipient = conversation?.contact.phone;
    if (!conversation || conversation.connectionId !== connection.id || conversation.contact.tenantId !== input.tenantId ||
        conversation.contact.connectionId !== connection.id || !recipient || !metaIdentity(profile, { phone: recipient }) ||
        conversation.contact.externalId !== `phone:${recipient}`) throw new Error("Destinatario Meta no válido");
    const unresolved = await tx.outboundMessage.findFirst({
      where: {
        tenantId: input.tenantId, connectionId: connection.id, conversationId: conversation.id,
        status: { in: ["PENDING", "SENDING", "UNCONFIRMED"] },
      },
    });
    if (unresolved) throw new Error("Reconcilie la operación Meta anterior");

    const version = input.flowVersionId ? await tx.salesFlowVersion.findFirst({
      where: { id: input.flowVersionId, tenantId: input.tenantId, flow: { tenantId: input.tenantId } },
    }) : null;
    if (input.flowVersionId && !version) throw new Error("Versión de flujo no encontrada");
    const diagram = version && normalizeDiagram({ nodes: version.nodes, edges: version.edges });
    const node = diagram?.nodes.find(node => node.id === input.messageNode && node.type === "MESSAGE");
    const configuredDraft = node?.config.metaDraft;
    const draft: MetaDraft | undefined = input.text !== undefined ? { type: "text", body: input.text }
      : node && (input.useApprovedTemplate && configuredDraft?.type !== "template" ? official?.template : configuredDraft);
    if (!draft) throw new Error("El bloque no contiene un mensaje Meta");
    metaMessage(draft, managed?.template ?? official?.template);
    const decisionScope = {
      tenantId: input.tenantId, connectionId: connection.id, participant: conversation.contact.externalId,
      assignmentId: String(connection.metaAssignment), contextWamid: "pending",
    };
    const interactive = draft.type === "button" || draft.type === "list";
    const pending = interactive && diagram && version && input.messageNode
      ? prepareMetaDecision(diagram, version.id, input.messageNode, decisionScope) : null;
    if (interactive && !pending) throw new Error("Conecte el mensaje a una decisión con IDs estables");
    const options = Object.fromEntries((pending?.optionIds ?? []).map(optionId => {
      const reply = pending && diagram && version && resolveMetaReply(diagram, version.id, pending, {
        ...decisionScope, optionId, replyType: pending.replyType,
      });
      if (!reply) throw new Error("Cada ID Meta requiere exactamente una salida");
      const target = reply.target;
      const outcome = target.type === "CHECKOUT" ? "CHECKOUT_SIMULATED"
        : target.type === "END" && target.config.endMode === "HANDOFF" ? "HANDOFF_SIMULATED"
        : target.type === "END" ? "CLOSE_SIMULATED" : "CONTINUE_SIMULATED";
      const next = target.type === "MESSAGE" ? target.config.metaDraft : undefined;
      return [optionId, { nodeId: target.id, outcome, ...(next?.type === "text" ? { preview: next.body } : {}) }];
    }));
    const plan: MetaPlan = {
      assignment: connection.metaAssignment, wabaId: connection.metaWabaId, phoneNumberId: connection.metaPhoneNumberId,
      flowVersionId: version?.id ?? null, revision: version?.revision ?? null, messageNode: input.messageNode ?? null,
      replyType: pending?.replyType ?? null, draft, options,
    };
    const refs = { tenantId: input.tenantId, connectionId: connection.id, conversationId: conversation.id };
    const body = draft.type === "template" ? `Plantilla Meta: ${draft.name}` : draft.body;
    const message = await tx.conversationMessage.create({
      data: { ...refs, direction: "OUTBOUND", content: body, media: { meta: { format: draft.type } } },
    });
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { lastMessage: body, lastMessageAt: message.createdAt },
    });
    return tx.outboundMessage.create({
      data: { ...refs, id: input.operationId, conversationMessageId: message.id, text: body, to: recipient,
        metaSnapshot: plan },
    });
  });
}

export async function finalizeMetaSend(
  tx: Prisma.TransactionClient, row: OutboundMessage, result: GraphResult,
) {
  const accepted = result.state === "accepted";
  const ambiguous = result.state === "unconfirmed";
  await tx.outboundMessage.update({
    where: { id: row.id },
    data: {
      status: accepted ? "ACCEPTED" : ambiguous ? "UNCONFIRMED" : "FAILED",
      lastError: accepted ? null : result.state,
      ...(accepted ? { providerMessageId: result.wamid } : {}),
    },
  });
  await tx.conversationMessage.update({
    where: { id: row.conversationMessageId },
    data: {
      status: accepted ? "ACCEPTED" : ambiguous ? "UNCERTAIN" : "FAILED",
      ...(accepted ? { externalId: result.wamid } : {}),
    },
  });
}

export async function recoverMetaSends(profile: MetaProfile) {
  return metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const expired = await tx.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM "outbound_messages" o JOIN "whatsapp_connections" c ON c.id = o."connectionId"
      WHERE ${metaScope(profile)} AND o."metaSnapshot" IS NOT NULL
        AND o.status = 'SENDING' AND o."nextAttemptAt" <= now()
      ORDER BY o."nextAttemptAt" LIMIT 4 FOR UPDATE OF o SKIP LOCKED
    `;
    for (const { id } of expired) {
      const row = await tx.outboundMessage.findUniqueOrThrow({ where: { id } });
      await finalizeMetaSend(tx, row, { state: "unconfirmed" });
    }
    return expired.length;
  });
}

export async function sendMetaOutbound(operationId: string, endpoint: string, credential: { ref: string; token: string }) {
  const profile = metaProfile();
  if (profile?.kind !== "local") throw new Error("Perfil Meta local requerido");
  const send = localGraph(endpoint, credential.token);
  return dispatchMeta(operationId, profile, credential.ref, send);
}

export async function sendOfficialMetaOutbound(operationId: string) {
  const profile = metaProfile();
  const transport = officialGraph(operationId);
  if (profile?.kind !== "official-test" || !transport) throw new Error("Envío oficial no autorizado");
  return dispatchMeta(operationId, profile, transport.ref, transport.send, transport.template);
}

export function managedSendEnabled(profile: MetaProfile | null) {
  return profile?.kind === "managed" && process.env.META_MANAGED_PROCESSING_ENABLED === "true" &&
    process.env.META_MANAGED_SEND_ENABLED === "true" && Boolean(managedGraphSettings());
}

export async function sendManagedMetaOutbound(input: Prepare) {
  const profile = metaProfile();
  const settings = managedGraphSettings();
  if (!profile || !managedSendEnabled(profile) || !settings || !operationIdPattern.test(input.operationId)) {
    throw new Error("Envío Meta no autorizado");
  }
  const scope = await metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const chat = await tx.conversation.findFirst({
      where: {
        id: input.conversationId, tenantId: input.tenantId, status: { not: "RESOLVED" },
        connection: { tenantId: input.tenantId }, contact: { tenantId: input.tenantId },
      },
      include: { connection: true, contact: true },
    });
    if (!chat || !activeMeta(chat.connection, profile) || chat.contact.tenantId !== input.tenantId ||
        chat.contact.connectionId !== chat.connectionId || !chat.contact.phone ||
        chat.contact.externalId !== `phone:${chat.contact.phone}`) return null;
    const credential = managedCredential(chat.connection);
    if (!credential) return null;
    const version = input.flowVersionId && await tx.salesFlowVersion.findFirst({
      where: { id: input.flowVersionId, tenantId: input.tenantId, flow: { tenantId: input.tenantId } },
      select: { nodes: true, edges: true },
    });
    const node = version && normalizeDiagram(version).nodes.find(node => node.id === input.messageNode && node.type === "MESSAGE");
    return { connection: chat.connection, recipient: chat.contact.phone, credential, draft: node ? node.config.metaDraft : undefined };
  });
  if (!scope) throw new Error("Conexión Meta no habilitada para este destinatario");
  const { connection, recipient, credential, draft } = scope;
  const template = draft?.type === "template"
    ? await verifyManagedTemplate(connection.metaWabaId, credential.token, draft, settings) : undefined;
  const row = await prepareMetaOutbound(input, { ref: credential.ref, template });
  const send = managedGraph(settings, credential.token, connection.metaPhoneNumberId, recipient, template);
  const status = await dispatchMeta(row.id, profile, credential.ref, send, template, input.tenantId);
  return { operationId: row.id, status };
}

/** Called under the connection's exclusive lock, following the sender's lock order. */
export async function cancelPendingManagedSends(tx: Prisma.TransactionClient, connection: { id: string; tenantId: string }) {
  const rows = await tx.outboundMessage.updateManyAndReturn({
    where: { connectionId: connection.id, tenantId: connection.tenantId, status: "PENDING" },
    data: { status: "FAILED", lastError: "META_AUTHORIZATION_CHANGED" }, select: { conversationMessageId: true },
  });
  if (rows.length) await tx.conversationMessage.updateMany({
    where: { tenantId: connection.tenantId, connectionId: connection.id, id: { in: rows.map(row => row.conversationMessageId) } },
    data: { status: "FAILED" },
  });
}

/** From the shared inbox; accepts only synthetic connections and never calls Graph. */
export async function simulateMetaOutbound(input: Prepare) {
  const profile = metaProfile();
  if (!profile?.synthetic) throw new Error("Simulación Meta no habilitada");
  const row = await prepareMetaOutbound(input);
  const status = await dispatchMeta(row.id, profile, "synthetic", async () => ({
    state: "accepted", wamid: `wamid.synthetic-m4.${randomUUID()}`,
  }));
  return { operationId: row.id, status };
}

async function dispatchMeta(
  operationId: string, profile: MetaProfile, credentialRef: string, send: ReturnType<typeof localGraph>,
  approvedTemplate?: ApprovedMetaTemplate,
  tenantId?: string,
) {
  const claim = await metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const pending = await tx.outboundMessage.findUnique({ where: { id: operationId } });
    if (!pending || (tenantId && pending.tenantId !== tenantId) || pending.status !== "PENDING" || !readPlan(pending)) return null;
    const binding = await lockConnection(tx, pending.connectionId, pending.tenantId, profile);
    const row = await lockOutbound(tx, pending.id);
    const plan = row && readPlan(row);
    if (row?.status !== "PENDING" || !plan) return null;
    const conversation = await tx.conversation.findFirst({
      where: { id: row.conversationId, tenantId: row.tenantId, connectionId: row.connectionId, status: { not: "RESOLVED" } },
      include: { contact: true },
    });
    if (!binding || binding.metaCredentialRef !== credentialRef || binding.metaAssignment !== plan.assignment ||
        binding.metaWabaId !== plan.wabaId || binding.metaPhoneNumberId !== plan.phoneNumberId ||
        conversation?.contact.tenantId !== row.tenantId || conversation.contact.connectionId !== row.connectionId ||
        conversation.contact.phone !== row.to || conversation.contact.externalId !== `phone:${row.to}` ||
        !metaIdentity(profile, { phone: row.to })) {
      throw new Error("La asignación o el destinatario Meta no coinciden");
    }
    const now = new Date();
    const [last] = await tx.$queryRaw<{ at: number | null }[]>`
      SELECT max((payload #>> '{payload,timestamp}')::double precision) AS at
      FROM "webhook_events"
      WHERE "tenantId" = ${row.tenantId} AND "connectionId" = ${row.connectionId}
        AND provider = 'META' AND status = 'PROCESSED' AND "metaAssignment" = ${plan.assignment}
        AND event IN ('TEXT', 'INTERACTIVE') AND payload #>> '{payload,sender,phone}' = ${row.to}
        AND (payload #>> '{payload,timestamp}')::double precision <= ${now.getTime() / 1000}
    `;
    // Validate the persisted payload before committing the one outbound attempt.
    metaMessage(plan.draft, approvedTemplate);
    const window = checkSendWindow(last.at === null ? null : new Date(last.at * 1000), plan.draft.type, now, !!approvedTemplate);
    if (window) {
      await finalizeMetaSend(tx, row, { state: "template_required" });
      return null;
    }
    await tx.outboundMessage.update({
      where: { id: row.id }, data: { status: "SENDING", attempts: { increment: 1 }, nextAttemptAt: new Date(Date.now() + 30_000) },
    });
    await tx.conversationMessage.update({ where: { id: row.conversationMessageId }, data: { status: "PROCESSING" } });
    return { row, plan };
  });
  if (!claim) {
    const binding = profile.binding;
    return metaTransaction(async tx => {
      await verifyMetaDatabase(tx, profile);
      const row = await tx.outboundMessage.findFirst({
        where: { id: operationId, tenantId: binding?.tenantId ?? tenantId, ...(binding ? { connectionId: binding.connectionId } : {}) },
        select: { status: true },
      });
      return row?.status ?? null;
    });
  }
  const result = await send({
    phoneNumberId: claim.plan.phoneNumberId, recipient: claim.row.to, draft: claim.plan.draft, operationId,
  });
  return metaTransaction(async tx => {
    await verifyMetaDatabase(tx, profile);
    const row = await lockOutbound(tx, operationId);
    if (!row) return null;
    // A signed STATUS may already have confirmed the send while Graph was in flight.
    if (row.status === "SENDING" || (row.status === "UNCONFIRMED" && result.state === "accepted")) {
      await finalizeMetaSend(tx, row, result);
      return (await tx.outboundMessage.findUniqueOrThrow({ where: { id: row.id } })).status;
    }
    return row.status;
  });
}
