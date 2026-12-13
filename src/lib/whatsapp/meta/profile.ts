import "server-only";
import type { Prisma, WhatsAppConnection } from "@prisma/client";
import type { Sender } from "./events";
import { restrictedDeployment } from "../../deployment";

export function localMetaEnabled(env = process.env) {
  if (restrictedDeployment(env) || env.META_M4_MODE !== "synthetic" || env.VERCEL !== undefined || env.RENDER !== undefined) return false;
  try {
    const db = new URL(env.DATABASE_URL ?? "");
    return /^postgres(?:ql)?:$/.test(db.protocol) && db.hostname === "127.0.0.1" &&
      db.pathname === "/one_touch_meta_m4" && db.username === "meta_m4" && !db.search && !db.hash;
  } catch {
    return false;
  }
}

export function isSyntheticSecret(value: string | undefined): value is string {
  return typeof value === "string" && /^synthetic-[a-zA-Z0-9_-]{16,200}$/.test(value);
}

export function syntheticPhone(value: string | undefined | null): value is string {
  return typeof value === "string" && /^999\d{4,12}$/.test(value);
}

export function syntheticIdentity(sender?: Sender) {
  if (!sender || (sender.phone && !syntheticPhone(sender.phone)) ||
      (sender.bsuid && !/^TEST\.[!-~]{1,122}$/.test(sender.bsuid))) return null;
  if (sender.phone) return `phone:${sender.phone}`;
  return sender.bsuid ? `bsuid:${sender.bsuid}` : null;
}

export type MetaProfile = {
  kind: "local" | "hosted-synthetic" | "official-test" | "managed";
  synthetic: boolean;
  binding?: { tenantId: string; connectionId: string; wabaId: string; phoneNumberId: string; recipient: string; bsuid?: string };
  database?: { name: string; role: string; marker: string };
};

export const operationIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const e164Digits = /^[1-9]\d{6,14}$/;
export const metaIdPattern = /^\d{1,32}$/;

function configuredAssignment(env: NodeJS.ProcessEnv) {
  const {
    META_M42_TEST_TENANT_ID: tenantId = "", META_M42_TEST_CONNECTION_ID: connectionId = "",
    META_M42_TEST_WABA_ID: wabaId = "", META_M42_TEST_PHONE_NUMBER_ID: phoneNumberId = "",
  } = env;
  if (![tenantId, connectionId].every(value => /^[a-zA-Z0-9_-]{1,128}$/.test(value))) return null;
  return { tenantId, connectionId, wabaId, phoneNumberId };
}

export function syntheticMetaIds(wabaId: string, phoneNumberId: string) {
  return /^900\d{1,29}$/.test(wabaId) && /^920\d{1,29}$/.test(phoneNumberId);
}

/** The authenticated Ecommerce can reserve a pinned assignment while operations are off. */
export function metaRegistrationProfile(tenantId: string, env = process.env) {
  if (restrictedDeployment(env) || env.META_REGISTRATION_ENABLED !== "true") return null;
  if (localMetaEnabled(env)) return { synthetic: true, binding: null };
  if (env.VERCEL !== undefined && (env.VERCEL !== "1" || env.VERCEL_ENV !== "production")) return null;
  const binding = configuredAssignment(env);
  if (!binding || binding.tenantId !== tenantId) return null;
  const synthetic = env.META_M42_MODE === "hosted-synthetic";
  const validIds = synthetic ? syntheticMetaIds(binding.wabaId, binding.phoneNumberId)
    : [binding.wabaId, binding.phoneNumberId].every(value => metaIdPattern.test(value));
  return validIds ? { synthetic, binding } : null;
}

export function hostedMetaProject(env = process.env, host = env.META_PROJECT_HOST || env.META_M42_PROJECT_HOST) {
  return !restrictedDeployment(env) && env.VERCEL === "1" && env.VERCEL_ENV === "production" &&
    env.VERCEL_PROJECT_PRODUCTION_URL === host &&
    /^(?:ventas\.onetouch\.com\.pe|one-touch-ecommerce(?:-[a-z0-9-]+)?\.vercel\.app)$/.test(host ?? "");
}

export function managedOnboardingEnabled(env = process.env) {
  if (restrictedDeployment(env)) return false;
  if (env.VERCEL === "1") return env.VERCEL_ENV === "production" && env.META_MANAGED_ONBOARDING_ENABLED !== "false";
  return env.VERCEL === undefined && env.META_MANAGED_ONBOARDING_ENABLED === "true" &&
    (env.NODE_ENV !== "production" || localMetaEnabled(env));
}

function hostedDatabase(kind: MetaProfile["kind"], env: NodeJS.ProcessEnv) {
  const managed = kind === "managed";
  const host = managed ? env.META_DB_HOST : env.META_M42_DB_HOST;
  const user = managed ? env.META_DB_USER : env.META_M42_DB_USER;
  const marker = managed ? env.META_DB_MARKER : env.META_M42_DB_MARKER;
  if (!(env.META_DATABASE_CA_CERT || env.DATABASE_CA_CERT)?.includes("-----BEGIN CERTIFICATE-----") ||
      !operationIdPattern.test(marker ?? "")) return null;
  let url: URL;
  try {
    url = new URL(env.META_DATABASE_URL || env.DATABASE_URL || "");
    if (env.META_DATABASE_URL) {
      const ecommerce = new URL(env.DATABASE_URL ?? "");
      if (ecommerce.hostname !== url.hostname || ecommerce.pathname !== url.pathname ||
          ecommerce.username.split(".").at(-1) !== url.username.split(".").at(-1) ||
          (ecommerce.searchParams.get("schema") ?? "public") !== "public") return null;
    }
  } catch { return null; }
  const [role, reference, ...extra] = url.username.split(".");
  if (!/^postgres(?:ql)?:$/.test(url.protocol) || !/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) ||
      url.hostname !== host || url.port !== "6543" || url.pathname !== "/postgres" ||
      !/^ecommerce_runtime_[a-z0-9_]+$/.test(role) || !/^[a-z0-9]+$/.test(reference ?? "") || extra.length ||
      url.hash || url.username !== user || !url.password ||
      url.searchParams.get("sslmode") !== "verify-full" ||
      [...url.searchParams.keys()].some(key => !["sslmode", "schema", "pgbouncer"].includes(key) ||
        url.searchParams.getAll(key).length !== 1) ||
      (url.searchParams.get("schema") ?? "public") !== "public") return null;
  return { name: "postgres", role, marker: managed ? `ecommerce-meta-managed:${marker}` : `ecommerce-meta-m42:${kind}:${marker}` };
}

export function metaProfile(env = process.env): MetaProfile | null {
  if (localMetaEnabled(env)) return { kind: "local", synthetic: true };
  if (env.META_MANAGED_INGRESS_ENABLED === "true") {
    if (!hostedMetaProject(env) || !metaIdPattern.test(env.META_APP_ID ?? "")) return null;
    const database = hostedDatabase("managed", env);
    return database ? { kind: "managed", synthetic: false, database } : null;
  }
  const kind = env.META_M42_MODE;
  if (!hostedMetaProject(env, env.META_M42_PROJECT_HOST ?? "") || env.META_M42_ENABLE_INGRESS !== "true" ||
      (kind !== "hosted-synthetic" && kind !== "official-test")) return null;
  const database = hostedDatabase(kind, env);
  if (!database) return null;
  const assignment = configuredAssignment(env);
  const { META_APP_ID: appId = "", META_M42_TEST_RECIPIENT: recipient = "" } = env;
  const bsuid = env.META_M42_TEST_BSUID || undefined;
  if (!assignment || (bsuid !== undefined && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(bsuid))) return null;
  const binding = { ...assignment, recipient, bsuid };
  const { wabaId, phoneNumberId } = binding;
  if (kind === "hosted-synthetic") {
    return syntheticMetaIds(wabaId, phoneNumberId) && syntheticPhone(recipient) &&
      (bsuid === undefined || /^TEST\.[!-~]{1,122}$/.test(bsuid))
      ? { kind, synthetic: true, database, binding } : null;
  }
  if (![appId, wabaId, phoneNumberId].every(value => metaIdPattern.test(value)) || !e164Digits.test(recipient)) return null;
  return { kind, synthetic: false, database, binding };
}

export function metaIdentity(profile: MetaProfile, sender?: Sender) {
  if (profile.kind === "local") return syntheticIdentity(sender);
  if (profile.kind === "managed") {
    if (sender?.phone) return e164Digits.test(sender.phone) ? `phone:${sender.phone}` : null;
    return sender?.bsuid && /^[a-zA-Z0-9_.:-]{1,128}$/.test(sender.bsuid) ? `bsuid:${sender.bsuid}` : null;
  }
  // Hosted testing accepts only the explicitly pinned participant.
  if (sender?.phone) return sender.phone === profile.binding?.recipient ? `phone:${sender.phone}` : null;
  return sender?.bsuid && sender.bsuid === profile.binding?.bsuid ? `bsuid:${sender.bsuid}` : null;
}

export function metaWamid(profile: MetaProfile, wamid: string) {
  return profile.synthetic ? wamid.startsWith("wamid.synthetic-m4.") : /^wamid\.[A-Za-z0-9_+/=-]{1,500}$/.test(wamid);
}

export const metaBindingSelect = {
  id: true, tenantId: true, provider: true, status: true, verifiedPhone: true,
  metaSynthetic: true, metaManaged: true, metaAssignment: true, metaWabaId: true, metaPhoneNumberId: true,
  metaCredentialRef: true, metaCredentialExpiresAt: true,
} as const satisfies Prisma.WhatsAppConnectionSelect;

export function activeMeta<T extends Pick<WhatsAppConnection, keyof typeof metaBindingSelect>>(
  connection: T | null, profile: MetaProfile,
): connection is T & {
  metaAssignment: number; metaPhoneNumberId: string; metaWabaId: string;
} {
  if (!connection || connection.provider !== "META" || connection.status !== "CONNECTED" ||
      connection.metaSynthetic !== profile.synthetic || !connection.metaAssignment ||
      !connection.metaWabaId || !connection.metaPhoneNumberId) return false;
  if (profile.kind === "managed") {
    return connection.metaManaged && Boolean(connection.verifiedPhone && connection.metaCredentialRef) &&
      (!connection.metaCredentialExpiresAt || connection.metaCredentialExpiresAt.getTime() > Date.now());
  }
  if (connection.metaManaged) return false;
  if (profile.kind === "local") return Boolean(connection.metaWabaId?.startsWith("900") && connection.metaPhoneNumberId?.startsWith("920"));
  const binding = profile.binding;
  return Boolean(binding && binding.tenantId === connection.tenantId && binding.connectionId === connection.id &&
    binding.wabaId === connection.metaWabaId && binding.phoneNumberId === connection.metaPhoneNumberId);
}
