import { flowErrorResponse } from "@/lib/flows/http";
import { chatFlowDesigner } from "@/lib/flows/ai-chat";
import { FlowInputError, getApiFlowActor, getFlow } from "@/lib/flows/service";
import { normalizeDiagram } from "@/lib/flows/validation";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await getApiFlowActor(request);
    const { id } = await params;
    const flow = await getFlow(actor, id);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.message !== "string" || !body.message.trim()) {
      throw new FlowInputError("Escribe qué bloque deseas crear o modificar");
    }
    const diagram = normalizeDiagram(body.diagram);
    const history = Array.isArray(body.history)
      ? body.history.slice(-12).flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          if ((row.role !== "user" && row.role !== "assistant") || typeof row.content !== "string") return [];
          return [{
            role: row.role as "user" | "assistant",
            content: row.content.slice(0, 1200),
          }];
        })
      : [];
    const templates = Array.isArray(body.templates)
      ? body.templates.slice(0, 80).flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          if (typeof row.id !== "string" || typeof row.name !== "string") return [];
          return [{
            id: row.id,
            name: row.name.slice(0, 80),
            type: typeof row.type === "string" ? row.type.slice(0, 40) : "MESSAGE",
            content: typeof row.content === "string" ? row.content.slice(0, 1000) : "",
          }];
        })
      : [];
    const result = await chatFlowDesigner({
      productName: flow.productName ?? flow.name,
      message: body.message.slice(0, 2000),
      history,
      diagram,
      templates,
    });
    return Response.json(result);
  } catch (error) {
    return flowErrorResponse(error);
  }
}
