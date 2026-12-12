import "server-only";
import { Prisma } from "@prisma/client";
import { getPrisma } from "../db/prisma";

async function reopenPaymentRequest(
  tx: Prisma.TransactionClient,
  tenantId: string,
  conversationId: string | null,
) {
  if (!conversationId) return;
  const conversation = await tx.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: {
      context: true,
      connectionId: true,
      contact: { select: { phone: true, externalId: true } },
    },
  });
  if (!conversation) return;
  const context = conversation.context && typeof conversation.context === "object"
    ? conversation.context as Record<string, unknown>
    : {};
  const flow = context.flow && typeof context.flow === "object"
    ? context.flow as Record<string, unknown>
    : null;
  const pendingPayment = flow?.pendingPayment;
  if (flow && pendingPayment && typeof pendingPayment === "object") {
    await tx.conversation.update({
      where: { id: conversationId },
      data: {
        context: {
          ...context,
          flow: {
            ...flow,
            checkout: pendingPayment,
            status: "WAITING_PAYMENT",
          },
        } as Prisma.InputJsonValue,
      },
    });
  }
  return conversation;
}

async function enqueueExpirationNotice(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    conversationId: string | null;
    orderNumber: number;
  },
) {
  const conversation = await reopenPaymentRequest(tx, input.tenantId, input.conversationId);
  if (!conversation || !input.conversationId) return;
  const connection = await tx.whatsAppConnection.findFirst({
    where: { id: conversation.connectionId, tenantId: input.tenantId, status: "CONNECTED", provider: "WASENDER" },
    select: { id: true },
  });
  const to = conversation.contact.phone ?? conversation.contact.externalId;
  if (!connection || !to) return;
  const text = `La reserva provisional del pedido #${input.orderNumber} venció sin confirmación bancaria y el stock fue liberado. Envía un nuevo comprobante para intentarlo otra vez.`;
  const message = await tx.conversationMessage.create({
    data: {
      tenantId: input.tenantId,
      connectionId: connection.id,
      conversationId: input.conversationId,
      direction: "OUTBOUND",
      kind: "TEXT",
      authorName: "reservation-worker",
      content: text,
      status: "PENDING",
    },
  });
  await tx.outboundMessage.create({
    data: {
      tenantId: input.tenantId,
      connectionId: connection.id,
      conversationId: input.conversationId,
      conversationMessageId: message.id,
      to,
      text,
      status: "PENDING",
    },
  });
  await tx.conversation.update({
    where: { id: input.conversationId },
    data: { lastMessage: text.slice(0, 200), lastMessageAt: new Date() },
  });
  await tx.conversationEvent.create({
    data: {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      type: "MESSAGE_OUT",
      description: "Vencimiento de reserva notificado",
      actorId: "reservation-worker",
    },
  });
}

/** Expira reservas y encola la notificación sin importar servicios dependientes de Next.js. */
export async function expireProvisionalReservations(limit = 20): Promise<number> {
  const expired = await getPrisma().stockReservation.findMany({
    where: { status: "PROVISIONAL", expiresAt: { lte: new Date() } },
    select: { orderId: true },
    distinct: ["orderId"],
    take: Math.max(1, Math.min(100, limit)),
    orderBy: { expiresAt: "asc" },
  });
  let processed = 0;
  for (const row of expired) {
    const didExpire = await getPrisma().$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: row.orderId },
        select: { id: true, tenantId: true, orderNumber: true, conversationId: true, paymentStatus: true },
      });
      if (!order) return false;
      const reservations = await tx.stockReservation.findMany({
        where: {
          orderId: order.id,
          tenantId: order.tenantId,
          status: "PROVISIONAL",
          expiresAt: { lte: new Date() },
        },
      });
      if (!reservations.length) return false;
      for (const reservation of reservations) {
        await tx.productVariant.update({
          where: { id: reservation.variantId },
          data: { stockReserved: { decrement: reservation.quantity } },
        });
        await tx.stockReservation.update({
          where: { id: reservation.id },
          data: { status: "RELEASED", releasedAt: new Date(), expiresAt: null },
        });
      }
      if (order.paymentStatus === "VOUCHER_PREVALIDATED") {
        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: "ADVANCE_PENDING" },
        });
      }
      await tx.paymentVoucher.updateMany({
        where: {
          orderId: order.id,
          tenantId: order.tenantId,
          verified: false,
          rejectedAt: null,
          autoReviewPassed: true,
        },
        data: {
          rejectedAt: new Date(),
          rejectedById: "reservation-worker",
          rejectionReason: "La reserva provisional venció antes de la confirmación bancaria.",
        },
      });
      await tx.orderEvent.create({
        data: {
          tenantId: order.tenantId,
          orderId: order.id,
          type: "RESERVATION_EXPIRED",
          description: "La reserva provisional venció sin confirmación bancaria y el stock fue liberado.",
          createdById: "reservation-worker",
        },
      });
      await enqueueExpirationNotice(tx, order);
      return true;
    });
    if (didExpire) processed += 1;
  }
  return processed;
}
