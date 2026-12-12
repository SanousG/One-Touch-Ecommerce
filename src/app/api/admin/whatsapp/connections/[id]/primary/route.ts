import { assertWhatsAppMutationOrigin, whatsappErrorResponse } from "@/lib/whatsapp/http";
import { getApiWhatsAppActor, selectPrimaryConnection } from "@/lib/whatsapp/service";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertWhatsAppMutationOrigin(request);
    const actor = await getApiWhatsAppActor(request);
    const { id } = await params;
    return Response.json({ connection: await selectPrimaryConnection(actor, id) });
  } catch (error) {
    return whatsappErrorResponse(error);
  }
}
