import { getApiWhatsAppActor, providerCatalog } from "@/lib/whatsapp/service";
import { whatsappErrorResponse } from "@/lib/whatsapp/http";

export async function GET(request: Request) {
  try {
    const actor = await getApiWhatsAppActor(request);
    return Response.json({ providers: providerCatalog(actor) });
  } catch (error) {
    return whatsappErrorResponse(error);
  }
}
