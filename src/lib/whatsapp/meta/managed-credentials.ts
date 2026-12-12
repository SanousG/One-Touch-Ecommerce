import "server-only";
import type { WhatsAppConnection } from "@prisma/client";
import { decryptSecret, encryptSecret } from "../crypto";
import { asObject } from "./events";
import { managedTokenPattern } from "./managed-graph";

type RequestBinding = {
  tenantId: string;
  userId: string;
  wabaId: string;
  phoneNumberId: string;
};

export function sealMetaRequest(request: RequestBinding) {
  return encryptSecret(JSON.stringify(request));
}

export function readMetaRequest(connection: WhatsAppConnection): RequestBinding | null {
  const request = asObject(JSON.parse(decryptSecret(connection.credentials)));
  if (request?.tenantId !== connection.tenantId || typeof request.userId !== "string" ||
      typeof request.wabaId !== "string" || typeof request.phoneNumberId !== "string") return null;
  return { tenantId: connection.tenantId, userId: request.userId, wabaId: request.wabaId, phoneNumberId: request.phoneNumberId };
}

export function sealManagedCredential(
  connection: Pick<WhatsAppConnection, "id" | "tenantId">,
  ref: string, token: string,
) {
  return encryptSecret(JSON.stringify({ connectionId: connection.id, tenantId: connection.tenantId, ref, token }));
}

export function managedCredential(connection: WhatsAppConnection) {
  if (!connection.metaManaged || !connection.metaCredentialRef) return null;
  const payload = asObject(JSON.parse(decryptSecret(connection.credentials)));
  if (payload?.connectionId !== connection.id || payload?.tenantId !== connection.tenantId ||
      payload?.ref !== connection.metaCredentialRef || typeof payload.token !== "string" ||
      !managedTokenPattern.test(payload.token) || payload.token.startsWith("synthetic-")) return null;
  return { token: payload.token, ref: connection.metaCredentialRef };
}
