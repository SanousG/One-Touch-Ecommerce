import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const vendored = /\/next\/dist\/compiled\/cross-spawn(?:\/|$)/;
const installed = "node_modules/next/dist/compiled/cross-spawn/index.js";
const nextDir = process.env.META_ARTIFACT_NEXT_DIR ?? ".next";
const normalize = path => path.replaceAll("\\", "/");
const dotenv = path => /^\.env(?:$|\.(?!example$))/i.test(normalize(path).split("/").at(-1));
const json = path => JSON.parse(readFileSync(path, "utf8"));
const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => normalize(join(entry.parentPath, entry.name)));

test("Next: la copia instalada se audita, pero el standalone y todas las trazas quedan libres de ella", () => {
  const sources = files(join(nextDir, "server")).filter(path => path.endsWith(".nft.json"));
  const traces = [...sources, join(nextDir, "next-server.js.nft.json"), join(nextDir, "next-minimal-server.js.nft.json")];
  assert.deepEqual(traces.flatMap(path => json(path).files.filter(dotenv).map(file => [path, file])), []);
  const leaked = traces.flatMap(path => json(path).files.filter(file => vendored.test(normalize(file)))
    .map(file => [path, file]));
  const shipped = files(join(nextDir, "standalone"));
  console.log(JSON.stringify({
    installedSha256: createHash("sha256").update(readFileSync(installed)).digest("hex"),
    traces: traces.length, routeTraces: sources.filter(path => path.endsWith("/route.js.nft.json")).length,
    standaloneFiles: shipped.length, leaked,
  }));
  assert(sources.some(path => path.endsWith("/api/webhooks/meta/whatsapp/route.js.nft.json")));
  assert.deepEqual(leaked, []);
  assert.deepEqual(shipped.filter(path => vendored.test(path)), []);
  assert.deepEqual(shipped.filter(dotenv), []);
});

test("Functions Meta: Node 26, límites de 30 s y un solo trigger Queue sin horarios activos", () => {
  assert.equal(json("package.json").engines.node, "26.x");
  const { functions } = json(join(nextDir, "server/functions-config-manifest.json"));
  for (const route of ["/api/webhooks/meta/whatsapp", "/api/internal/meta/queue",
    "/api/internal/meta/operator", "/api/internal/meta/reconcile", "/api/internal/meta/approval"]) {
    assert.equal(functions[route]?.maxDuration, 30, route);
    assert.notEqual(functions[route]?.runtime, "edge", route);
  }
  const config = json("vercel.json");
  assert.equal(config.crons, undefined);
  assert.equal(config.schedules, undefined);
  assert.deepEqual(config.functions["src/app/api/internal/meta/queue/route.ts"].experimentalTriggers, [
    { type: "queue/v2beta", topic: "one-touch-ecommerce-meta-m42", maxConcurrency: 1, maxDeliveries: 5 },
  ]);
});
