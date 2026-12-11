import { commerceErrorResponse } from "@/lib/commerce/http";
import { getApiCommerceActor, recordPayment, rejectVoucher, transitionOrder, verifyAdvance } from "@/lib/commerce/service";
import { sendMessage } from "@/lib/whatsapp/conversations";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await getApiCommerceActor(request);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = String(body?.action ?? "");

    if (action === "VERIFY_ADVANCE") {
      return Response.json({ order: await verifyAdvance(actor, id, body ?? {}) });
    }
    if (action === "REJECT_VOUCHER") {
      const result = await rejectVoucher(actor, id, body ?? {});
      if (result.conversationId) {
        try {
          await sendMessage(
            actor,
            result.conversationId,
            `El comprobante del pedido #${result.order.orderNumber} no pudo confirmarse: ${String(body?.reason ?? "requiere corrección")}. La reserva provisional fue liberada. Envía un nuevo comprobante para continuar.`,
          );
        } catch (error) {
          console.error("[orders] no se pudo notificar rechazo:", error instanceof Error ? error.message.slice(0, 160) : "error");
        }
      }
      return Response.json({ order: result.order });
    }
    if (action === "RECORD_PAYMENT") {
      return Response.json({ order: await recordPayment(actor, id, body ?? {}) });
    }
    const transitions = ["START_PREPARATION", "SHIP", "DELIVER", "CANCEL"];
    if (transitions.includes(action)) {
      return Response.json({ order: await transitionOrder(actor, id, action as "START_PREPARATION" | "SHIP" | "DELIVER" | "CANCEL") });
    }
    return Response.json({ error: "Acción no válida" }, { status: 400 });
  } catch (error) {
    return commerceErrorResponse(error);
  }
}
