import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { databasePoolConfig } from "../src/lib/db/pool";
import { verifyMetaDatabase } from "../src/lib/whatsapp/meta/database";

test("Prisma 7: TLS verify-full, pool transaccional, rol, identidad y rollback", async t => {
  const url = new URL(process.env.META_M42_POOL_TEST_URL ?? "");
  assert.equal(url.hostname, "localhost");
  assert.equal(url.pathname, "/one_touch_meta_m4");
  assert.equal(url.username, "ecommerce_runtime_m42");
  assert.equal(url.search, "?sslmode=verify-full");
  const ca = readFileSync(process.env.META_M42_POOL_TEST_CA ?? "", "utf8");
  const makeClient = (address: URL, certificate?: string) => new PrismaClient({
    adapter: new PrismaPg(databasePoolConfig(address.href, certificate)),
  });
  const db = makeClient(url, ca);
  t.after(() => db.$disconnect());
  assert.equal(databasePoolConfig(url.href, ca).max, 1);
  const profile = {
    kind: "hosted-synthetic", synthetic: true,
    database: { name: "one_touch_meta_m4", role: "ecommerce_runtime_m42", marker: "ecommerce-meta-m42:local-pool-fixture" },
  } as const;
  await db.$transaction(tx => verifyMetaDatabase(tx, profile));
  await assert.rejects(db.$transaction(tx => verifyMetaDatabase(tx, {
    ...profile, database: { ...profile.database, marker: "wrong" },
  })), /identity mismatch/);
  const all = await Promise.all(Array.from({ length: 8 }, (_, i) => db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT ${i}::int AS n`;
    return row.n;
  }, { maxWait: 8000 })));
  assert.deepEqual(all, Array.from({ length: 8 }, (_, i) => i));
  const rollback = "m42-local-pool-rollback-fixture";
  await assert.rejects(db.$transaction(async tx => {
    await tx.webhookEvent.create({
      data: { provider: "META", event: "TEST", dedupeKey: rollback, status: "IGNORED", payload: {} },
    });
    throw new Error("rollback fixture");
  }), /rollback fixture/);
  assert.equal(await db.webhookEvent.count({ where: { dedupeKey: rollback } }), 0);
  await assert.rejects(db.$executeRaw`CREATE TABLE public.m42_forbidden_ddl (id int)`, /permission denied/);
  const wrongName = new URL(url);
  wrongName.hostname = "127.0.0.1";
  const badHostname = makeClient(wrongName, ca);
  const untrustedCa = makeClient(url);
  t.after(() => Promise.all([badHostname.$disconnect(), untrustedCa.$disconnect()]).then(() => undefined));
  await assert.rejects(badHostname.$queryRaw`SELECT 1`, /certificate|TLS|SSL|IP address/i);
  await assert.rejects(untrustedCa.$queryRaw`SELECT 1`, /certificate|TLS|SSL|self.signed/i);
});
