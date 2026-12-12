import "server-only";
import { QueueClient } from "@vercel/queue";
import { restrictedDeployment } from "../../deployment";
import { metaProfile } from "./profile";
import { metaTopic, metaWakeSecret, signedMetaWake, wakeMessage } from "./queue-policy";

export function metaProcessingEnabled() {
  if (restrictedDeployment()) return false;
  return process.env.META_MANAGED_INGRESS_ENABLED === "true"
    ? process.env.META_MANAGED_PROCESSING_ENABLED === "true"
    : process.env.META_M42_ENABLE_PROCESSING === "true";
}

export async function publishMetaWake(delaySeconds = 0) {
  const profile = metaProfile();
  if (!profile || !metaProcessingEnabled()) return false;
  if (profile.kind === "local") {
    const endpoint = process.env.META_M42_TEST_WAKE_URL;
    if (!endpoint) return false;
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/wake$/.test(endpoint)) throw new Error("Invalid local wake endpoint");
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(2000),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...wakeMessage, delaySeconds }),
    });
    if (!response.ok) throw new Error("Local wake failed");
    return true;
  }
  // OIDC and routing come from Vercel; only SQL owns the work.
  const secret = metaWakeSecret();
  if (!secret) throw new Error("Meta wake signature is not configured");
  const client = new QueueClient({ telemetry: { isEnabled: false } });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.send(metaTopic, signedMetaWake(secret), { delaySeconds, retentionSeconds: 3600 }),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("Meta queue send deadline")), 2000); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  return true;
}
