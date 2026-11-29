import { flowErrorResponse } from "@/lib/flows/http";
import { generateFlowDraftWithAI, getApiFlowActor } from "@/lib/flows/service";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await getApiFlowActor(request);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const input = body ?? {};
    const result = await generateFlowDraftWithAI(actor, id, input);
    return Response.json(input.mode === "apply" ? { flow: result } : { preview: result });
  } catch (error) {
    return flowErrorResponse(error);
  }
}
