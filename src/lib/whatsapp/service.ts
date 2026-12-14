import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Prisma, type WhatsAppConnection, type WhatsAppConnectionStatus } from "@prisma/client";
import { assertConnectionAdmin } from "../auth/permissions";
import { getPrisma } from "../db/prisma";
import { getApiCatalogContext, requireCatalogContext } from "../catalog/service";
import type { CatalogActor } from "../catalog/service";
import { decryptSecret, encryptSecret } from "./crypto";
import { metaTransaction, verifyMetaDatabase } from "./meta/database";
import { managedOnboardingEnabled, metaIdPattern, metaProfile, metaRegistrationProfile, syntheticMetaIds } from "./meta/profile";
import { managedCredential, readMetaRequest, sealManagedCredential, sealMetaRequest } from "./meta/managed-credentials";
import { managedGraphSettings, MetaVerificationError, verifyManagedMetaAsset } from "./meta/managed-graph";
import { cancelPendingManagedSends } from "./meta/outbox";
import { toQrImage } from "./qr-image";
import { getProvider, listProviders, metaProviderLabel, requireProvider } from "./registry";
import { updateWasenderSessionWebhook } from "./providers/wasender/sessions";
import type { ConnectionCredentials } from "./types";

export class WhatsAppError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = "WhatsAppError";
  }
}

export type ConnectionDTO = {
  id: string;
  provider: string;
  providerLabel: string;
  name: string;
  expectedPhone: string | null;
  verifiedPhone: string | null;
  externalSessionId: string | null;
  status: WhatsAppConnectionStatus;
  providerStatus: string | null;
  isPrimary: boolean;
  webhookUrl: string | null;
  webhookId: string;
  lastCheckedAt: string | null;
  lastError: string | null;
  available: boolean;
  metaWabaId: string | null;
  metaPhoneNumberId: string | null;
  metaSynthetic: boolean;
  metaManaged: boolean;
  metaAssignment: number | null;
};

function webhookUrlFor(webhookId: string): string | null {
  const base = (process.env.WHATSAPP_WEBHOOK_BASE_URL || "").replace(/\/+$/, "");
  return base ? `${base}/api/webhooks/whatsapp/wasender/${webhookId}` : null;
}

function toDTO(row: WhatsAppConnection): ConnectionDTO {
  const provider = getProvider(row.provider);
  const isMeta = row.provider === "META";
  const expired = Boolean(row.metaManaged && row.status === "CONNECTED" && row.metaCredentialExpiresAt &&
    row.metaCredentialExpiresAt.getTime() <= Date.now());
  const base = (process.env.WHATSAPP_WEBHOOK_BASE_URL || "").replace(/\/+$/, "");
  return {
    id: row.id,
    provider: row.provider,
    providerLabel: isMeta ? metaProviderLabel : provider?.label ?? row.provider,
    name: row.name,
    expectedPhone: row.expectedPhone,
    verifiedPhone: row.verifiedPhone,
    externalSessionId: row.externalSessionId,
    status: expired ? "ERROR" : row.status,
    providerStatus: row.providerStatus,
    isPrimary: row.isPrimary,
    webhookUrl: isMeta ? (base ? `${base}/api/webhooks/meta/whatsapp` : null) : webhookUrlFor(row.webhookId),
    webhookId: row.webhookId,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    lastError: expired ? "La autorización Meta venció. Solicite su renovación." : row.lastError,
    available: isMeta ? !!metaProfile() : provider?.available ?? false,
    metaWabaId: row.metaWabaId,
    metaPhoneNumberId: row.metaPhoneNumberId,
    metaSynthetic: row.metaSynthetic,
    metaManaged: row.metaManaged,
    metaAssignment: row.metaAssignment,
  };
}

export async function requireWhatsAppActor(): Promise<CatalogActor> {
  return requireCatalogContext();
}

export async function getApiWhatsAppActor(request: Request): Promise<CatalogActor> {
  return getApiCatalogContext(request);
}

export function providerCatalog(actor: CatalogActor) {
  return listProviders(actor.tenantId);
}

function metaRegistration(actor: CatalogActor, input: Record<string, unknown>) {
  if (input.provider !== "META" || process.env.META_REGISTRATION_ENABLED !== "true") {
    throw new WhatsAppError("Registro Meta no habilitado", 409);
  }
  const profile = metaRegistrationProfile(actor.tenantId);
  if (!profile) throw new WhatsAppError("Asignación Meta no autorizada", 403);

  const wabaId = clean(input.wabaId, "WABA ID", 32, true);
  const phoneNumberId = clean(input.phoneNumberId, "Phone Number ID", 32, true);
  if (!metaIdPattern.test(wabaId) || !metaIdPattern.test(phoneNumberId)) {
    throw new WhatsAppError("WABA ID y Phone Number ID deben contener solo dígitos");
  }
  if (profile.synthetic && !syntheticMetaIds(wabaId, phoneNumberId)) {
    throw new WhatsAppError("Use IDs sintéticos: WABA 900… y Phone Number ID 920…");
  }
  const binding = profile.binding;
  if (binding && (binding.wabaId !== wabaId || binding.phoneNumberId !== phoneNumberId)) {
    throw new WhatsAppError("Asignación Meta no autorizada", 403);
  }
  return { id: binding?.connectionId, wabaId, phoneNumberId, synthetic: profile.synthetic };
}

export async function createMetaConnection(actor: CatalogActor, input: Record<string, unknown>): Promise<ConnectionDTO> {
  assertConnectionAdmin(actor.role);
  if (input.mode === "managed" || managedOnboardingEnabled()) {
    if (!managedOnboardingEnabled() || input.provider !== "META") {
      throw new WhatsAppError("Alta Meta administrada no habilitada", 409);
    }
    const name = clean(input.name, "Nombre de conexión", 80, true);
    const wabaId = clean(input.wabaId, "WABA ID", 32, true);
    const phoneNumberId = clean(input.phoneNumberId, "Phone Number ID", 32, true);
    if (![wabaId, phoneNumberId].every(id => metaIdPattern.test(id))) {
      throw new WhatsAppError("WABA ID y Phone Number ID deben contener solo dígitos");
    }
    try {
      return toDTO(await getPrisma().whatsAppConnection.create({
        data: {
          tenantId: actor.tenantId, provider: "META", name, metaManaged: true,
          webhookId: randomBytes(24).toString("hex"), status: "PENDING",
          // A request does not own the number. The unique ID is reserved only after verification.
          credentials: sealMetaRequest({ tenantId: actor.tenantId, userId: actor.userId, wabaId, phoneNumberId }),
        },
      }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new WhatsAppError("Ya existe una conexión con ese nombre", 409);
      }
      throw new WhatsAppError("No se pudo guardar la solicitud Meta", 503);
    }
  }
  const { id, wabaId, phoneNumberId, synthetic } = metaRegistration(actor, input);
  const name = clean(input.name, "Nombre de conexión", 80, true);
  const webhookId = randomBytes(24).toString("hex");
  try {
    return toDTO(await getPrisma().whatsAppConnection.create({
      data: {
        ...(id ? { id } : {}), tenantId: actor.tenantId, provider: "META", name, webhookId,
        credentials: encryptSecret("{}"), status: "PENDING",
        isPrimary: false, metaWabaId: wabaId, metaPhoneNumberId: phoneNumberId,
        metaAssignment: 1, metaCredentialRef: synthetic ? "synthetic" : null, metaSynthetic: synthetic,
      },
    }));
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new WhatsAppError("Ya existe una conexión con ese nombre o con esos identificadores Meta", 409);
    }
    throw new WhatsAppError("No se pudo registrar la conexión Meta", 503);
  }
}

/** Administrative approval: the browser request supplies neither the token nor authority over the asset. */
export async function approveManagedMeta(
  input: Record<string, unknown>,
  settings: NonNullable<ReturnType<typeof managedGraphSettings>>,
  verify = verifyManagedMetaAsset,
) {
  const tenantId = clean(input.tenantId, "Tenant", 128, true);
  const id = clean(input.connectionId, "Conexión", 128, true);
  const wabaId = clean(input.wabaId, "WABA ID", 32, true);
  const phoneNumberId = clean(input.phoneNumberId, "Phone Number ID", 32, true);
  const token = typeof input.token === "string" ? input.token : "";
  if (input.assignment !== null && (!Number.isSafeInteger(input.assignment) || Number(input.assignment) < 1)) {
    throw new WhatsAppError("Versión de asignación inválida");
  }
  const prisma = getPrisma();
  const row = await prisma.whatsAppConnection.findFirst({ where: { id, tenantId, provider: "META", metaManaged: true } });
  if (!row) throw new WhatsAppError("Solicitud Meta no encontrada", 404);
  if ((row.status !== "PENDING" && row.status !== "CONNECTED") || row.metaAssignment !== input.assignment) {
    throw new WhatsAppError("La solicitud o versión de conexión cambió", 409);
  }
  const pending = row.status === "PENDING" ? readMetaRequest(row) : null;
  if (wabaId !== (pending?.wabaId ?? row.metaWabaId) || phoneNumberId !== (pending?.phoneNumberId ?? row.metaPhoneNumberId) ||
      (row.status === "PENDING" && !pending)) {
    throw new WhatsAppError("El activo no coincide con la solicitud autorizada", 403);
  }
  let verified;
  try {
    verified = await verify({ wabaId, phoneNumberId, token, tenantId: row.tenantId }, settings);
  } catch (error) {
    throw new WhatsAppError(error instanceof MetaVerificationError ? error.message : "No se pudo verificar el activo Meta", 409);
  }
  const ref = randomUUID();
  try {
    return await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`meta-waba:${wabaId}`}, 0))`;
      const other = await tx.whatsAppConnection.findFirst({
        where: { provider: "META", metaWabaId: wabaId, tenantId: { not: tenantId } },
        select: { id: true },
      });
      if (other) throw new WhatsAppError("El activo Meta ya está asignado", 409);
      if (pending) {
        const [owner] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "tenant_memberships" WHERE "tenantId" = ${tenantId}
            AND "userId" = ${pending.userId} AND role = 'OWNER' FOR SHARE
        `;
        if (!owner) throw new WhatsAppError("La solicitud ya no pertenece a un propietario autorizado", 403);
      }
      const same = row.status === "CONNECTED" && managedCredential(row)?.token === token &&
        row.verifiedPhone === verified.number && row.metaCredentialExpiresAt?.getTime() === verified.expiresAt?.getTime();
      const updated = await tx.whatsAppConnection.updateMany({
        where: { id, tenantId, metaManaged: true, status: row.status, metaAssignment: row.metaAssignment, credentials: row.credentials },
        data: same ? { lastCheckedAt: new Date() } : {
          metaWabaId: wabaId, metaPhoneNumberId: phoneNumberId, status: "CONNECTED", providerStatus: "VERIFIED",
          verifiedPhone: verified.number, credentials: sealManagedCredential(row, ref, token),
          metaAssignment: (row.metaAssignment ?? 0) + 1, metaCredentialRef: ref,
          metaCredentialExpiresAt: verified.expiresAt, lastError: null, lastCheckedAt: new Date(),
        },
      });
      if (!updated.count) throw new WhatsAppError("La solicitud o versión de conexión cambió", 409);
      if (!same) await cancelPendingManagedSends(tx, row);
      return { id, status: "CONNECTED", assignment: (row.metaAssignment ?? 0) + Number(!same), verifiedPhone: verified.number };
    });
  } catch (error) {
    if (error instanceof WhatsAppError) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new WhatsAppError("El activo Meta ya está asignado", 409);
    }
    throw new WhatsAppError("No se pudo guardar la verificación Meta", 503);
  }
}

export async function listConnections(actor: CatalogActor): Promise<ConnectionDTO[]> {
  const rows = await getPrisma().whatsAppConnection.findMany({
    where: { tenantId: actor.tenantId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "desc" }],
  });
  return rows.map(toDTO);
}

function normalizePhone(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new WhatsAppError("Número no válido");
  return value.replace(/[\s().-]/g, "") || null;
}

function clean(value: unknown, field: string, max = 120, required = false): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (required && !text) throw new WhatsAppError(`${field} es obligatorio`);
  if (text.length > max) throw new WhatsAppError(`${field} excede ${max} caracteres`);
  return text;
}

async function credentialsFromInput(actor: CatalogActor, input: Record<string, unknown>, existing?: { credentials: string }) {
  const providerKind = String(input.provider ?? "WASENDER");
  const provider = requireProvider(providerKind);
  if (!provider.available) throw new WhatsAppError("Proveedor no disponible");

  const current: ConnectionCredentials | null = existing
    ? JSON.parse(decryptSecret(existing.credentials)) as ConnectionCredentials
    : null;

  const apiKey = input.apiKey === undefined || input.apiKey === ""
    ? current?.apiKey ?? ""
    : clean(input.apiKey, "Session API Key", 400, true);
  const webhookSecret = input.webhookSecret === undefined || input.webhookSecret === ""
    ? current?.webhookSecret ?? ""
    : clean(input.webhookSecret, "Webhook Secret", 400, true);
  if (!apiKey) throw new WhatsAppError("La Session API Key es obligatoria");
  if (!webhookSecret) throw new WhatsAppError("El Webhook Secret es obligatorio");

  const sessionId = input.sessionId === undefined || input.sessionId === ""
    ? current?.sessionId
    : clean(input.sessionId, "Identificador de sesión", 120);

  return { provider, credentials: { apiKey, webhookSecret, sessionId } as ConnectionCredentials };
}

async function assertExternalSessionFree(actor: CatalogActor, sessionId: string | undefined, excludeId?: string) {
  if (!sessionId) return;
  const existing = await getPrisma().whatsAppConnection.findUnique({
    where: { externalSessionId: sessionId },
    select: { id: true, tenantId: true },
  });
  if (existing && existing.id !== excludeId && existing.tenantId !== actor.tenantId) {
    throw new WhatsAppError("Esa sesión externa ya está asociada a otro negocio", 409);
  }
}



/**
 * Crea una sesión en WasenderAPI desde la app, guarda las credenciales devueltas
 * cifradas y devuelve el QR para que el usuario lo escanee. No pide secretos al usuario.
 */
export async function createConnectionFromQr(actor: CatalogActor, input: Record<string, unknown>): Promise<{ connection: ConnectionDTO; qrCode: string | null }> {
  assertConnectionAdmin(actor.role);
  const provider = requireProvider("WASENDER");
  if (!provider.createSession) throw new WhatsAppError("Este proveedor no permite crear sesiones", 400);

  // Un negocio solo puede asociar una cuenta de WhatsApp. Se verifica ANTES de
  // crear la sesión remota para no dejar sesiones huérfanas en WasenderAPI.
  const existingCount = await getPrisma().whatsAppConnection.count({ where: { tenantId: actor.tenantId, provider: "WASENDER" } });
  if (existingCount > 0) {
    throw new WhatsAppError("Este negocio ya tiene una cuenta de WhatsApp vinculada. Elimínela antes de conectar otra.", 409);
  }

  const name = clean(input.name, "Nombre de conexión", 80, true);
  const expectedPhone = normalizePhone(input.expectedPhone);
  if (!expectedPhone) throw new WhatsAppError("El número de WhatsApp es obligatorio para crear la sesión");

  const webhookId = randomBytes(24).toString("hex");
  const webhookUrl = webhookUrlFor(webhookId);
  if (!webhookUrl) throw new WhatsAppError("WHATSAPP_WEBHOOK_BASE_URL no está configurada; no se puede registrar el webhook", 400);

  const created = await provider.createSession({ name, phoneNumber: expectedPhone, webhookUrl });
  await assertExternalSessionFree(actor, created.externalId);

  try {
    const row = await getPrisma().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "tenants" WHERE id = ${actor.tenantId} FOR UPDATE`;
      const count = await tx.whatsAppConnection.count({ where: { tenantId: actor.tenantId, provider: "WASENDER" } });
      if (count > 0) {
        throw new WhatsAppError("Este negocio ya tiene una cuenta de WhatsApp vinculada. Elimínela antes de conectar otra.", 409);
      }
      const otherConnections = await tx.whatsAppConnection.count({ where: { tenantId: actor.tenantId } });
      return tx.whatsAppConnection.create({
        data: {
          tenantId: actor.tenantId,
          provider: provider.kind,
          name,
          expectedPhone,
          externalSessionId: created.externalId,
          credentials: encryptSecret(JSON.stringify(created.credentials)),
          webhookSecretHash: createHash("sha256").update(created.credentials.webhookSecret).digest("hex"),
          webhookId,
          status: created.qrCode ? "NEEDS_LINKING" : "PENDING",
          providerStatus: created.providerStatus,
          isPrimary: otherConnections === 0 && input.isPrimary !== false,
          lastCheckedAt: new Date(),
        },
      });
    });
    return { connection: toDTO(row), qrCode: await toQrImage(created.qrCode) };
  } catch (error) {
    if (error instanceof WhatsAppError) throw error;
    const message = error instanceof Error ? error.message.slice(0, 300) : "Error al guardar";
    throw new WhatsAppError(`La sesión se creó en WasenderAPI pero no se pudo guardar localmente: ${message}`, 502);
  }
}

/** Consulta el estado de vinculación; al conectarse guarda el número real y marca CONNECTED. */
export async function refreshQrConnection(actor: CatalogActor, id: string): Promise<{ connection: ConnectionDTO; qrCode: string | null }> {
  assertConnectionAdmin(actor.role);
  const row = await findOwnedConnection(actor, id, true);
  const provider = requireProvider(row.provider);
  if (!provider.getQrSession) throw new WhatsAppError("Este proveedor no permite consultar el estado por QR", 400);
  const credentials = JSON.parse(decryptSecret(row.credentials)) as ConnectionCredentials;
  const externalId = row.externalSessionId || credentials.sessionId;
  if (!externalId) throw new WhatsAppError("La conexión no tiene un identificador de sesión externo", 400);

  let state;
  try {
    state = await provider.getQrSession(externalId);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "Error al consultar";
    await getPrisma().whatsAppConnection.update({
      where: { id },
      data: { lastCheckedAt: new Date(), lastError: message },
    });
    throw new WhatsAppError(`No se pudo consultar el estado: ${message}`, 502);
  }

  // Se prioriza el número devuelto por la SESIÓN: /api/user reporta el número de la
  // cuenta Wasender (puede ser distinto del WhatsApp vinculado) y daría un falso 409.
  let verifiedPhone = state.phone ?? row.verifiedPhone;
  if (state.status === "CONNECTED" && !verifiedPhone) {
    try {
      const detailed = await provider.verifyCredentials(credentials);
      verifiedPhone = detailed.phone ?? row.expectedPhone;
    } catch {
      // Si falla el detalle, se conserva el número esperado.
    }
  }
  if (verifiedPhone && row.expectedPhone && normalized(verifiedPhone) !== normalized(row.expectedPhone)) {
    throw new WhatsAppError("El número verificado no coincide con el número esperado", 409);
  }

  const updated = await getPrisma().whatsAppConnection.update({
    where: { id },
    data: {
      status: state.status,
      providerStatus: state.providerStatus,
      expectedPhone: row.expectedPhone ?? verifiedPhone,
      verifiedPhone: state.status === "CONNECTED" ? verifiedPhone : row.verifiedPhone,
      lastCheckedAt: new Date(),
      lastError: null,
    },
  });
  return { connection: toDTO(updated), qrCode: await toQrImage(state.qrCode) };
}

/** Genera un QR nuevo para una conexión pendiente de vinculación (el anterior venció). */
export async function regenerateQrConnection(actor: CatalogActor, id: string): Promise<{ connection: ConnectionDTO; qrCode: string | null; alreadyConnected: boolean }> {
  assertConnectionAdmin(actor.role);
  const row = await findOwnedConnection(actor, id, true);
  const provider = requireProvider(row.provider);
  if (!provider.regenerateQr) throw new WhatsAppError("Este proveedor no permite generar un QR nuevo", 400);
  const credentials = JSON.parse(decryptSecret(row.credentials)) as ConnectionCredentials;
  const externalId = row.externalSessionId || credentials.sessionId;
  if (!externalId) throw new WhatsAppError("La conexión no tiene un identificador de sesión externo", 400);

  let rawQr: string;
  try {
    rawQr = await provider.regenerateQr(externalId);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "Error al generar el QR";
    // Si ya está vinculada en el proveedor, el estado local está desactualizado: se sincroniza.
    if ((error as { status?: number }).status === 409 && provider.getQrSession) {
      try {
        const state = await provider.getQrSession(externalId);
        const phone = state.phone ?? row.verifiedPhone ?? row.expectedPhone;
        if (phone && row.expectedPhone && normalized(phone) !== normalized(row.expectedPhone)) {
          throw new WhatsAppError("El número verificado no coincide con el número esperado", 409);
        }
        const updated = await getPrisma().whatsAppConnection.update({
          where: { id },
          data: {
            status: "CONNECTED",
            providerStatus: state.providerStatus,
            verifiedPhone: phone,
            expectedPhone: row.expectedPhone ?? phone,
            lastCheckedAt: new Date(),
            lastError: null,
          },
        });
        return { connection: toDTO(updated), qrCode: null, alreadyConnected: true };
      } catch (syncError) {
        if (syncError instanceof WhatsAppError) throw syncError;
      }
    }
    await getPrisma().whatsAppConnection.update({
      where: { id },
      data: { lastCheckedAt: new Date(), lastError: message },
    });
    throw new WhatsAppError(`No se pudo generar un QR nuevo: ${message}`, 502);
  }

  const updated = await getPrisma().whatsAppConnection.update({
    where: { id },
    data: { status: "NEEDS_LINKING", lastCheckedAt: new Date(), lastError: null },
  });
  return { connection: toDTO(updated), qrCode: (await toQrImage(rawQr)) ?? rawQr, alreadyConnected: false };
}

async function findOwnedConnection(actor: CatalogActor, id: string, wasenderOnly = false) {
  const row = await getPrisma().whatsAppConnection.findFirst({
    where: { id, tenantId: actor.tenantId, ...(wasenderOnly ? { provider: "WASENDER" } : {}) },
  });
  if (!row) throw new WhatsAppError("Conexión no encontrada", 404);
  return row;
}

export async function updateConnection(actor: CatalogActor, id: string, input: Record<string, unknown>): Promise<ConnectionDTO> {
  assertConnectionAdmin(actor.role);
  const existing = await findOwnedConnection(actor, id);
  if (existing.provider === "META") {
    const name = clean(input.name, "Nombre de conexión", 80, true);
    return toDTO(await getPrisma().whatsAppConnection.update({
      where: { id, tenantId: actor.tenantId, provider: "META" }, data: { name },
    }));
  }
  const { provider, credentials } = await credentialsFromInput(actor, input, existing);
  const sessionId = credentials.sessionId;
  await assertExternalSessionFree(actor, sessionId, id);

  const row = await getPrisma().whatsAppConnection.update({
    where: { id },
    data: {
      provider: provider.kind,
      name: input.name === undefined ? existing.name : clean(input.name, "Nombre de conexión", 80, true),
      expectedPhone: input.expectedPhone === undefined ? existing.expectedPhone : normalizePhone(input.expectedPhone),
      externalSessionId: sessionId || null,
      credentials: encryptSecret(JSON.stringify(credentials)),
      webhookSecretHash: createHash("sha256").update(credentials.webhookSecret).digest("hex"),
      status: "PENDING",
    },
  });
  return toDTO(row);
}

/** Guarda y verifica realmente contra el proveedor. Nunca marca conectada solo por guardar. */
export async function verifyConnection(actor: CatalogActor, id: string): Promise<ConnectionDTO> {
  assertConnectionAdmin(actor.role);
  const row = await findOwnedConnection(actor, id);
  if (row.provider === "META") {
    if (row.metaManaged) {
      if (!managedOnboardingEnabled() || row.status !== "DISCONNECTED") {
        throw new WhatsAppError("La conexión requiere una autorización verificada de Meta", 409);
      }
      const previous = row.metaAssignment ? null : readMetaRequest(row);
      const wabaId = row.metaWabaId ?? previous?.wabaId;
      const phoneNumberId = row.metaPhoneNumberId ?? previous?.phoneNumberId;
      if (!wabaId || !phoneNumberId) throw new WhatsAppError("La solicitud no tiene un activo asignado", 409);
      return toDTO(await getPrisma().whatsAppConnection.update({
        where: { id, tenantId: actor.tenantId, status: "DISCONNECTED", metaAssignment: row.metaAssignment, credentials: row.credentials },
        data: {
          status: "PENDING", credentials: sealMetaRequest({ tenantId: actor.tenantId, userId: actor.userId, wabaId, phoneNumberId }),
          ...(row.metaAssignment ? { metaAssignment: { increment: 1 } } : {}),
        },
      }));
    }
    const profile = metaProfile();
    if (!profile || profile.synthetic !== row.metaSynthetic || !row.metaAssignment) {
      throw new WhatsAppError("Conexión Meta no habilitada", 409);
    }
    const binding = profile.binding;
    if (profile.kind === "local"
      ? !syntheticMetaIds(row.metaWabaId ?? "", row.metaPhoneNumberId ?? "")
      : !binding || binding.tenantId !== actor.tenantId || binding.connectionId !== id ||
        binding.wabaId !== row.metaWabaId || binding.phoneNumberId !== row.metaPhoneNumberId) {
      throw new WhatsAppError("Asignación Meta no autorizada", 403);
    }
    // A configured assignment is not evidence that Meta verified the official number.
    if (!profile.synthetic && !row.verifiedPhone) {
      throw new WhatsAppError("El número oficial sigue pendiente de verificación", 409);
    }
    const credentialRef = profile.synthetic ? "synthetic" : process.env.META_M42_CREDENTIAL_REF;
    if (!credentialRef || !/^[\w-]{1,80}$/.test(credentialRef)) {
      throw new WhatsAppError("Asignación Meta no autorizada", 403);
    }
    return toDTO(await metaTransaction(async tx => {
      await verifyMetaDatabase(tx, profile);
      return tx.whatsAppConnection.update({
        where: { id, tenantId: actor.tenantId, metaAssignment: row.metaAssignment },
        data: {
          status: "CONNECTED", providerStatus: profile.synthetic ? "SYNTHETIC" : "CONFIGURED",
          metaCredentialRef: credentialRef, metaAssignment: { increment: 1 },
          lastCheckedAt: new Date(), lastError: null,
        },
      });
    }));
  }
  const provider = requireProvider(row.provider);
  const credentials = JSON.parse(decryptSecret(row.credentials)) as ConnectionCredentials;
  const externalId = row.externalSessionId ?? credentials.sessionId;

  try {
    const currentWebhookUrl = webhookUrlFor(row.webhookId);
    if (row.provider === "WASENDER" && externalId && currentWebhookUrl) {
      await updateWasenderSessionWebhook(externalId, currentWebhookUrl);
    }
    // El número de la sesión es la fuente correcta; /api/user da el de la cuenta Wasender.
    let sessionPhone: string | null = null;
    if (provider.getQrSession && externalId) {
      try {
        sessionPhone = (await provider.getQrSession(externalId)).phone;
      } catch {
        // Se cae al número de /api/user si el endpoint de sesión no responde.
      }
    }
    const state = await provider.verifyCredentials(credentials);
    const verifiedPhone = sessionPhone ?? state.phone ?? row.expectedPhone;
    if (verifiedPhone && row.expectedPhone && normalized(verifiedPhone) !== normalized(row.expectedPhone)) {
      throw new WhatsAppError("El número verificado no coincide con el número esperado", 409);
    }
    const updated = await getPrisma().whatsAppConnection.update({
      where: { id },
      data: {
        status: state.status,
        providerStatus: state.providerStatus,
        expectedPhone: row.expectedPhone ?? verifiedPhone,
        verifiedPhone: state.status === "CONNECTED" ? verifiedPhone : row.verifiedPhone,
        externalSessionId: row.externalSessionId ?? credentials.sessionId ?? null,
        lastCheckedAt: new Date(),
        lastError: null,
      },
    });
    return { ...toDTO(updated), verifiedPhone: state.status === "CONNECTED" ? verifiedPhone : row.verifiedPhone };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "Error al verificar";
    await getPrisma().whatsAppConnection.update({
      where: { id },
      data: {
        status: error instanceof WhatsAppError ? row.status : "ERROR",
        providerStatus: null,
        lastCheckedAt: new Date(),
        lastError: message,
      },
    });
    if (error instanceof WhatsAppError) throw error;
    throw new WhatsAppError(`No se pudo verificar: ${message}`, 502);
  }
}

function normalized(value: string): string {
  return value.replace(/[^0-9]/g, "");
}

export async function disconnectConnection(actor: CatalogActor, id: string): Promise<ConnectionDTO> {
  assertConnectionAdmin(actor.role);
  return getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "whatsapp_connections" WHERE id = ${id} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
    const existing = await tx.whatsAppConnection.findFirst({ where: { id, tenantId: actor.tenantId } });
    if (!existing) throw new WhatsAppError("Conexión no encontrada", 404);
    if (existing.metaManaged && existing.status === "DISCONNECTED") return toDTO(existing);
    if (existing.metaManaged) await cancelPendingManagedSends(tx, existing);
    return toDTO(await tx.whatsAppConnection.update({
      where: { id, tenantId: actor.tenantId },
      data: {
        status: "DISCONNECTED", providerStatus: null, lastCheckedAt: new Date(),
        ...(existing.metaAssignment ? { metaAssignment: { increment: 1 } } : {}),
        ...(existing.metaManaged && existing.metaAssignment ? {
          credentials: encryptSecret("{}"), metaCredentialRef: null, metaCredentialExpiresAt: null,
          verifiedPhone: null, isPrimary: false,
        } : {}),
      },
    }));
  });
}

export async function selectPrimaryConnection(actor: CatalogActor, id: string): Promise<ConnectionDTO> {
  assertConnectionAdmin(actor.role);
  return getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "tenants" WHERE id = ${actor.tenantId} FOR UPDATE`;
    const row = await tx.whatsAppConnection.findFirst({ where: { id, tenantId: actor.tenantId } });
    if (!row) throw new WhatsAppError("Conexión no encontrada", 404);
    if (row.status !== "CONNECTED" || (row.provider === "META" &&
        (!row.metaManaged || !row.verifiedPhone || !row.metaCredentialRef ||
         (row.metaCredentialExpiresAt && row.metaCredentialExpiresAt.getTime() <= Date.now())))) {
      throw new WhatsAppError("Solo una conexión activa y verificada puede ser principal", 409);
    }
    await tx.whatsAppConnection.updateMany({
      where: { tenantId: actor.tenantId, isPrimary: true, id: { not: id } }, data: { isPrimary: false },
    });
    return toDTO(await tx.whatsAppConnection.update({
      where: { id, tenantId: actor.tenantId, status: row.status, metaAssignment: row.metaAssignment },
      data: { isPrimary: true },
    }));
  });
}

/**
 * Elimina una conexión y todos sus datos asociados (contactos, conversaciones,
 * mensajes, eventos y cola saliente) por cascada. Si la conexión era principal,
 * promueve otra del mismo tenant para no dejar la bandeja sin principal.
 */
export async function deleteConnection(actor: CatalogActor, id: string): Promise<void> {
  assertConnectionAdmin(actor.role);
  const existing = await findOwnedConnection(actor, id);
  if (existing.provider === "META") throw new WhatsAppError("Desconecte Meta para conservar su historial", 409);

  // Se borra primero la sesión remota (si el proveedor lo permite). Si falla,
  // se continúa con el borrado local para no dejar la conexión atascada.
  const provider = getProvider(existing.provider);
  const externalId = existing.externalSessionId
    ?? (() => { try { return (JSON.parse(decryptSecret(existing.credentials)) as ConnectionCredentials).sessionId ?? null; } catch { return null; } })();
  if (provider?.deleteSession && externalId) {
    try {
      await provider.deleteSession(externalId);
    } catch {
      // El borrado local es la operación autoritativa; un fallo remoto no lo bloquea.
    }
  }

  await getPrisma().$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "tenants" WHERE id = ${actor.tenantId} FOR UPDATE`;
    const current = await tx.whatsAppConnection.findUnique({ where: { id }, select: { isPrimary: true } });
    await tx.whatsAppConnection.delete({ where: { id } });
    if (current?.isPrimary) {
      const replacement = await tx.whatsAppConnection.findFirst({
        where: { tenantId: actor.tenantId, provider: "WASENDER" },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      if (replacement) {
        await tx.whatsAppConnection.update({ where: { id: replacement.id }, data: { isPrimary: true } });
      }
    }
  });
}

export async function getConnectionByWebhookId(webhookId: string) {
  return getPrisma().whatsAppConnection.findUnique({ where: { webhookId } });
}

export function getConnectionCredentials(row: { credentials: string; provider: "WASENDER" | "META" }): ConnectionCredentials {
  return JSON.parse(decryptSecret(row.credentials)) as ConnectionCredentials;
}

export function getConnectionProvider(row: { provider: "WASENDER" | "META" }) {
  return requireProvider(row.provider);
}

export async function hasPrimaryConnection(tenantId: string) {
  const count = await getPrisma().whatsAppConnection.count({
    where: { tenantId, isPrimary: true, status: "CONNECTED" },
  });
  return count > 0;
}

/** Expone solo DTOs al navegador; nunca credenciales. */
export async function getInboxConnectionStatus(actor: CatalogActor) {
  const rows = await listConnections(actor);
  const primary = rows.find((row) => row.isPrimary) ?? rows.find(row => row.status === "CONNECTED") ?? rows[0] ?? null;
  return {
    hasConfiguredConnection: rows.length > 0,
    status: primary?.status ?? "NOT_CONFIGURED",
    provider: primary?.providerLabel ?? null,
    verified: primary?.status === "CONNECTED",
  };
}

export type { CatalogActor, Prisma };
