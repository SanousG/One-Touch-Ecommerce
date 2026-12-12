import "server-only";
import { assertCommercialRuntime } from "../deployment";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

type OpenAIResponse = {
  output_text?: unknown;
  output?: Array<{ content?: Array<{ text?: unknown; content?: unknown }> }>;
};

export type AutomaticVoucherReview = {
  passed: boolean;
  confidence: number;
  notes: string;
  detectedAmount: number | null;
  detectedReference: string | null;
};

function responseText(payload: OpenAIResponse): string {
  if (typeof payload.output_text === "string" && payload.output_text.trim()) return payload.output_text.trim();
  for (const output of payload.output ?? []) {
    for (const content of output.content ?? []) {
      const value = typeof content.text === "string" ? content.text : content.content;
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

export async function reviewVoucherAutomatically(input: {
  bytes: Buffer;
  mimeType: string;
  expectedAmount: string;
}): Promise<AutomaticVoucherReview> {
  const mimeType = input.mimeType.split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType) || input.bytes.length < 2_000) {
    return {
      passed: false,
      confidence: 1,
      notes: "El archivo no es una imagen de comprobante válida o está vacío.",
      detectedAmount: null,
      detectedReference: null,
    };
  }

  const fallback: AutomaticVoucherReview = {
    passed: false,
    confidence: 0,
    notes: "No fue posible completar la revisión visual automática. Envía nuevamente una imagen nítida.",
    detectedAmount: null,
    detectedReference: null,
  };
  assertCommercialRuntime();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return fallback;

  try {
    const response = await fetch(OPENAI_RESPONSES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
        instructions: [
          "Analiza una imagen enviada como comprobante de pago.",
          "Esta es una revisión preliminar, no una confirmación bancaria.",
          "passed solo puede ser true si parece un comprobante real, es suficientemente legible y no muestra señales evidentes de ser una imagen ajena al pago.",
          "Para aprobar deben ser identificables: monto, método o entidad de pago, fecha u hora, número de operación o referencia y destinatario. Si falta alguno, passed debe ser false.",
          "Compara el monto visible con el esperado. Si no es visible o es menor al esperado, passed debe ser false.",
          "No inventes monto ni referencia cuando no sean legibles.",
          "Resume el motivo en español sin incluir datos sensibles innecesarios.",
        ].join("\n"),
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: `Monto esperado: S/ ${input.expectedAmount}` },
            { type: "input_image", image_url: `data:${mimeType};base64,${input.bytes.toString("base64")}` },
          ],
        }],
        text: {
          format: {
            type: "json_schema",
            name: "voucher_prevalidation",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["passed", "confidence", "notes", "detectedAmount", "detectedReference"],
              properties: {
                passed: { type: "boolean" },
                confidence: { type: "number", minimum: 0, maximum: 1 },
                notes: { type: "string" },
                detectedAmount: { anyOf: [{ type: "number" }, { type: "null" }] },
                detectedReference: { anyOf: [{ type: "string" }, { type: "null" }] },
              },
            },
          },
        },
        max_output_tokens: 350,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return fallback;
    const parsed = JSON.parse(responseText(await response.json() as OpenAIResponse)) as AutomaticVoucherReview;
    return {
      passed: parsed.passed === true,
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
      notes: typeof parsed.notes === "string" ? parsed.notes.slice(0, 500) : fallback.notes,
      detectedAmount: typeof parsed.detectedAmount === "number" && Number.isFinite(parsed.detectedAmount)
        ? parsed.detectedAmount
        : null,
      detectedReference: typeof parsed.detectedReference === "string"
        ? parsed.detectedReference.trim().slice(0, 80) || null
        : null,
    };
  } catch {
    return fallback;
  }
}
