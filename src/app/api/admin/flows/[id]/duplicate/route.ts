import { flowErrorResponse } from "@/lib/flows/http";
import { duplicateFlow, getApiFlowActor } from "@/lib/flows/service";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await getApiFlowActor(request);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    return Response.json(
      { flow: await duplicateFlow(actor, id, body ?? {}) },
      { status: 201 },
    );
  } catch (error) {
    return flowErrorResponse(error);
  }
}
