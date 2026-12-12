import { after } from "next/server";
import { metaProcessingEnabled, publishMetaWake } from "@/lib/whatsapp/meta/wake";
import { receiveMeta, verifyMeta } from "@/lib/whatsapp/meta/webhook";

export const runtime = "nodejs";
export const maxDuration = 30;

export function GET(request: Request) {
  return verifyMeta(request);
}

export function POST(request: Request) {
  return receiveMeta(request, () => {
    if (metaProcessingEnabled()) after(async () => {
      try { await publishMetaWake(); } catch { console.warn("meta_wake_failed"); }
    });
  });
}
