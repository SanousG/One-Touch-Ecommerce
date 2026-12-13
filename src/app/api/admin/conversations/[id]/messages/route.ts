import { assertWhatsAppMutationOrigin, whatsappErrorResponse } from "@/lib/whatsapp/http";
import { assertInboxManager } from "@/lib/auth/permissions";
import { getApiInboxActor, InboxError, sendMessage } from "@/lib/whatsapp/conversations";
import { sendManagedMetaOutbound, simulateMetaOutbound } from "@/lib/whatsapp/meta/outbox";
import { operationIdPattern } from "@/lib/whatsapp/meta/profile";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await getApiInboxActor(request);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const text = typeof body?.text === "string" ? body.text : "";
    if (body?.mode === "meta-simulation" || body?.mode === "meta-send") {
      assertWhatsAppMutationOrigin(request);
      assertInboxManager(actor.role);
      const { operationId, flowVersionId, messageNode } = body;
      if (typeof operationId !== "string" || !operationIdPattern.test(operationId)) {
        throw new InboxError("Identificador de operación Meta no válido");
      }
      const scope = { operationId, conversationId: id, tenantId: actor.tenantId };
      const selection = typeof flowVersionId === "string" && /^[\w-]{1,128}$/.test(flowVersionId) &&
        typeof messageNode === "string" && /^[\w-]{1,128}$/.test(messageNode)
        ? { flowVersionId, messageNode } : null;
      if (!selection && (!text.trim() || text.length > 8192 || flowVersionId !== undefined || messageNode !== undefined)) {
        throw new InboxError("Seleccione un bloque Meta o escriba un mensaje");
      }
      try {
        const input = selection ? { ...scope, ...selection } : { ...scope, text: text.trim() };
        const result = body.mode === "meta-send" ? await sendManagedMetaOutbound(actor, input) : await simulateMetaOutbound(input);
        return Response.json(result, { status: 201 });
      } catch {
        throw new InboxError("La operación Meta no pudo completarse. Revise la conexión, el borrador y los envíos pendientes.", 409);
      }
    }
    return Response.json({ message: await sendMessage(actor, id, text) }, { status: 201 });
  } catch (error) {
    return whatsappErrorResponse(error);
  }
}
