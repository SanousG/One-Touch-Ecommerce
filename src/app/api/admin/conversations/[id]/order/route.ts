import { assertWhatsAppMutationOrigin } from "@/lib/whatsapp/http";
import { getApiInboxActor } from "@/lib/whatsapp/conversations";
import { assertOrderManager } from "@/lib/auth/permissions";
import { commerceErrorResponse } from "@/lib/commerce/http";
import { CommerceConflictError, CommerceNotFoundError, createOrder, listMetaOrderVariants } from "@/lib/commerce/service";
import type { CreateOrderInput } from "@/lib/commerce/types";
import { getPrisma } from "@/lib/db/prisma";
import { findOrderConversation, metaManualOrderBlock } from "@/lib/whatsapp/order-conversation";

type Context = { params: Promise<{ id: string }> };

async function orderContext(request: Request, params: Context["params"]) {
  const actor = await getApiInboxActor(request);
  assertOrderManager(actor.role);
  const { id } = await params;
  const conversation = await findOrderConversation(getPrisma(), actor.tenantId, id);
  if (!conversation) throw new CommerceNotFoundError("Conversación no encontrada");
  return { actor, conversation, id };
}

export async function GET(request: Request, { params }: Context) {
  try {
    const { actor, conversation } = await orderContext(request, params);
    if (conversation.connection.provider !== "META") throw new CommerceNotFoundError();
    const blocked = metaManualOrderBlock(conversation.connection, conversation.contact.phone);
    if (blocked) throw new CommerceConflictError(blocked);
    return Response.json({ variants: await listMetaOrderVariants(actor) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return commerceErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    const { actor, conversation, id } = await orderContext(request, params);
    const meta = conversation.connection.provider === "META";
    if (meta) assertWhatsAppMutationOrigin(request);
    const body = (await request.json().catch(() => null)) as CreateOrderInput | null;
    const key = request.headers.get("idempotency-key") ?? undefined;
    const order = await createOrder(actor, (body ?? {}) as CreateOrderInput, key, {
      conversationId: id,
      ...(meta ? { metaManual: true } : {}),
    });
    return Response.json({ order }, { status: 201 });
  } catch (error) {
    return commerceErrorResponse(error);
  }
}
