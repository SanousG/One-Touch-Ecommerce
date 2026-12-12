import { getApiFlowActor } from "@/lib/flows/service";
import { metaTransaction, verifyMetaDatabase } from "@/lib/whatsapp/meta/database";
import { asObject } from "@/lib/whatsapp/meta/events";
import { officialGraph } from "@/lib/whatsapp/meta/graph";
import { prepareMetaOutbound, sendOfficialMetaOutbound } from "@/lib/whatsapp/meta/outbox";
import { metaProfile } from "@/lib/whatsapp/meta/profile";
import { BodyError, equalSecret, readWebBytes } from "@/lib/whatsapp/meta/security";

export const runtime = "nodejs";
export const maxDuration = 30;

const headers = { "cache-control": "no-store" };
const validId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);

export async function POST(request: Request) {
  const profile = metaProfile();
  const operationId = process.env.META_M42_TEST_OPERATION_ID ?? "";
  const owner = process.env.META_M42_TEST_OWNER_ID;
  const secret = process.env.META_M42_OPERATOR_SECRET;
  if (profile?.kind !== "official-test" || !profile.binding || !validId(owner) ||
      !secret || !/^[\w-]{32,256}$/.test(secret) || !officialGraph(operationId)) {
    return new Response(null, { status: 404, headers });
  }
  if (request.headers.get("origin") !== `https://${process.env.META_M42_PROJECT_HOST}` ||
      !equalSecret(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return new Response(null, { status: 403, headers });
  }
  try {
    await metaTransaction(tx => verifyMetaDatabase(tx, profile));
  } catch {
    return new Response(null, { status: 503, headers });
  }
  try {
    const actor = await getApiFlowActor(request);
    if (actor.role !== "OWNER" || actor.userId !== owner || actor.tenantId !== profile.binding.tenantId) {
      return new Response(null, { status: 403, headers });
    }
  } catch {
    return new Response(null, { status: 403, headers });
  }
  let input: Record<string, unknown> | null;
  try {
    const bytes = await readWebBytes(request, 8192, 3000);
    input = asObject(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    return new Response(null, { status: error instanceof BodyError ? error.status : 400, headers });
  }
  try {
    if (input?.action === "dispatch") {
      const status = await sendOfficialMetaOutbound(operationId);
      return status ? Response.json({ operationId, status }, { headers }) : new Response(null, { status: 409, headers });
    }
    if (input?.action !== "prepare" || !validId(input.conversationId) || !validId(input.flowVersionId) ||
        !validId(input.messageNode) || (input.useApprovedTemplate !== undefined && typeof input.useApprovedTemplate !== "boolean")) {
      return new Response(null, { status: 400, headers });
    }
    const row = await prepareMetaOutbound({
      operationId, tenantId: profile.binding.tenantId, conversationId: input.conversationId, flowVersionId: input.flowVersionId,
      messageNode: input.messageNode, useApprovedTemplate: input.useApprovedTemplate,
    });
    return Response.json({ operationId, status: row.status }, { headers });
  } catch {
    // Do not invite automatic dispatch retries: the saved state is the authority.
    return new Response(null, { status: 409, headers });
  }
}
