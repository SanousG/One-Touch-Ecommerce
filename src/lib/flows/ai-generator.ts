import "server-only";
import { assertCommercialRuntime } from "../deployment";
import type { AIFlowPlan } from "./types";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

type OpenAIResponse = {
  output_text?: unknown;
  output?: Array<{ content?: Array<{ text?: unknown; content?: unknown }> }>;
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

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function normalizeAIFlowPlan(parsed: unknown): AIFlowPlan | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.intro) || !Array.isArray(record.options)) return null;

  const intro = record.intro.slice(0, 3).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const name = clean(row.name, 80);
    const content = clean(row.content, 4000);
    const type = ["GREETING", "PRODUCT", "MESSAGE"].includes(String(row.type))
      ? String(row.type) as "GREETING" | "PRODUCT" | "MESSAGE"
      : "MESSAGE";
    const media = ["IMAGE", "VIDEO", "NONE"].includes(String(row.media))
      ? String(row.media) as "IMAGE" | "VIDEO" | "NONE"
      : "NONE";
    return name && content ? [{ name, type, content, media }] : [];
  });
  const options = record.options.slice(0, 4).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const label = clean(row.label, 120);
    const templateName = clean(row.templateName, 80);
    const content = clean(row.content, 4000);
    const templateType = row.templateType === "CHECKOUT" ? "CHECKOUT" as const : "MESSAGE" as const;
    const next = row.next === "DECISION" ? "DECISION" as const : "END" as const;
    return label && templateName && content ? [{ label, templateName, templateType, content, next }] : [];
  });
  const fallbackRow = record.fallback && typeof record.fallback === "object"
    ? record.fallback as Record<string, unknown>
    : {};
  const fallback = {
    label: clean(fallbackRow.label, 120),
    templateName: clean(fallbackRow.templateName, 80),
    content: clean(fallbackRow.content, 4000),
  };
  const question = clean(record.question, 300);
  if (!intro.length || options.length < 2 || !question || !fallback.label || !fallback.templateName || !fallback.content) {
    return null;
  }
  return { intro, question, options, fallback };
}

function parsePlan(raw: string): AIFlowPlan | null {
  const candidate = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return normalizeAIFlowPlan(JSON.parse(candidate));
  } catch {
    return null;
  }
}

export async function generateSalesFlowPlan(input: {
  productContext: string;
  objective: string;
  instructions: string;
  tone: string;
  complexity: string;
  allowImage: boolean;
  allowVideo: boolean;
}): Promise<AIFlowPlan> {
  assertCommercialRuntime();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error("OpenAI no está configurado");

  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["intro", "question", "options", "fallback"],
    properties: {
      intro: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "type", "content", "media"],
          properties: {
            name: { type: "string" },
            type: { type: "string", enum: ["GREETING", "PRODUCT", "MESSAGE"] },
            content: { type: "string" },
            media: { type: "string", enum: ["IMAGE", "VIDEO", "NONE"] },
          },
        },
      },
      question: { type: "string" },
      options: {
        type: "array",
        minItems: 2,
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["label", "templateName", "templateType", "content", "next"],
          properties: {
            label: { type: "string" },
            templateName: { type: "string" },
            templateType: { type: "string", enum: ["MESSAGE", "CHECKOUT"] },
            content: { type: "string" },
            next: { type: "string", enum: ["DECISION", "END"] },
          },
        },
      },
      fallback: {
        type: "object",
        additionalProperties: false,
        required: ["label", "templateName", "content"],
        properties: {
          label: { type: "string" },
          templateName: { type: "string" },
          content: { type: "string" },
        },
      },
    },
  };
  let lastError = "OpenAI devolvió un plan no válido";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await fetch(OPENAI_RESPONSES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
        instructions: [
          "Eres un arquitecto de flujos de venta por WhatsApp.",
          "Diseña un flujo breve, natural y orientado a conversión usando únicamente datos reales del producto.",
          "No inventes características, descuentos, métodos de pago, entrega ni garantías.",
          "Los textos deben estar en español y ser apropiados para WhatsApp.",
          "Incluye exactamente una opción CHECKOUT que conduzca a la compra, sin afirmar que el pedido o pago fue confirmado.",
          "Las ramas informativas pueden volver a DECISION; CHECKOUT debe terminar en END.",
          "El fallback debe pedir al cliente que escriba su consulta para que continúe el BOT.",
          `Imagen permitida: ${input.allowImage ? "sí" : "no"}. Video permitido: ${input.allowVideo ? "sí" : "no"}.`,
        ].join("\n\n"),
        input: [
          `Producto real:\n${input.productContext}`,
          `Objetivo indicado por el usuario:\n${input.objective}`,
          input.instructions ? `Condiciones adicionales:\n${input.instructions}` : "",
          `Tono: ${input.tone}. Nivel: ${input.complexity}.`,
        ].filter(Boolean).join("\n\n"),
        text: {
          format: {
            type: "json_schema",
            name: "sales_flow_plan",
            strict: true,
            schema,
          },
        },
        max_output_tokens: 1800,
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) {
      lastError = `OpenAI rechazó la generación (${response.status})`;
      if (response.status < 500 && response.status !== 429) break;
      continue;
    }
    const plan = parsePlan(responseText(await response.json() as OpenAIResponse));
    if (plan && plan.options.some((option) => option.templateType === "CHECKOUT")) return plan;
    lastError = "OpenAI devolvió un plan incompleto";
  }
  throw new Error(lastError);
}
