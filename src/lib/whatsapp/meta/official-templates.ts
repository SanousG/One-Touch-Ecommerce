import "server-only";
import { request } from "node:https";
import { Prisma } from "@prisma/client";
import { assertCatalogManager, assertConnectionAdmin } from "../../auth/permissions";
import type { CatalogActor } from "../../catalog/service";
import { getPrisma } from "../../db/prisma";
import { metaTemplateLanguage, metaTemplateName } from "../../flows/meta-preview";
import { asObject } from "./events";
import { managedCredential } from "./managed-credentials";
import { appSecretProof, graphOrigin, managedGraphSettings } from "./managed-graph";
import { activeMeta, metaBindingSelect, metaIdPattern, type MetaProfile } from "./profile";
import {
  metaTemplateBodyLimit, metaTemplateCategories, type MetaTemplateInput, type MetaTemplatePage,
  type MetaTemplateSubmission, type OfficialMetaTemplate,
} from "./template-types";

export class MetaTemplateError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const managed: MetaProfile = { kind: "managed", synthetic: false };
const cursorPattern = /^[A-Za-z0-9_+/=-]{1,4096}$/;
const graphTimeout = 3500;
const uncertain = () => new MetaTemplateError(502, "UNCONFIRMED",
  "Meta no confirmó la creación. Comprueba el nombre y el idioma en Meta antes de volver a enviar.");
const unavailable = () => new MetaTemplateError(502, "GRAPH_UNAVAILABLE",
  "No se pudo consultar Meta. Intenta actualizar más tarde.");

type GraphScope = { wabaId: string; token: string; settings: NonNullable<ReturnType<typeof managedGraphSettings>> };
type TemplateKey = Pick<MetaTemplateInput, "name" | "language">;

export function readTemplateKey(name: unknown, language: unknown): TemplateKey {
  if (typeof name !== "string" || name !== name.trim() || !metaTemplateName.test(name) ||
      typeof language !== "string" || language !== language.trim() || !metaTemplateLanguage.test(language)) {
    throw new MetaTemplateError(400, "INVALID_INPUT",
      "Escribe un nombre en minúsculas con números o guiones bajos, y un código de idioma de Meta válido.");
  }
  return { name, language };
}

export function readTemplateInput(input: unknown): MetaTemplateInput {
  const row = asObject(input);
  if (!row || Object.keys(row).some(field => !["name", "language", "category", "body"].includes(field))) {
    throw new MetaTemplateError(400, "INVALID_INPUT", "Solo se admiten nombre, idioma, categoría y cuerpo de texto.");
  }
  const key = readTemplateKey(row.name, row.language);
  const category = metaTemplateCategories.find(value => value === row.category);
  if (!category) throw new MetaTemplateError(400, "INVALID_INPUT", "Selecciona Utility o Marketing.");
  const body = typeof row.body === "string" ? row.body.trim() : "";
  // Reject placeholders, HTML and control characters other than line breaks.
  if (!body || !body.isWellFormed() || [...body].length > metaTemplateBodyLimit || /{{|}}|[<>\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(body)) {
    throw new MetaTemplateError(400, "INVALID_INPUT", `Escribe hasta ${metaTemplateBodyLimit} caracteres de texto sin variables ni HTML.`);
  }
  return { ...key, category, body };
}

export async function listTemplateConnections(actor: CatalogActor) {
  assertCatalogManager(actor.role);
  if (!managedGraphSettings()) return [];
  const connections = await getPrisma().whatsAppConnection.findMany({
    where: { tenantId: actor.tenantId, provider: "META", status: "CONNECTED", metaManaged: true, metaSynthetic: false },
    select: { ...metaBindingSelect, name: true },
    orderBy: { name: "asc" },
  });
  return connections.filter(connection => activeMeta(connection, managed))
    .map(({ id, name, verifiedPhone }) => ({ id, name, phone: verifiedPhone }));
}

async function resolveScope(db: Prisma.TransactionClient, actor: CatalogActor, connectionId: string): Promise<GraphScope> {
  const connection = await db.whatsAppConnection.findFirst({ where: { id: connectionId, tenantId: actor.tenantId, provider: "META" } });
  if (!connection) throw new MetaTemplateError(404, "NOT_FOUND", "No se encontró la conexión Meta.");
  if (!activeMeta(connection, managed) || !metaIdPattern.test(connection.metaWabaId)) {
    throw new MetaTemplateError(409, "INACTIVE_CONNECTION", "La conexión Meta está inactiva o su credencial está vencida.");
  }
  const settings = managedGraphSettings();
  if (!settings) throw new MetaTemplateError(503, "NOT_CONFIGURED", "La gestión de plantillas Meta no está disponible.");
  let credential;
  try { credential = managedCredential(connection); } catch { /* Never expose decryption errors. */ }
  if (!credential) throw new MetaTemplateError(409, "INVALID_CREDENTIAL", "La credencial de esta conexión no está disponible.");
  return { wabaId: connection.metaWabaId, token: credential.token, settings };
}

// Use a fixed HTTPS origin, no redirects, and no Next fetch logs (the URL contains appsecret_proof).
function templateRequest(scope: GraphScope, query: URLSearchParams, input?: MetaTemplateInput) {
  query.set("appsecret_proof", appSecretProof(scope.settings.appSecret, scope.token));
  const url = new URL(`/${scope.settings.version}/${scope.wabaId}/message_templates`, graphOrigin);
  url.search = query.toString();
  const payload = input && JSON.stringify({
    name: input.name, category: input.category, language: input.language,
    components: [{ type: "BODY", text: input.body }],
  });
  return new Promise<unknown>((resolve, reject) => {
    const fail = () => reject(input ? uncertain() : unavailable());
    const connection = request(url, {
      method: input ? "POST" : "GET",
      signal: AbortSignal.timeout(graphTimeout),
      headers: {
        Authorization: `Bearer ${scope.token}`,
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    }, response => {
      const status = response.statusCode ?? 0;
      const success = status >= 200 && status < 300;
      if (!success && status !== 400 && status !== 422) {
        response.destroy();
        if (status === 401 || status === 403) {
          reject(new MetaTemplateError(403, "GRAPH_DENIED", "Meta denegó el acceso. Verifica el permiso de gestión y la credencial de la conexión."));
        } else if (status === 429) {
          reject(new MetaTemplateError(429, "GRAPH_LIMIT", "Meta limitó las solicitudes. Intenta más tarde."));
        } else fail();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 512 * 1024) {
          response.destroy();
          fail();
        } else chunks.push(chunk);
      });
      response.on("aborted", fail);
      response.on("error", fail);
      response.on("end", () => {
        try {
          const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (success) {
            resolve(data);
            return;
          }
          const error = asObject(asObject(data)?.error);
          if (error?.code === 190) {
            reject(new MetaTemplateError(403, "GRAPH_DENIED", "Meta denegó el acceso. Verifica la credencial de la conexión."));
          } else if (input && error?.error_subcode === 2388024) {
            reject(new MetaTemplateError(409, "DUPLICATE", "Meta ya tiene una plantilla con este nombre e idioma. Comprueba en Meta."));
          } else if (input) {
            reject(new MetaTemplateError(422, "GRAPH_REJECTED", "Meta rechazó la solicitud. Comprueba el nombre, la categoría, el idioma y el contenido."));
          } else fail();
        } catch { fail(); }
      });
    });
    connection.on("error", fail);
    connection.end(payload);
  });
}

async function readPage(scope: GraphScope, cursor: string | null, key?: TemplateKey): Promise<MetaTemplatePage> {
  const query = new URLSearchParams({ fields: "id,name,category,language,status,components", limit: "25" });
  if (cursor) query.set("after", cursor);
  if (key) {
    query.set("name", key.name);
    query.set("language", key.language);
  }
  const result = asObject(await templateRequest(scope, query));
  if (!Array.isArray(result?.data)) throw unavailable();
  const templates = result.data.map(item => {
    const row = asObject(item);
    if (typeof row?.id !== "string" || !metaIdPattern.test(row.id) || typeof row.name !== "string" ||
        typeof row.language !== "string" || typeof row.category !== "string" || typeof row.status !== "string") {
      throw unavailable();
    }
    const body = Array.isArray(row.components)
      ? row.components.map(asObject).find(component => component?.type === "BODY")?.text
      : null;
    return { id: row.id, name: row.name, language: row.language, category: row.category, status: row.status,
      body: typeof body === "string" ? body : null };
  });
  const paging = asObject(result.paging);
  const after = asObject(paging?.cursors)?.after;
  // Only forward the cursor. Never follow or return an upstream pagination URL.
  if (!paging?.next) return { templates, nextCursor: null };
  if (typeof after !== "string" || !cursorPattern.test(after) || cursor === after) throw unavailable();
  return { templates, nextCursor: after };
}

async function findTemplate(scope: GraphScope, key: TemplateKey): Promise<OfficialMetaTemplate | null> {
  let cursor: string | null = null;
  for (let page = 0; page < 4; page++) {
    const result = await readPage(scope, cursor, key);
    const match = result.templates.find(row => row.name === key.name && row.language === key.language);
    if (match || !result.nextCursor) return match ?? null;
    cursor = result.nextCursor;
  }
  // An incomplete lookup is not evidence that the name is free.
  throw unavailable();
}

export async function listOfficialTemplates(actor: CatalogActor, connectionId: string, cursor: string | null, key?: TemplateKey) {
  assertCatalogManager(actor.role);
  if (cursor !== null && !cursorPattern.test(cursor)) {
    throw new MetaTemplateError(400, "INVALID_CURSOR", "El cursor no es válido. Actualiza la lista.");
  }
  const scope = await resolveScope(getPrisma(), actor, connectionId);
  if (!key) return readPage(scope, cursor);
  const template = await findTemplate(scope, key);
  return { templates: template ? [template] : [], nextCursor: null };
}

export async function createOfficialTemplate(actor: CatalogActor, connectionId: string, raw: unknown): Promise<MetaTemplateSubmission> {
  assertConnectionAdmin(actor.role);
  const input = readTemplateInput(raw);
  let submitted = false;
  try {
    return await getPrisma().$transaction(async tx => {
      // Bind the operation to the connection until Graph replies, including during credential rotation.
      await tx.$queryRaw`SELECT id FROM "whatsapp_connections" WHERE id = ${connectionId} AND "tenantId" = ${actor.tenantId} FOR SHARE`;
      const scope = await resolveScope(tx, actor, connectionId);
      const key = `meta-template:${scope.wabaId}:${input.name}:${input.language}`;
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS acquired
      `;
      if (!lock?.acquired) throw new MetaTemplateError(409, "IN_PROGRESS",
        "Ya hay un intento para este nombre e idioma. Comprueba en Meta antes de volver a enviar.");

      const existing = await findTemplate(scope, input);
      if (existing) return { template: existing, existing: true };
      submitted = true;
      const row = asObject(await templateRequest(scope, new URLSearchParams(), input));
      if (typeof row?.id !== "string" || !metaIdPattern.test(row.id) ||
          typeof row.category !== "string" || !row.category || typeof row.status !== "string" || !row.status) {
        throw uncertain();
      }
      return { template: { ...input, id: row.id, status: row.status, category: row.category }, existing: false };
    }, { maxWait: 4000, timeout: 22000 });
  } catch (error) {
    if (submitted && !(error instanceof MetaTemplateError)) throw uncertain();
    throw error;
  }
}
