import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function equalSecret(candidate: string, expected: string) {
  const fixedLengthHash = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(fixedLengthHash(candidate), fixedLengthHash(expected));
}

export function hmac(secret: string, body: Buffer, prefix = '') {
  return createHmac('sha256', secret).update(prefix).update(body).digest();
}

export function validSignature(signature: string | undefined, expected: Buffer) {
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature) || !signature.startsWith('sha256=')) return false;
  return timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), expected);
}

export class BodyError extends Error {
  constructor(readonly status: number) { super("Invalid body"); }
}

// M3.2: enforce limits on streamed bytes as well as the declared length.
export async function readWebBytes(message: Request | Response, limit: number, timeoutMs: number) {
  if (Number(message.headers.get("content-length")) > limit) throw new BodyError(413);
  const reader = message.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new BodyError(408)), timeoutMs); });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) return Buffer.concat(chunks, total);
      total += value.length;
      if (total > limit) throw new BodyError(413);
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
