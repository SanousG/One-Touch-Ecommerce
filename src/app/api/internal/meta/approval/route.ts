import { asObject } from "@/lib/whatsapp/meta/events";
import { managedGraphSettings } from "@/lib/whatsapp/meta/managed-graph";
import { hostedMetaProject, managedOnboardingEnabled } from "@/lib/whatsapp/meta/profile";
import { BodyError, equalSecret, readWebBytes } from "@/lib/whatsapp/meta/security";
import { approveManagedMeta, WhatsAppError } from "@/lib/whatsapp/service";

export const runtime = "nodejs";
export const maxDuration = 30;
const headers = { "cache-control": "no-store" };

export async function POST(request: Request) {
  const secret = process.env.META_MANAGED_APPROVAL_SECRET;
  const settings = managedGraphSettings();
  if (!managedOnboardingEnabled() || !hostedMetaProject() || !settings || !secret || !/^[\w-]{32,256}$/.test(secret)) {
    return new Response(null, { status: 404, headers });
  }
  if (request.headers.has("origin") || request.headers.has("cookie") ||
      !equalSecret(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return new Response(null, { status: 403, headers });
  }
  let body;
  try {
    body = asObject(JSON.parse((await readWebBytes(request, 8192, 3000)).toString("utf8")));
  } catch (error) {
    return new Response(null, { status: error instanceof BodyError ? error.status : 400, headers });
  }
  if (!body) return new Response(null, { status: 400, headers });
  try {
    return Response.json({ connection: await approveManagedMeta(body, settings) }, { headers });
  } catch (error) {
    // Credentials and upstream Graph errors never reach application logging or HTTP responses.
    return Response.json({ error: error instanceof WhatsAppError ? error.message : "No se pudo aprobar la conexión Meta" },
      { status: error instanceof WhatsAppError ? error.status : 503, headers });
  }
}
