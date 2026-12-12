import "server-only";
import { assertCommercialRuntime } from "../../deployment";
import { metaTemplateLanguage, metaTemplateName } from "../../flows/meta-preview";
import { classifyGraphResult, type GraphResult } from "./graph-result";
import { metaMessage, type ApprovedMetaTemplate } from "./messages";
import { isSyntheticSecret, localMetaEnabled, metaProfile, metaWamid, operationIdPattern, syntheticPhone } from "./profile";
import { readWebBytes } from "./security";
import { appSecretProof, graphOrigin, managedGraphSettings } from "./managed-graph";

type GraphInput = { phoneNumberId: string; recipient: string; draft: unknown; operationId: string };

function graphPost(origin: URL, version: string, token: string, timeoutMs: number, synthetic: boolean, template?: ApprovedMetaTemplate, proof?: string) {
  return async (input: GraphInput): Promise<GraphResult> => {
    assertCommercialRuntime();
    const message = metaMessage(input.draft, template);
    try {
      const url = new URL(`/${version}/${input.phoneNumberId}/messages`, origin);
      if (proof) url.searchParams.set("appsecret_proof", proof);
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp", recipient_type: "individual", to: input.recipient,
          biz_opaque_callback_data: input.operationId, ...message,
        }),
      });
      if (response.status >= 500) return { state: "unconfirmed" };
      const body = await readWebBytes(response, 16_384, timeoutMs);
      const result = classifyGraphResult(response.status, JSON.parse(body.toString("utf-8")));
      return result.state === "accepted" && !metaWamid({ kind: synthetic ? "local" : "official-test", synthetic }, result.wamid)
        ? { state: "unconfirmed" } : result;
    } catch {
      return { state: "unconfirmed" };
    }
  };
}

export function managedGraph(
  settings: NonNullable<ReturnType<typeof managedGraphSettings>>,
  token: string, phoneNumberId: string, recipient: string, template?: ApprovedMetaTemplate,
) {
  const post = graphPost(graphOrigin, settings.version, token, 4000, false, template, appSecretProof(settings.appSecret, token));
  return (input: GraphInput): Promise<GraphResult> => input.phoneNumberId === phoneNumberId && input.recipient === recipient
    ? post(input) : Promise.resolve({ state: "unauthorized" });
}

export function localGraph(endpoint: string, token: string, timeoutMs = 4000) {
  if (!localMetaEnabled() || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(endpoint) || !isSyntheticSecret(token)) {
    throw new Error("Meta real está deshabilitado");
  }
  const send = graphPost(new URL(endpoint), "v25.0", token, timeoutMs, true);
  return (input: GraphInput): Promise<GraphResult> =>
    /^920\d{1,29}$/.test(input.phoneNumberId) && syntheticPhone(input.recipient)
      ? send(input) : Promise.resolve({ state: "unauthorized" });
}

/** The operator must reserve the one pinned UUID in SQL before sending. */
export function officialGraph(operation: string, env = process.env) {
  const profile = metaProfile(env);
  const binding = profile?.binding;
  const { META_GRAPH_TOKEN: token = "", META_M42_CREDENTIAL_REF: ref = "", META_GRAPH_VERSION: version = "",
    META_M42_TEMPLATE_NAME: name, META_M42_TEMPLATE_LANGUAGE: language } = env;
  if (profile?.kind !== "official-test" || !binding || env.META_M42_APPROVE_ONE_SEND !== "true" ||
      !operationIdPattern.test(operation) || env.META_M42_TEST_OPERATION_ID !== operation ||
      !/^[\w-]{1,80}$/.test(ref) || !/^[\w-]{24,4096}$/.test(token) || token.startsWith("synthetic-") ||
      !/^v[1-9]\d{0,2}\.\d{1,2}$/.test(version)) return null;
  const template: ApprovedMetaTemplate | undefined =
    name && language && metaTemplateName.test(name) && metaTemplateLanguage.test(language)
      ? { type: "template", name, language } : undefined;
  const post = graphPost(new URL("https://graph.facebook.com"), version, token, 4000, false, template);
  return {
    binding, ref, template,
    send: (input: GraphInput): Promise<GraphResult> => input.operationId === operation &&
      input.phoneNumberId === binding.phoneNumberId && input.recipient === binding.recipient
      ? post(input) : Promise.resolve({ state: "unauthorized" }),
  };
}

const DAY_MS = 86_400_000;

export function checkSendWindow(lastInbound: Date | null, format: string, now = new Date(), approvedTemplate = false) {
  if (format === "template") return approvedTemplate ? null : "TEMPLATE_NOT_SUPPORTED";
  if (!lastInbound || lastInbound > now || now.getTime() - lastInbound.getTime() >= DAY_MS) return "TEMPLATE_REQUIRED";
  return null;
}
