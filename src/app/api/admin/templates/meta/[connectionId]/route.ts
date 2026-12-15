import { ForbiddenError, UnauthorizedError } from "@/lib/auth/guards";
import { getApiCatalogContext } from "@/lib/catalog/service";
import {
  createOfficialTemplate, listOfficialTemplates, MetaTemplateError, readTemplateKey,
} from "@/lib/whatsapp/meta/official-templates";
import { BodyError, readWebBytes } from "@/lib/whatsapp/meta/security";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ connectionId: string }> };
const headers = { "Cache-Control": "private, no-store" };

function templateErrorResponse(error: unknown) {
  if (error instanceof UnauthorizedError) return Response.json({ error: "Debe iniciar sesión." }, { status: 401, headers });
  if (error instanceof ForbiddenError) return Response.json({ error: "Sin permisos para esta operación." }, { status: 403, headers });
  if (error instanceof MetaTemplateError) {
    return Response.json({ code: error.code, error: error.message }, { status: error.status, headers });
  }
  return Response.json({ error: "No se pudo completar la operación de plantillas Meta." }, { status: 500, headers });
}

export async function GET(request: Request, { params }: Context) {
  try {
    const actor = await getApiCatalogContext(request);
    const { connectionId } = await params;
    const query = new URL(request.url).searchParams;
    const name = query.get("name");
    const language = query.get("language");
    const key = name !== null || language !== null ? readTemplateKey(name, language) : undefined;
    return Response.json(await listOfficialTemplates(actor, connectionId, query.get("after"), key), { headers });
  } catch (error) {
    return templateErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await getApiCatalogContext(request);
    const { connectionId } = await params;
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      throw new MetaTemplateError(415, "INVALID_INPUT", "El contenido debe enviarse en JSON.");
    }
    let input: unknown;
    try {
      input = JSON.parse((await readWebBytes(request, 8192, 2500)).toString("utf8"));
    } catch (error) {
      throw new MetaTemplateError(error instanceof BodyError ? error.status : 400, "INVALID_INPUT", "Solicitud de plantilla inválida.");
    }
    const result = await createOfficialTemplate(actor, connectionId, input);
    return Response.json(result, { status: result.existing ? 200 : 201, headers });
  } catch (error) {
    return templateErrorResponse(error);
  }
}
