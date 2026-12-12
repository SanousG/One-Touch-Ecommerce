import { reconcileMeta } from "@/lib/whatsapp/meta/serverless";

export const runtime = "nodejs";
export const maxDuration = 30;

export const GET = reconcileMeta;
export const POST = reconcileMeta;
