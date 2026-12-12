import "server-only";
import { randomUUID } from "node:crypto";
import { asObject } from "./events";
import { equalSecret, hmac } from "./security";
import { operationIdPattern } from "./profile";

export const metaTopic = "one-touch-ecommerce-meta-m42";
export const wakeMessage = { version: 1 };

export function metaWakeSecret(env = process.env) {
  const secret = env.META_QUEUE_SIGNING_SECRET;
  return secret && /^[\w-]{32,256}$/.test(secret) ? secret : null;
}

function signature(secret: string, issuedAt: number, nonce: string) {
  return hmac(secret, Buffer.from(`${metaTopic}:${wakeMessage.version}:${issuedAt}:${nonce}`)).toString("hex");
}

export function signedMetaWake(secret: string, issuedAt = Date.now()) {
  const nonce = randomUUID();
  return { ...wakeMessage, issuedAt, nonce, signature: signature(secret, issuedAt, nonce) };
}

export function acceptsMetaWake(body: unknown, secret: string, now = Date.now()) {
  const message = asObject(body);
  if (message?.version !== wakeMessage.version || typeof message.issuedAt !== "number" ||
      !Number.isSafeInteger(message.issuedAt) || message.issuedAt > now + 60_000 || now - message.issuedAt > 3_660_000 ||
      typeof message.nonce !== "string" || !operationIdPattern.test(message.nonce) ||
      typeof message.signature !== "string" || !/^[a-f0-9]{64}$/.test(message.signature)) return false;
  return equalSecret(message.signature, signature(secret, message.issuedAt, message.nonce));
}
