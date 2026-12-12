import "server-only";
import type { Prisma, WhatsAppConnection } from "@prisma/client";
import { activeMeta, e164Digits } from "./meta/profile";

export async function findOrderConversation(db: Prisma.TransactionClient, tenantId: string, id: string) {
  const row = await db.conversation.findFirst({
    where: { id, tenantId, connection: { tenantId }, contact: { tenantId } },
    include: { contact: true, connection: true },
  });
  return row && row.contact.connectionId === row.connectionId ? row : null;
}

export function metaManualOrderBlock(connection: WhatsAppConnection, phone: string | null) {
  // An order does not need ingress, Graph, or permission to send messages.
  if (!activeMeta(connection, { kind: "managed", synthetic: false })) {
    return "El pedido manual requiere una conexión Meta oficial verificada y activa.";
  }
  if (!phone || !e164Digits.test(phone)) {
    return "Este contacto de Meta no tiene un teléfono válido para registrar el pedido.";
  }
  return null;
}
