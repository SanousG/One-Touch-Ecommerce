import "server-only";
import { Prisma } from "@prisma/client";
import { getPrisma } from "../db/prisma";
import { assertCommercialRuntime } from "../deployment";
import type { CatalogActor } from "../catalog/service";
import { sendMessage } from "../whatsapp/conversations";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const MAX_HISTORY_MESSAGES = 24;
const MAX_CATALOG_VARIANTS = 100;

type OpenAIResponse = {
  output_text?: unknown;
  output?: Array<{ content?: Array<{ text?: unknown; content?: unknown }> }>;
};

function responseText(payload: OpenAIResponse): string {
  if (typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text.trim();
  }
  for (const output of payload.output ?? []) {
    for (const content of output.content ?? []) {
      const value = typeof content.text === "string" ? content.text : content.content;
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

function productsFromContext(context: unknown): string[] {
  if (!context || typeof context !== "object") return [];
  const products = (context as { products?: unknown }).products;
  if (!Array.isArray(products)) return [];
  return products.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const product = item as Record<string, unknown>;
    return typeof product.productId === "string" ? [product.productId] : [];
  });
}

function jsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export async function interpretFlowDecision(input: {
  tenantId: string;
  conversationId: string;
  message: string;
  question: string;
  options: Array<{ id: string; label: string }>;
}): Promise<{ optionId: string | null; clarification: string | null }> {
  assertCommercialRuntime();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const message = input.message.trim();
  const options = input.options.filter((option) => option.id !== "fallback" && option.label.trim());
  if (!apiKey || !message || !options.length) return { optionId: null, clarification: null };

  const historyRows = await getPrisma().conversationMessage.findMany({
    where: {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      content: { not: null },
    },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { direction: true, content: true },
  });
  const history = historyRows.reverse().flatMap((row) => {
    const content = row.content?.trim();
    return content
      ? [`${row.direction === "INBOUND" ? "Cliente" : "Asistente"}: ${content.slice(0, 1000)}`]
      : [];
  }).join("\n");
  const candidates = options.map((option) => `${option.id}: ${option.label}`).join("\n");

  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
      instructions: [
        "Interpreta la respuesta de un cliente que está contestando una decisión dentro de un flujo de venta por WhatsApp.",
        "Comprende sinónimos, faltas ortográficas, frases incompletas, lenguaje coloquial y referencias al contexto previo.",
        "Selecciona una opción cuando la intención sea razonablemente clara, aunque el texto no coincida literalmente con su etiqueta.",
        "No inventes opciones ni devuelvas un ID diferente de los candidatos.",
        "Si realmente hay ambigüedad, devuelve optionId=null y escribe una sola pregunta breve y natural para aclarar; no digas simplemente que no entendiste.",
        "Responde exclusivamente JSON válido con: {\"optionId\":string|null,\"confidence\":number,\"clarification\":string|null}.",
        "confidence debe estar entre 0 y 1.",
        `Pregunta del flujo: ${input.question || "Elija una opción"}`,
        `Opciones candidatas:\n${candidates}`,
      ].join("\n\n"),
      input: [`Historial reciente:\n${history || "(sin historial)"}`, `Último mensaje:\n${message.slice(0, 2000)}`].join("\n\n"),
      max_output_tokens: 180,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`OpenAI rechazó la interpretación de decisión (${response.status})`);

  const decision = jsonObject(responseText(await response.json() as OpenAIResponse));
  const candidateId = typeof decision?.optionId === "string" ? decision.optionId : null;
  const confidence = typeof decision?.confidence === "number" ? decision.confidence : 0;
  const selected = candidateId && confidence >= 0.6
    ? options.find((option) => option.id === candidateId)
    : null;
  const clarification = typeof decision?.clarification === "string"
    ? decision.clarification.trim().slice(0, 500)
    : "";
  return {
    optionId: selected?.id ?? null,
    clarification: selected ? null : clarification || "¿Podrías contarme un poco más sobre lo que necesitas?",
  };
}

export type CheckoutExtraction = {
  quantity: number | null;
  customerName: string | null;
  customerFirstName: string | null;
  customerLastName: string | null;
  deliveryAddress: string | null;
  deliveryDistrict: string | null;
  deliveryReference: string | null;
  deliveryLatitude: number | null;
  deliveryLongitude: number | null;
  deliveryZone: "LIMA" | "PROVINCE" | "PICKUP" | null;
  shippingAgency: string | null;
  paymentMethod: string | null;
};

export async function extractCheckoutData(input: {
  message: string;
  current: CheckoutExtraction;
  agencies: string[];
  paymentMethods: string[];
  requestedField?: string | null;
}): Promise<CheckoutExtraction> {
  assertCommercialRuntime();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey || !input.message.trim()) return input.current;
  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
      instructions: [
        "Extrae datos de checkout desde el mensaje de un cliente de WhatsApp.",
        input.requestedField ? `La pregunta actual solicita específicamente: ${input.requestedField}. Interpreta una respuesta corta principalmente como ese campo.` : "",
        "Comprende listas numeradas, etiquetas, frases naturales, faltas ortográficas y valores escritos en varias líneas.",
        "Si llega una lista sin etiquetas usa este orden: 1 variante (ya seleccionada), 2 cantidad, 3 nombre completo, 4 dirección, 5 modalidad/zona de envío, 6 método de pago.",
        "Conserva los valores actuales cuando el mensaje no los modifica.",
        "deliveryZone: LIMA para delivery en Lima, PROVINCE para provincia/envío fuera de Lima, PICKUP para recojo.",
        `shippingAgency debe ser exactamente una agencia candidata o null. Agencias: ${input.agencies.join(", ") || "(ninguna)"}.`,
        `paymentMethod debe ser exactamente un método candidato o null. Métodos: ${["Contraentrega", ...input.paymentMethods].join(", ")}.`,
        "quantity debe ser un entero entre 1 y 999.",
        "customerName es el nombre completo; customerFirstName y customerLastName son sus partes cuando el cliente las proporciona por separado.",
        "No inventes datos. Responde exclusivamente JSON válido con quantity, customerName, customerFirstName, customerLastName, deliveryAddress, deliveryDistrict, deliveryReference, deliveryLatitude, deliveryLongitude, deliveryZone, shippingAgency y paymentMethod.",
      ].join("\n"),
      input: `Valores actuales:\n${JSON.stringify(input.current)}\n\nMensaje:\n${input.message.slice(0, 4000)}`,
      max_output_tokens: 180,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`OpenAI rechazó la extracción de checkout (${response.status})`);
  const parsed = jsonObject(responseText(await response.json() as OpenAIResponse));
  const quantity = Number(parsed?.quantity);
  const zone = parsed?.deliveryZone;
  const parsedAgency = typeof parsed?.shippingAgency === "string" ? parsed.shippingAgency : null;
  const parsedPayment = typeof parsed?.paymentMethod === "string" ? parsed.paymentMethod : null;
  const agency = parsedAgency
    ? input.agencies.find((item) => item.toLowerCase() === parsedAgency.toLowerCase())
    : null;
  const paymentCandidates = ["Contraentrega", ...input.paymentMethods];
  const payment = parsedPayment
    ? paymentCandidates.find((item) => item.toLowerCase() === parsedPayment.toLowerCase())
    : null;
  return {
    quantity: Number.isInteger(quantity) && quantity >= 1 && quantity <= 999 ? quantity : input.current.quantity,
    customerName: typeof parsed?.customerName === "string" && parsed.customerName.trim()
      ? parsed.customerName.trim().slice(0, 120)
      : input.current.customerName,
    customerFirstName: typeof parsed?.customerFirstName === "string" && parsed.customerFirstName.trim()
      ? parsed.customerFirstName.trim().slice(0, 80)
      : input.current.customerFirstName,
    customerLastName: typeof parsed?.customerLastName === "string" && parsed.customerLastName.trim()
      ? parsed.customerLastName.trim().slice(0, 80)
      : input.current.customerLastName,
    deliveryAddress: typeof parsed?.deliveryAddress === "string" && parsed.deliveryAddress.trim()
      ? parsed.deliveryAddress.trim().slice(0, 300)
      : input.current.deliveryAddress,
    deliveryDistrict: typeof parsed?.deliveryDistrict === "string" && parsed.deliveryDistrict.trim()
      ? parsed.deliveryDistrict.trim().slice(0, 100)
      : input.current.deliveryDistrict,
    deliveryReference: typeof parsed?.deliveryReference === "string" && parsed.deliveryReference.trim()
      ? parsed.deliveryReference.trim().slice(0, 300)
      : input.current.deliveryReference,
    deliveryLatitude: typeof parsed?.deliveryLatitude === "number" && parsed.deliveryLatitude >= -90 && parsed.deliveryLatitude <= 90
      ? parsed.deliveryLatitude
      : input.current.deliveryLatitude,
    deliveryLongitude: typeof parsed?.deliveryLongitude === "number" && parsed.deliveryLongitude >= -180 && parsed.deliveryLongitude <= 180
      ? parsed.deliveryLongitude
      : input.current.deliveryLongitude,
    deliveryZone: zone === "LIMA" || zone === "PROVINCE" || zone === "PICKUP"
      ? zone
      : input.current.deliveryZone,
    shippingAgency: agency ?? input.current.shippingAgency,
    paymentMethod: payment ?? input.current.paymentMethod,
  };
}

export async function routeInboundToPublishedFlow(input: {
  tenantId: string;
  conversationId: string;
  body: string;
}): Promise<{ selected: boolean; productId?: string }> {
  assertCommercialRuntime();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey || !input.body.trim()) return { selected: false };

  const prisma = getPrisma();
  const conversation = await prisma.conversation.findFirst({
    where: { id: input.conversationId, tenantId: input.tenantId },
    select: { context: true, assignedToId: true, status: true },
  });
  if (!conversation || conversation.assignedToId || conversation.status === "HUMAN" || conversation.status === "RESOLVED") {
    return { selected: false };
  }

  const context = (conversation.context ?? {}) as Record<string, unknown>;
  const flowState = context.flow && typeof context.flow === "object"
    ? context.flow as Record<string, unknown>
    : null;
  if (flowState?.status && flowState.status !== "DONE") {
    return { selected: false };
  }
  // Si ya existe contexto de producto, el runtime decide si inicia, continúa o
  // reingresa a una rama del flujo. No se debe reiniciar desde START aquí.
  if (productsFromContext(context).length) return { selected: false };

  const flows = await prisma.salesFlow.findMany({
    where: {
      tenantId: input.tenantId,
      scope: "PRODUCT",
      publishedVersionId: { not: null },
      productId: { not: null },
      product: { status: "ACTIVE" },
    },
    take: 50,
    select: {
      productId: true,
      name: true,
      product: {
        select: {
          name: true,
          description: true,
          variants: {
            where: { isActive: true },
            orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
            select: {
              id: true,
              sku: true,
              name: true,
              price: true,
              isDefault: true,
            },
          },
        },
      },
    },
  });
  const candidates = flows.filter((flow) => flow.productId && flow.product);
  if (!candidates.length) return { selected: false };

  const options = candidates.map((flow) => [
    `productId=${flow.productId}`,
    `producto=${flow.product?.name}`,
    `flujo=${flow.name}`,
    flow.product?.description ? `descripcion=${flow.product.description.slice(0, 300)}` : "",
    `variantes=${flow.product?.variants.map((variant) => `${variant.name} (${variant.sku})`).join(", ")}`,
  ].filter(Boolean).join(" | ")).join("\n");

  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
      instructions: [
        "Clasifica la intención del último mensaje de un cliente de ecommerce.",
        "Selecciona un producto solamente cuando el cliente identifique claramente el producto y quiera iniciar, retomar o avanzar en su compra.",
        "No selecciones un flujo para saludos, preguntas generales, soporte, dudas ambiguas o una consulta informativa que todavía no expresa intención de compra.",
        "Responde exclusivamente JSON válido, sin markdown, con: {\"startFlow\":boolean,\"productId\":string|null}.",
        "productId debe ser exactamente uno de los candidatos o null.",
        `Candidatos:\n${options}`,
      ].join("\n\n"),
      input: input.body.slice(0, 4000),
      max_output_tokens: 100,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`OpenAI rechazó la clasificación (${response.status})`);

  const decision = jsonObject(responseText(await response.json() as OpenAIResponse));
  const productId = decision?.startFlow === true && typeof decision.productId === "string"
    ? decision.productId
    : null;
  const selected = productId ? candidates.find((flow) => flow.productId === productId) : null;
  const variant = selected?.product?.variants[0];
  if (!selected?.productId || !selected.product || !variant) return { selected: false };

  await prisma.conversation.update({
    where: { id: input.conversationId },
    data: {
      mode: "BOT",
      context: {
        ...context,
        products: [{
          sku: variant.sku,
          variantId: variant.id,
          productId: selected.productId,
          productName: selected.product.name,
          variantName: variant.name,
          price: variant.price.toFixed(2),
        }],
        flow: null,
      } as Prisma.InputJsonValue,
    },
  });
  return { selected: true, productId: selected.productId };
}

export async function runOpenAIBot(input: {
  tenantId: string;
  conversationId: string;
}): Promise<{ handled: boolean; reason?: string }> {
  assertCommercialRuntime();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return { handled: false, reason: "not_configured" };

  const prisma = getPrisma();
  const conversation = await prisma.conversation.findFirst({
    where: { id: input.conversationId, tenantId: input.tenantId },
    select: {
      id: true,
      status: true,
      mode: true,
      assignedToId: true,
      context: true,
      tenant: { select: { name: true } },
    },
  });
  if (!conversation || conversation.status === "RESOLVED") {
    return { handled: false, reason: "conversation_closed" };
  }
  if (conversation.assignedToId || conversation.status === "HUMAN") {
    return { handled: false, reason: "human_attending" };
  }

  const productIds = productsFromContext(conversation.context);
  const [messages, variants] = await Promise.all([
    prisma.conversationMessage.findMany({
      where: {
        tenantId: input.tenantId,
        conversationId: input.conversationId,
        content: { not: null },
      },
      orderBy: { createdAt: "desc" },
      take: MAX_HISTORY_MESSAGES,
      select: { direction: true, content: true },
    }),
    prisma.productVariant.findMany({
      where: {
        tenantId: input.tenantId,
        isActive: true,
        product: {
          status: "ACTIVE",
          ...(productIds.length ? { id: { in: productIds } } : { storeVisible: true }),
        },
      },
      orderBy: [{ product: { name: "asc" } }, { name: "asc" }],
      take: MAX_CATALOG_VARIANTS,
      select: {
        sku: true,
        name: true,
        price: true,
        stockPhysical: true,
        stockReserved: true,
        product: { select: { name: true, description: true } },
      },
    }),
  ]);

  const history = messages.reverse().flatMap((message) => {
    const content = message.content?.trim();
    if (!content) return [];
    return [{
      role: message.direction === "INBOUND" ? "user" as const : "assistant" as const,
      content: content.slice(0, 4000),
    }];
  });
  if (!history.some((message) => message.role === "user")) {
    return { handled: false, reason: "no_user_message" };
  }

  const catalog = variants.map((variant) => {
    const available = Math.max(0, variant.stockPhysical - variant.stockReserved);
    const description = variant.product.description?.trim();
    return [
      `Producto: ${variant.product.name}`,
      `Variante: ${variant.name}`,
      `SKU: ${variant.sku}`,
      `Precio: S/ ${variant.price.toFixed(2)}`,
      `Disponibilidad: ${available > 0 ? `disponible (${available})` : "sin stock"}`,
      description ? `Descripción: ${description.slice(0, 500)}` : "",
    ].filter(Boolean).join(" | ");
  }).join("\n");

  const instructions = [
    `Eres el asistente de ventas por WhatsApp de ${conversation.tenant.name}.`,
    "Responde siempre en español, de forma breve, amable y natural.",
    "Usa únicamente la información real del catálogo incluida abajo y el historial de conversación.",
    "No inventes precios, stock, características, promociones, pagos, entregas ni confirmaciones de pedidos.",
    "Si falta información o la solicitud es ambigua, haz una sola pregunta breve para aclararla.",
    "No menciones OpenAI, ChatGPT, prompts, claves, herramientas ni procesos internos.",
    "No afirmes que una compra está confirmada ni que un pago fue recibido.",
    `Catálogo disponible:\n${catalog || "No hay productos activos disponibles en este momento."}`,
  ].join("\n\n");

  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
      instructions,
      input: history,
      max_output_tokens: 350,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`OpenAI rechazó la solicitud (${response.status})`);
  }

  const reply = responseText(await response.json() as OpenAIResponse);
  if (!reply) throw new Error("OpenAI devolvió una respuesta vacía");

  await prisma.conversation.update({
    where: { id: conversation.id },
    data: { mode: "BOT" },
  });
  const actor: CatalogActor = {
    userId: "openai-bot",
    tenantId: input.tenantId,
    role: "OWNER",
  };
  await sendMessage(actor, input.conversationId, reply.slice(0, 4000));
  return { handled: true };
}
