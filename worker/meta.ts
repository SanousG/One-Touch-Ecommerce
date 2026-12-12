import { getPrisma } from "../src/lib/db/prisma";
import { drainMeta } from "../src/lib/whatsapp/meta/worker";
import { prepareMetaOutbound, sendMetaOutbound } from "../src/lib/whatsapp/meta/outbox";
import { localMetaEnabled } from "../src/lib/whatsapp/meta/profile";

async function main() {
  if (!localMetaEnabled()) throw new Error("Configure el perfil y PostgreSQL aislados de Meta");
  const [action, ...args] = process.argv.slice(2);
  if (action === "drain" && !args.length) {
    console.log({ processed: await drainMeta() });
    return;
  }
  if (action === "prepare" && args.length === 5) {
    const [operationId, tenantId, conversationId, flowVersionId, messageNode] = args;
    const row = await prepareMetaOutbound({ operationId, tenantId, conversationId, flowVersionId, messageNode });
    console.log({ id: row.id, status: row.status, wamid: row.providerMessageId });
    return;
  }
  if (action === "send" && args.length === 1) {
    const [operationId] = args;
    const { META_M4_GRAPH_URL = "", META_M4_CREDENTIAL_REF = "", META_M4_GRAPH_TOKEN = "" } = process.env;
    if (!META_M4_CREDENTIAL_REF) throw new Error("Falta la referencia local de credencial");
    const status = await sendMetaOutbound(operationId, META_M4_GRAPH_URL, {
      ref: META_M4_CREDENTIAL_REF, token: META_M4_GRAPH_TOKEN,
    });
    console.log({ id: operationId, status });
    return;
  }
  throw new Error("Uso: drain | prepare <operación> <negocio> <conversación> <versión> <bloque> | send <operación>");
}

main().catch(() => {
  console.error("Meta local: operación no completada. Revise perfil, argumentos y estado durable.");
  process.exitCode = 1;
}).finally(async () => {
  if (localMetaEnabled()) await getPrisma().$disconnect();
});
