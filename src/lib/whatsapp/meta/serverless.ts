import "server-only";
import { isSyntheticSecret, metaProfile } from "./profile";
import { equalSecret } from "./security";
import { drainMeta, nextMetaWake } from "./worker";
import { metaProcessingEnabled, publishMetaWake } from "./wake";

export async function runMetaFunction() {
  const profile = metaProfile();
  if (!profile || !metaProcessingEnabled()) throw new Error("Meta processing disabled");
  const processed = await drainMeta(6, performance.now() + 6500);
  const delay = await nextMetaWake(profile);
  // A failed continuation is retried by Queues, or caught by the independent reconciler.
  const scheduled = delay !== null && await publishMetaWake(delay);
  return { processed, scheduled };
}

export async function reconcileMeta(request: Request) {
  const profile = metaProfile();
  const secret = process.env.CRON_SECRET;
  const headers = { "cache-control": "no-store" };
  if (!profile || !metaProcessingEnabled() || !secret ||
      (profile.kind === "local" ? !isSyntheticSecret(secret) : !/^[\w-]{32,256}$/.test(secret))) {
    return new Response(null, { status: 404, headers });
  }
  if (!equalSecret(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return new Response(null, { status: 401, headers });
  }
  try {
    return Response.json(await runMetaFunction(), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
