import { CLOUD_EVENT_TYPE_V2BETA, handleCallback } from "@vercel/queue";
import { runMetaFunction } from "@/lib/whatsapp/meta/serverless";
import { acceptsMetaWake, metaTopic, metaWakeSecret } from "@/lib/whatsapp/meta/queue-policy";
import { metaProcessingEnabled } from "@/lib/whatsapp/meta/wake";
import { metaProfile } from "@/lib/whatsapp/meta/profile";

export const runtime = "nodejs";
export const maxDuration = 30;

export function POST(request: Request) {
  const profile = metaProfile();
  const secret = metaWakeSecret();
  if (!profile || profile.kind === "local" || !metaProcessingEnabled() || !secret) {
    return new Response(null, { status: 404 });
  }
  // Headers are routing metadata, not authentication. The Vercel trigger must keep this function private.
  if (request.headers.get("ce-type") !== CLOUD_EVENT_TYPE_V2BETA || request.headers.get("ce-vqsqueuename") !== metaTopic) {
    return new Response(null, { status: 400 });
  }
  return handleCallback(async (body, metadata) => {
    if (metadata.topicName === metaTopic && acceptsMetaWake(body, secret)) await runMetaFunction();
  }, { visibilityTimeoutSeconds: 60 })(request);
}
