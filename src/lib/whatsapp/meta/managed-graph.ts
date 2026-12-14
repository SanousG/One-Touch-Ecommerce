import "server-only";
import { get } from "node:https";
import { assertCommercialRuntime, restrictedDeployment } from "../../deployment";
import { asObject } from "./events";
import { e164Digits, hostedMetaProject, metaIdPattern } from "./profile";
import { hmac } from "./security";
import type { ApprovedMetaTemplate } from "./messages";

export const graphOrigin = new URL("https://graph.facebook.com");
export const graphVersionPattern = /^v[1-9]\d{0,2}\.\d{1,2}$/;
export const managedTokenPattern = /^[A-Za-z0-9_-]{24,4096}$/;
const permissions = ["whatsapp_business_management", "whatsapp_business_messaging"];
const betaTestNumber = {
  appId: "1460613475453846",
  wabaId: "1618870733603299",
  phoneNumberId: "1396653606873901",
  number: "15551386246",
};

export class MetaVerificationError extends Error {}

export function managedGraphSettings(env = process.env) {
  if (restrictedDeployment(env)) return null;
  const { META_APP_ID: appId = "", META_APP_SECRET: appSecret = "", META_GRAPH_VERSION: version = "" } = env;
  return metaIdPattern.test(appId) && /^[a-f0-9]{32}$/i.test(appSecret) && graphVersionPattern.test(version)
    ? { appId, appSecret, version } : null;
}

type GraphRead = (url: URL, token: string) => Promise<unknown>;

// debug_token requires the input token in the query. Bypass Next fetch logging,
// do not follow redirects, and never surface transport errors or response bodies.
const graphRead: GraphRead = (url, token) => new Promise((resolve, reject) => {
  assertCommercialRuntime();
  const fail = () => reject(new MetaVerificationError("Meta no devolvió una respuesta verificable"));
  const request = get(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(4000),
  }, response => {
    if (response.statusCode !== 200) {
      response.destroy();
      fail();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 128 * 1024) {
        response.destroy();
        fail();
      } else {
        chunks.push(chunk);
      }
    });
    response.on("error", fail);
    response.on("aborted", fail);
    response.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { fail(); }
    });
  });
  request.on("error", fail);
});

export function appSecretProof(secret: string, token: string) {
  return hmac(secret, Buffer.from(token)).toString("hex");
}

async function findGraphRow(
  path: string, version: string, token: string, secret: string, fields: string,
  matches: (row: Record<string, unknown>) => boolean, read: GraphRead,
  filters: Record<string, string> = {},
) {
  const url = new URL(`/${version}/${path}`, graphOrigin);
  url.search = new URLSearchParams({ ...(fields ? { fields } : {}), limit: "50",
    appsecret_proof: appSecretProof(secret, token), ...filters }).toString();
  const seen = new Set<string>();
  for (let page = 0; page < 4; page++) {
    const result = asObject(await read(url, token));
    if (!Array.isArray(result?.data)) break;
    const match = result.data.map(asObject).find(row => row && matches(row));
    if (match) return match;
    const paging = asObject(result.paging);
    const cursor = asObject(paging?.cursors)?.after;
    // Follow cursors on our fixed Graph endpoint, never a provider-supplied URL.
    if (!paging?.next || typeof cursor !== "string" || cursor.length > 1024 || seen.has(cursor)) break;
    seen.add(cursor);
    url.searchParams.set("after", cursor);
  }
  return null;
}

export async function verifyManagedMetaAsset(
  input: { wabaId: string; phoneNumberId: string; token: string; tenantId?: string },
  settings: NonNullable<ReturnType<typeof managedGraphSettings>>,
  read: GraphRead = graphRead,
) {
  const { wabaId, phoneNumberId, token } = input;
  if (![wabaId, phoneNumberId].every(id => metaIdPattern.test(id)) ||
      !managedTokenPattern.test(token) || token.startsWith("synthetic-")) {
    throw new MetaVerificationError("Identificadores o credencial Meta inválidos");
  }
  const { appId, appSecret, version } = settings;
  const url = new URL(`/${version}/debug_token`, graphOrigin);
  url.searchParams.set("input_token", token);
  const info = asObject(asObject(await read(url, `${appId}|${appSecret}`))?.data);
  const granular = Array.isArray(info?.granular_scopes) ? info.granular_scopes.map(asObject) : [];
  const scoped = permissions.every(permission => {
    const grants = granular.filter(grant => grant?.scope === permission);
    return grants.length === 1 && Array.isArray(grants[0]?.target_ids) &&
      grants[0].target_ids.length === 1 && grants[0].target_ids[0] === wabaId;
  });
  if (info?.is_valid !== true || info.app_id !== appId || !scoped) {
    throw new MetaVerificationError("La credencial no está autorizada exclusivamente para este WABA");
  }
  const expires = [info.expires_at, info.data_access_expires_at];
  if (!expires.every(value => typeof value === "number" && Number.isSafeInteger(value) &&
      value >= 0 && value <= 253402300799 && (value === 0 || value * 1000 > Date.now()))) {
    throw new MetaVerificationError("La caducidad de la credencial Meta no es verificable");
  }
  const expiration = Math.min(...(expires as number[]).filter(Boolean));
  const [phone, subscription] = await Promise.all([
    findGraphRow(`${wabaId}/phone_numbers`, version, token, appSecret,
      "id,display_phone_number,code_verification_status,status,host_platform", row => row.id === phoneNumberId, read),
    findGraphRow(`${wabaId}/subscribed_apps`, version, token, appSecret, "",
      row => asObject(row.whatsapp_business_api_data)?.id === appId, read),
  ]);
  const number = typeof phone?.display_phone_number === "string"
    ? phone.display_phone_number.replace(/^[+]/, "").replace(/[\s().-]/g, "") : "";
  // Only the official BETA sandbox can be approved with this Graph status.
  const betaExpired = phone?.code_verification_status === "EXPIRED" &&
    process.env.META_MANAGED_BETA_TEST_NUMBER_ENABLED === "true" && hostedMetaProject() &&
    Boolean(input.tenantId) && input.tenantId === process.env.META_MANAGED_BETA_TEST_TENANT_ID &&
    appId === betaTestNumber.appId && wabaId === betaTestNumber.wabaId &&
    phoneNumberId === betaTestNumber.phoneNumberId && number === betaTestNumber.number;
  if (!phone || (phone.code_verification_status !== "VERIFIED" && !betaExpired) ||
      phone.status !== "CONNECTED" || phone.host_platform !== "CLOUD_API" || !e164Digits.test(number)) {
    throw new MetaVerificationError("El número no pertenece al WABA o no está verificado y conectado a Cloud API");
  }
  if (!subscription || subscription.override_callback_uri) {
    throw new MetaVerificationError("El WABA debe estar suscrito al callback principal de esta aplicación");
  }
  return { number, expiresAt: Number.isFinite(expiration) ? new Date(expiration * 1000) : null };
}

export async function verifyManagedTemplate(
  wabaId: string, token: string, template: ApprovedMetaTemplate,
  settings: NonNullable<ReturnType<typeof managedGraphSettings>>, read: GraphRead = graphRead,
) {
  const row = await findGraphRow(`${wabaId}/message_templates`, settings.version, token, settings.appSecret,
    "name,language,status,components", item => item.name === template.name && item.language === template.language,
    read, { name: template.name });
  // This composer only supports simple static text templates. Other components
  // (including buttons, media and variables) require explicit payload support.
  const body = Array.isArray(row?.components) && row.components.length === 1 ? asObject(row.components[0]) : null;
  if (row?.status !== "APPROVED" || body?.type !== "BODY" || typeof body.text !== "string" || body.text.includes("{{")) {
    throw new MetaVerificationError("La plantilla no está aprobada o requiere componentes no admitidos");
  }
  return template;
}
