import "server-only";
import { Prisma } from "@prisma/client";
import { getPrisma } from "../db/prisma";
import type { CatalogActor } from "../catalog/service";
import { createOrder, submitVoucherForAutomaticReview } from "../commerce/service";
import type { CheckoutExtraction } from "../ai/openai-bot";
import { getTenantCheckoutSettings } from "../tenants/checkout-settings";
import { sendMessage, sendTemplateMessage } from "../whatsapp/conversations";
import { readWhatsappImage } from "../whatsapp/media-storage";
import { getPublishedFlowById, getPublishedFlowForProduct, type PublishedFlowRuntime } from "./service";
import type { CheckoutPrompt, FlowDiagramDTO, FlowNodeDTO, FlowOption } from "./types";

type FlowFrame = { flowId: string; versionId: string; nodeId: string; templateIndex?: number };
type CheckoutState = {
  nodeId: string;
  idempotencyKey: string;
  variantId: string;
  variantName: string;
  productName: string;
  phone: string;
  agencies: string[];
  paymentMethods: string[];
  codPolicy: "IMMEDIATE" | "OPTIONAL" | "REQUIRED";
  codAdvanceType: "FIXED" | "PERCENTAGE";
  codAdvanceValue: string;
  provisionalReservationMinutes: number;
  advanceRequired?: string;
  orderId?: string;
  orderNumber?: number;
  pendingField?: string;
  blockFields?: string[];
  activePrompts?: CheckoutPrompt[];
  customData?: Record<string, { label: string; value: string }>;
  data: CheckoutExtraction;
};
type FlowState = {
  flowId: string;
  versionId: string;
  productId: string | null;
  frames: FlowFrame[];
  status: "ACTIVE" | "WAITING_DECISION" | "WAITING_CHECKOUT" | "WAITING_CONFIRMATION" | "WAITING_MODIFICATION" | "WAITING_PAYMENT" | "PAYMENT_UNDER_REVIEW" | "DONE";
  checkout?: CheckoutState;
  pendingPayment?: CheckoutState;
};

type EngineInput = {
  tenantId: string;
  connectionId: string;
  conversationId: string;
  body: string;
  location?: { latitude: number; longitude: number; name: string | null; address: string | null };
};

const MAX_STEPS = 50;
const DECISION_SEND_ATTEMPTS = 3;

function wait(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function sendDecisionMessage(actor: CatalogActor, conversationId: string, content: string) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= DECISION_SEND_ATTEMPTS; attempt += 1) {
    try {
      await sendMessage(actor, conversationId, content);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < DECISION_SEND_ATTEMPTS) await wait(attempt * 400);
    }
  }
  throw lastError;
}

function isTransactionStartTimeout(error: unknown) {
  return error instanceof Error && error.message.includes("Unable to start a transaction");
}

async function sendFlowTemplate(
  actor: CatalogActor,
  conversationId: string,
  templateId: string,
) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await sendTemplateMessage(actor, conversationId, templateId);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransactionStartTimeout(error) || attempt === 3) break;
      await wait(attempt * 500);
    }
  }
  throw lastError;
}

function checkoutMissing(data: CheckoutExtraction, checkout: CheckoutState): string[] {
  const missing: string[] = [];
  if (!data.quantity) missing.push("cantidad");
  if (!data.customerName && !data.customerFirstName) missing.push("nombre");
  if (!data.deliveryZone) missing.push("modalidad de envío: Lima, provincia o recojo");
  if (data.deliveryZone !== "PICKUP" && !data.deliveryAddress) missing.push("dirección de envío");
  if (data.deliveryZone === "PROVINCE" && !data.shippingAgency) {
    missing.push(`agencia de envío: ${checkout.agencies.join(", ") || "no hay agencias configuradas"}`);
  }
  if (!data.paymentMethod) {
    missing.push(`método de pago: ${paymentChoices(checkout).join(", ")}`);
  }
  return missing;
}

function nextCheckoutField(data: CheckoutExtraction): string | null {
  if (!data.quantity) return "cantidad";
  if (!data.customerName && !data.customerFirstName) return "nombre";
  if (!data.deliveryZone) return "modalidad";
  if (data.deliveryZone !== "PICKUP" && !data.deliveryAddress) return "direccion";
  if (data.deliveryZone === "PROVINCE" && !data.shippingAgency) return "agencia";
  if (!data.paymentMethod) return "pago";
  return null;
}

function checkoutQuestion(field: string, checkout: CheckoutState): string {
  const customPrompt = checkout.activePrompts?.find((prompt) => `custom:${prompt.id}` === field);
  if (customPrompt) return customPrompt.question;
  const configuredPrompt = checkout.activePrompts?.find((prompt) => normalizedCheckoutField(prompt.systemField ?? "") === field);
  if (configuredPrompt) return configuredPrompt.question;
  if (field === "cantidad") return `¿Cuántas unidades de ${checkout.productName} deseas comprar?`;
  if (field === "nombre") return "¿Cuál es tu nombre?";
  if (field === "apellido") return "¿Cuál es tu apellido?";
  if (field === "modalidad") return "¿La entrega será delivery en Lima, envío a provincia o recojo?";
  if (field === "direccion") return checkout.data.deliveryZone === "PROVINCE"
    ? "¿Cuál es la dirección de destino en provincia?"
    : "¿Cuál es la dirección del delivery en Lima?";
  if (field === "distrito") return "¿En qué distrito será la entrega?";
  if (field === "referencia") return "¿Qué referencia podemos usar para ubicar la dirección?";
  if (field === "ubicacion") return "Comparte tu ubicación actual usando el botón de ubicación de WhatsApp.";
  if (field === "agencia") return checkout.agencies.length
    ? `¿Qué agencia prefieres: ${checkout.agencies.join(", ")}?`
    : "No hay agencias configuradas para provincia. ¿Prefieres delivery en Lima o recojo?";
  if (field === "pago") return `¿Cómo deseas pagar: ${paymentChoices(checkout).join(", ")}?`;
  return "Indícame el dato solicitado para continuar.";
}

function checkoutFieldComplete(field: string, checkout: CheckoutState): boolean {
  if (field.startsWith("custom:")) return Boolean(checkout.customData?.[field.slice(7)]?.value);
  if (field === "cantidad") return Boolean(checkout.data.quantity);
  if (field === "nombre") return Boolean(checkout.data.customerName || checkout.data.customerFirstName);
  if (field === "apellido") return Boolean(checkout.data.customerLastName);
  if (field === "modalidad") return Boolean(checkout.data.deliveryZone);
  if (field === "direccion") return checkout.data.deliveryZone === "PICKUP" || Boolean(checkout.data.deliveryAddress);
  if (field === "distrito") return checkout.data.deliveryZone === "PICKUP" || Boolean(checkout.data.deliveryDistrict);
  if (field === "referencia") return checkout.data.deliveryZone === "PICKUP" || Boolean(checkout.data.deliveryReference);
  if (field === "ubicacion") return checkout.data.deliveryZone === "PICKUP"
    || (checkout.data.deliveryLatitude !== null && checkout.data.deliveryLongitude !== null);
  if (field === "agencia") return checkout.data.deliveryZone !== "PROVINCE" || Boolean(checkout.data.shippingAgency);
  if (field === "pago") return Boolean(checkout.data.paymentMethod);
  return true;
}

function normalizedCheckoutField(field: string) {
  return field === "entrega" ? "direccion" : field;
}

function paymentChoices(checkout: CheckoutState): string[] {
  const cod = checkout.codPolicy === "OPTIONAL"
    ? ["Contraentrega sin adelanto", "Contraentrega con adelanto"]
    : checkout.codPolicy === "REQUIRED"
      ? ["Contraentrega con adelanto"]
      : ["Contraentrega"];
  return [...cod, ...checkout.paymentMethods];
}

function nextFieldInBlock(checkout: CheckoutState, after?: string): string | null {
  const fields = checkout.activePrompts?.length
    ? checkout.activePrompts.map((prompt) =>
        prompt.systemField ? normalizedCheckoutField(prompt.systemField) : `custom:${prompt.id}`
      )
    : (checkout.blockFields ?? []).map(normalizedCheckoutField);
  const start = after ? Math.max(0, fields.indexOf(after) + 1) : 0;
  for (let index = start; index < fields.length; index += 1) {
    const field = fields[index];
    if (
      (field === "direccion" && checkout.data.deliveryZone === "PICKUP") ||
      (["distrito", "referencia", "ubicacion"].includes(field) && checkout.data.deliveryZone === "PICKUP") ||
      (field === "agencia" && checkout.data.deliveryZone !== "PROVINCE")
    ) continue;
    if (!checkoutFieldComplete(field, checkout)) return field;
  }
  return null;
}

async function checkoutSummary(tenantId: string, checkout: CheckoutState) {
  const variant = await getPrisma().productVariant.findFirst({
    where: { id: checkout.variantId, tenantId, isActive: true },
    select: { price: true, stockPhysical: true, stockReserved: true },
  });
  if (!variant) throw new Error("La variante seleccionada ya no está disponible");
  const quantity = checkout.data.quantity ?? 0;
  const available = variant.stockPhysical - variant.stockReserved;
  if (available < quantity) throw new Error(`Solo quedan ${Math.max(0, available)} unidades disponibles`);
  const subtotalDecimal = variant.price.mul(quantity);
  const subtotal = subtotalDecimal.toFixed(2);
  const delivery = checkout.data.deliveryZone === "PICKUP"
    ? "Recojo"
    : checkout.data.deliveryZone === "PROVINCE" ? "Envío a provincia" : "Envío en Lima";
  const normalizedPayment = normalizedText(checkout.data.paymentMethod ?? "");
  const isCod = normalizedPayment.startsWith("contraentrega");
  const codWithAdvance = checkout.codPolicy === "REQUIRED"
    || (checkout.codPolicy === "OPTIONAL" && normalizedPayment.includes("con adelanto"));
  const configuredAdvance = new Prisma.Decimal(checkout.codAdvanceValue);
  const advance = isCod && codWithAdvance
    ? (checkout.codAdvanceType === "PERCENTAGE"
        ? subtotalDecimal.mul(configuredAdvance).div(100)
        : configuredAdvance)
    : isCod ? new Prisma.Decimal(0) : subtotalDecimal;
  checkout.advanceRequired = (advance.gt(subtotalDecimal) ? subtotalDecimal : advance).toFixed(2);
  return [
    "Resumen de tu pedido:",
    `• Producto: ${checkout.productName}`,
    `• Variante: ${checkout.variantName}`,
    `• Cantidad: ${quantity}`,
    `• Cliente: ${checkout.data.customerFirstName
      ? [checkout.data.customerFirstName, checkout.data.customerLastName].filter(Boolean).join(" ")
      : checkout.data.customerName}`,
    `• Entrega: ${delivery}`,
    ...(checkout.data.deliveryZone === "PICKUP" ? [] : [`• Dirección: ${checkout.data.deliveryAddress}`]),
    ...(checkout.data.deliveryDistrict ? [`• Distrito: ${checkout.data.deliveryDistrict}`] : []),
    ...(checkout.data.deliveryReference ? [`• Referencia: ${checkout.data.deliveryReference}`] : []),
    ...(checkout.data.deliveryLatitude !== null && checkout.data.deliveryLongitude !== null
      ? [`• Ubicación: ${checkout.data.deliveryLatitude}, ${checkout.data.deliveryLongitude}`]
      : []),
    ...(checkout.data.deliveryZone === "PROVINCE" ? [`• Agencia: ${checkout.data.shippingAgency}`] : []),
    `• Pago: ${checkout.data.paymentMethod}`,
    ...Object.values(checkout.customData ?? {}).map((item) => `• ${item.label}: ${item.value}`),
    `• Subtotal: S/ ${subtotal}`,
    ...(new Prisma.Decimal(checkout.advanceRequired).gt(0)
      ? [`• Pago requerido para validar: S/ ${checkout.advanceRequired}`]
      : ["• No requiere adelanto"]),
    ...(checkout.data.deliveryZone === "PICKUP" ? [] : ["• Envío: por confirmar"]),
    "",
    `Responde CONFIRMAR para crear el pedido${new Prisma.Decimal(checkout.advanceRequired).gt(0) ? " y enviar tu comprobante" : ""}, MODIFICAR para corregir datos o CANCELAR.`,
  ].join("\n");
}

async function confirmationIntent(
  input: EngineInput,
): Promise<"confirm" | "modify" | "cancel" | null> {
  const text = normalizedText(input.body);
  if (/^(confirmar|confirmo|si|sí|acepto|correcto|crear pedido)$/.test(text)) return "confirm";
  if (/^(modificar|cambiar|corregir|editar)$/.test(text)) return "modify";
  if (/^(cancelar|cancelo|no|salir)$/.test(text)) return "cancel";
  try {
    const { interpretFlowDecision } = await import("../ai/openai-bot");
    const result = await interpretFlowDecision({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      message: input.body,
      question: "¿El cliente confirma, modifica o cancela el pedido?",
      options: [
        { id: "confirm", label: "Confirmar y crear el pedido" },
        { id: "modify", label: "Modificar los datos" },
        { id: "cancel", label: "Cancelar el checkout" },
      ],
    });
    return result.optionId === "confirm" || result.optionId === "modify" || result.optionId === "cancel"
      ? result.optionId
      : null;
  } catch {
    return null;
  }
}

async function advanceAfterCheckout(input: EngineInput, state: FlowState, checkout: CheckoutState) {
  const frame = state.frames[state.frames.length - 1];
  const runtime = frame ? await getPublishedFlowById(input.tenantId, frame.flowId) : null;
  const node = runtime?.diagram.nodes.find((item) => item.id === checkout.nodeId);
  const target = runtime && node ? nextNode(runtime.diagram, node.id) : null;
  if (frame && target) frame.nodeId = target.id;
  else state.frames = [];
  state.checkout = undefined;
  state.status = state.frames.length ? "ACTIVE" : "DONE";
}

function nextNode(diagram: FlowDiagramDTO, nodeId: string, handle?: string): FlowNodeDTO | null {
  const edge = diagram.edges.find(
    (item) => item.source === nodeId && (handle === undefined || item.sourceHandle === handle),
  );
  return edge ? diagram.nodes.find((node) => node.id === edge.target) ?? null : null;
}

function normalizedText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchOption(options: FlowOption[], body: string): string | null {
  const text = normalizedText(body);
  const selectable = options.filter((option) => option.id !== "fallback");
  const numeric = Number(text);
  if (Number.isInteger(numeric)) {
    return numeric >= 1 && numeric <= selectable.length
      ? selectable[numeric - 1].id
      : "fallback";
  }
  for (const option of options) {
    if (option.id === "fallback") continue;
    const label = normalizedText(option.label);
    if (label && (text === label || text.includes(label))) return option.id;
  }
  return null;
}

async function resumeCompletedFlowFromIntent(
  input: EngineInput,
  state: FlowState,
): Promise<FlowState | null> {
  const runtime = await getPublishedFlowById(input.tenantId, state.flowId);
  if (!runtime) return null;
  const decisions = runtime.diagram.nodes.filter((node) => node.type === "DECISION");
  const candidates = decisions.flatMap((node) =>
    node.config.options
      .filter((option) => option.id !== "fallback")
      .map((option) => ({
        id: `${node.id}::${option.id}`,
        label: `${node.config.question || "Decisión"} → ${option.label}`,
      })),
  );
  if (!candidates.length) return null;

  try {
    const { interpretFlowDecision } = await import("../ai/openai-bot");
    const interpretation = await interpretFlowDecision({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      message: input.body,
      question: "¿A qué bloque del flujo de venta corresponde la intención actual del cliente?",
      options: candidates,
    });
    if (!interpretation.optionId) return null;
    const [nodeId, optionId] = interpretation.optionId.split("::");
    const decision = decisions.find((node) => node.id === nodeId);
    const target = decision ? nextNode(runtime.diagram, decision.id, optionId) : null;
    if (!target) return null;
    return {
      ...state,
      versionId: runtime.versionId,
      frames: [{ flowId: runtime.flowId, versionId: runtime.versionId, nodeId: target.id }],
      status: "ACTIVE",
    };
  } catch (error) {
    console.error(
      "[flow-engine] IA no pudo reingresar al flujo:",
      error instanceof Error ? error.message.slice(0, 160) : "error",
    );
    return null;
  }
}

async function saveState(input: EngineInput, state: FlowState | null) {
  const row = await getPrisma().conversation.findFirst({
    where: { id: input.conversationId, tenantId: input.tenantId },
    select: { context: true },
  });
  if (!row) return;
  const context = (row.context ?? {}) as Record<string, unknown>;
  await getPrisma().conversation.update({
    where: { id: input.conversationId },
    data: {
      context: { ...context, flow: state } as Prisma.InputJsonValue,
      ...(state ? { mode: "BOT" } : {}),
    },
  });
}

/**
 * Ejecuta el flujo publicado de un producto para un mensaje entrante.
 * Los mensajes se encolan en OutboundMessage; el worker Wasender los entrega.
 */
export async function runFlowEngine(input: EngineInput): Promise<{ handled: boolean; steps: number; waitingDecision: boolean }> {
  const conversation = await getPrisma().conversation.findFirst({
    where: { id: input.conversationId, tenantId: input.tenantId },
    select: { status: true, context: true },
  });
  if (!conversation || conversation.status === "RESOLVED") {
    return { handled: false, steps: 0, waitingDecision: false };
  }

  const context = (conversation.context ?? {}) as Record<string, unknown>;
  const products = Array.isArray(context.products)
    ? (context.products as Array<{
        productId?: string;
        variantId?: string;
        productName?: string;
        variantName?: string;
      }>)
    : [];
  const existing = context.flow as FlowState | undefined;

  const actor: CatalogActor = { userId: "flow-engine", tenantId: input.tenantId, role: "OWNER" };
  let state: FlowState | null = existing ?? null;
  let steps = 0;
  console.info("[flow-engine] message recibido", { conversationId: input.conversationId, productId: products[0]?.productId ?? null, state: state?.status ?? "none" });

  if (state?.status === "DONE") {
    state = await resumeCompletedFlowFromIntent(input, state);
    if (!state) return { handled: false, steps: 0, waitingDecision: false };
    console.info("[flow-engine] reingreso semántico al flujo", {
      conversationId: input.conversationId,
      nodeId: state.frames[0]?.nodeId,
    });
  }

  if (!state) {
    const productId = products[0]?.productId ?? null;
    if (!productId) return { handled: false, steps: 0, waitingDecision: false };
    const runtime = await getPublishedFlowForProduct(input.tenantId, productId);
    if (!runtime) return { handled: false, steps: 0, waitingDecision: false };
    state = {
      flowId: runtime.flowId,
      versionId: runtime.versionId,
      productId,
      frames: [{ flowId: runtime.flowId, versionId: runtime.versionId, nodeId: "start" }],
      status: "ACTIVE",
    };
    console.info("[flow-engine] flujo iniciado", runtime.flowId);
    await getPrisma().conversationEvent.create({
      data: {
        tenantId: input.tenantId,
        conversationId: input.conversationId,
        type: "MODE_CHANGED",
        description: "Flujo automático iniciado",
        actorId: "flow-engine",
      },
    });
  } else if (state.status === "WAITING_DECISION") {
    const frame = state.frames[state.frames.length - 1];
    if (frame) {
      const runtime = await getPublishedFlowById(input.tenantId, frame.flowId);
      const node = runtime?.diagram.nodes.find((item) => item.id === frame.nodeId);
      if (runtime && node?.type === "DECISION") {
        let handle = matchOption(node.config.options, input.body);
        if (!handle) {
          try {
            const { interpretFlowDecision } = await import("../ai/openai-bot");
            const interpretation = await interpretFlowDecision({
              tenantId: input.tenantId,
              conversationId: input.conversationId,
              message: input.body,
              question: node.config.question,
              options: node.config.options,
            });
            handle = interpretation.optionId;
            if (!handle && interpretation.clarification) {
              await sendMessage(actor, input.conversationId, interpretation.clarification);
              await saveState(input, state);
              return { handled: true, steps: 0, waitingDecision: true };
            }
          } catch (error) {
            console.error(
              "[flow-engine] IA no pudo interpretar la decisión:",
              error instanceof Error ? error.message.slice(0, 160) : "error",
            );
          }
        }
        handle ??= "fallback";
        const target = nextNode(runtime.diagram, node.id, handle);
        frame.nodeId = target?.id ?? node.id;
        state.status = "ACTIVE";
      } else {
        state.status = "ACTIVE";
      }
    }
  } else if (state.status === "WAITING_CHECKOUT" || state.status === "WAITING_MODIFICATION") {
    const checkout = state.checkout;
    if (!checkout) {
      state.status = "ACTIVE";
    } else {
      try {
        if (checkout.pendingField === "ubicacion" && input.location) {
          checkout.data.deliveryLatitude = input.location.latitude;
          checkout.data.deliveryLongitude = input.location.longitude;
          checkout.data.deliveryAddress ||= input.location.address;
        }
        if (checkout.pendingField?.startsWith("custom:")) {
          const customId = checkout.pendingField.slice(7);
          const prompt = checkout.activePrompts?.find((item) => item.id === customId);
          const value = input.body.trim().slice(0, 600);
          if (prompt && value) {
            checkout.customData ??= {};
            checkout.customData[customId] = { label: prompt.label, value };
          }
        } else if (checkout.pendingField !== "ubicacion" || !input.location) {
          const { extractCheckoutData } = await import("../ai/openai-bot");
          checkout.data = await extractCheckoutData({
            message: input.body,
            current: checkout.data,
            agencies: checkout.agencies,
            paymentMethods: paymentChoices(checkout),
            requestedField: checkout.pendingField,
          });
        }
        if (checkout.data.deliveryZone === "PROVINCE" && checkout.agencies.length === 0) {
          checkout.data.deliveryZone = null;
          checkout.data.shippingAgency = null;
          checkout.pendingField = "modalidad";
          await sendMessage(actor, input.conversationId, "Aún no hay agencias configuradas para provincia. ¿Prefieres delivery en Lima o recojo?");
          state.status = "WAITING_CHECKOUT";
          await saveState(input, state);
          return { handled: true, steps: 0, waitingDecision: false };
        }
        if (state.status === "WAITING_CHECKOUT" && checkout.pendingField) {
          if (!checkoutFieldComplete(checkout.pendingField, checkout)) {
            await sendMessage(actor, input.conversationId, checkoutQuestion(checkout.pendingField, checkout));
            await saveState(input, state);
            return { handled: true, steps: 0, waitingDecision: false };
          }
          const nextField = nextFieldInBlock(checkout, checkout.pendingField);
          if (nextField) {
            checkout.pendingField = nextField;
            await sendMessage(actor, input.conversationId, checkoutQuestion(nextField, checkout));
            await saveState(input, state);
            return { handled: true, steps: 0, waitingDecision: false };
          }
          checkout.pendingField = undefined;
          checkout.blockFields = undefined;
          checkout.activePrompts = undefined;
          const frame = state.frames[state.frames.length - 1];
          const runtime = frame ? await getPublishedFlowById(input.tenantId, frame.flowId) : null;
          const node = runtime?.diagram.nodes.find((item) => item.id === frame?.nodeId);
          const target = runtime && node ? nextNode(runtime.diagram, node.id) : null;
          if (!frame || !target) state.status = "DONE";
          else {
            frame.nodeId = target.id;
            state.status = "ACTIVE";
          }
        } else {
          const missing = checkoutMissing(checkout.data, checkout);
          const nextField = nextCheckoutField(checkout.data);
          if (missing.length && nextField) {
            checkout.pendingField = nextField;
            await sendMessage(actor, input.conversationId, checkoutQuestion(nextField, checkout));
            state.status = "WAITING_MODIFICATION";
            await saveState(input, state);
            return { handled: true, steps: 0, waitingDecision: false };
          }
          checkout.pendingField = undefined;
          await sendMessage(actor, input.conversationId, await checkoutSummary(input.tenantId, checkout));
          state.status = "WAITING_CONFIRMATION";
          await saveState(input, state);
          return { handled: true, steps: 0, waitingDecision: false };
        }
      } catch (error) {
        await sendMessage(actor, input.conversationId, `No pude validar el pedido: ${error instanceof Error ? error.message : "revise los datos"}.`);
        await saveState(input, state);
        return { handled: true, steps: 0, waitingDecision: false };
      }
    }
  } else if (state.status === "WAITING_CONFIRMATION") {
    const checkout = state.checkout;
    const intent = await confirmationIntent(input);
    if (!checkout || !intent) {
      await sendMessage(actor, input.conversationId, "Responde CONFIRMAR, MODIFICAR o CANCELAR.");
      await saveState(input, state);
      return { handled: true, steps: 0, waitingDecision: false };
    }
    if (intent === "modify") {
      state.status = "WAITING_MODIFICATION";
      await sendMessage(actor, input.conversationId, "Indícame los datos que deseas corregir.");
      await saveState(input, state);
      return { handled: true, steps: 0, waitingDecision: false };
    }
    if (intent === "cancel") {
      state.status = "DONE";
      state.checkout = undefined;
      await sendMessage(actor, input.conversationId, "Checkout cancelado. Puedes seguir consultándome cuando quieras.");
      await saveState(input, state);
      return { handled: true, steps: 0, waitingDecision: false };
    }
    try {
      const normalizedPayment = normalizedText(checkout.data.paymentMethod ?? "");
      const isCod = normalizedPayment.startsWith("contraentrega");
      const requiresAdvance = new Prisma.Decimal(checkout.advanceRequired ?? 0).gt(0);
      const customerName = checkout.data.customerFirstName
        ? [checkout.data.customerFirstName, checkout.data.customerLastName].filter(Boolean).join(" ").trim()
        : checkout.data.customerName!;
      const order = await createOrder(
        actor,
        {
          customerName,
          customerFirstName: checkout.data.customerFirstName,
          customerLastName: checkout.data.customerLastName,
          customerPhone: checkout.phone,
          deliveryMode: checkout.data.deliveryZone === "PICKUP" ? "PICKUP" : "LOCAL",
          deliveryAddress: checkout.data.deliveryZone === "PICKUP" ? null : checkout.data.deliveryAddress,
          deliveryDistrict: checkout.data.deliveryDistrict,
          deliveryReference: checkout.data.deliveryReference,
          deliveryLatitude: checkout.data.deliveryLatitude,
          deliveryLongitude: checkout.data.deliveryLongitude,
          shippingCost: 0,
          shippingKnown: checkout.data.deliveryZone === "PICKUP",
          paymentMethod: isCod ? "CASH_ON_DELIVERY" : "TRANSFER",
          requiresAdvance,
          advanceRequired: requiresAdvance ? checkout.advanceRequired! : undefined,
          notes: [
            checkout.data.deliveryZone === "PROVINCE"
              ? `Envío a provincia por ${checkout.data.shippingAgency}; costo por confirmar. Pago elegido: ${checkout.data.paymentMethod}.`
              : `Pago elegido: ${checkout.data.paymentMethod}.`,
            ...Object.values(checkout.customData ?? {}).map((item) => `${item.label}: ${item.value}.`),
          ].join("\n"),
          items: [{ variantId: checkout.variantId, quantity: checkout.data.quantity! }],
        },
        checkout.idempotencyKey,
        {
          conversationId: input.conversationId,
          origin: "CHATBOT",
          reserveStock: isCod && !requiresAdvance && checkout.codPolicy === "IMMEDIATE",
        },
      );
      checkout.orderId = order.id;
      checkout.orderNumber = order.orderNumber;
      await sendMessage(
        actor,
        input.conversationId,
        requiresAdvance
          ? `Pedido #${order.orderNumber} creado. Envía el comprobante para realizar la revisión preliminar y reservar stock.`
          : checkout.codPolicy === "IMMEDIATE" && isCod
            ? `Pedido #${order.orderNumber} confirmado. El stock quedó reservado para pago contraentrega.`
            : `Pedido #${order.orderNumber} registrado sin adelanto. El stock no está garantizado hasta su preparación.`,
      );
      const frame = state.frames[state.frames.length - 1];
      const runtime = frame ? await getPublishedFlowById(input.tenantId, frame.flowId) : null;
      const node = runtime?.diagram.nodes.find((item) => item.id === frame?.nodeId);
      const target = runtime && node ? nextNode(runtime.diagram, node.id) : null;
      if (frame && target) {
        frame.nodeId = target.id;
        state.status = "ACTIVE";
      } else {
        state.status = requiresAdvance ? "WAITING_PAYMENT" : "DONE";
        if (!requiresAdvance) state.checkout = undefined;
      }
    } catch (error) {
      await sendMessage(actor, input.conversationId, `No se pudo crear el pedido: ${error instanceof Error ? error.message : "error de validación"}.`);
      await saveState(input, state);
      return { handled: true, steps: 0, waitingDecision: false };
    }
  } else if (state.status === "WAITING_PAYMENT") {
    const checkout = state.checkout;
    if (!checkout?.orderId || !checkout.advanceRequired) {
      state.status = "DONE";
    } else {
      const latest = await getPrisma().conversationMessage.findFirst({
        where: {
          tenantId: input.tenantId,
          conversationId: input.conversationId,
          direction: "INBOUND",
        },
        orderBy: { createdAt: "desc" },
        select: { kind: true, media: true, externalId: true },
      });
      const media = latest?.media && typeof latest.media === "object"
        ? latest.media as Record<string, unknown>
        : null;
      const storageKey = typeof media?.path === "string" ? media.path : null;
      if (latest?.kind !== "IMAGE" || !storageKey) {
        await sendMessage(actor, input.conversationId, "Envía una foto legible del comprobante para continuar.");
        await saveState(input, state);
        return { handled: true, steps: 0, waitingDecision: false };
      }
      const stored = await readWhatsappImage(storageKey);
      if (!stored) {
        await sendMessage(actor, input.conversationId, "No pude leer la imagen. Intenta enviar nuevamente el comprobante.");
        return { handled: true, steps: 0, waitingDecision: false };
      }
      const review = await submitVoucherForAutomaticReview(
        actor,
        checkout.orderId,
        {
          storageKey,
          fileName: `comprobante-${latest.externalId ?? Date.now()}.jpg`,
          mimeType: stored.mimeType,
          sizeBytes: stored.bytes.length,
        },
        stored.bytes,
        { amountReported: checkout.advanceRequired, reference: "Recibido por WhatsApp" },
        checkout.provisionalReservationMinutes,
      );
      if (!review.passed) {
        state.status = "WAITING_PAYMENT";
        await sendMessage(
          actor,
          input.conversationId,
          `No pudimos aprobar preliminarmente el comprobante: ${review.notes} Envía una nueva foto legible para continuar.`,
        );
        await saveState(input, state);
        return { handled: true, steps: 0, waitingDecision: false };
      }
      await sendMessage(
        actor,
        input.conversationId,
        `Comprobante del pedido #${checkout.orderNumber} aprobado en la revisión preliminar. El stock quedó reservado provisionalmente; el pago aún requiere confirmación bancaria final.`,
      );
      state.pendingPayment = { ...checkout };
      await advanceAfterCheckout(input, state, checkout);
    }
  } else if (state.status === "PAYMENT_UNDER_REVIEW") {
    const checkout = state.checkout;
    const order = checkout?.orderId
      ? await getPrisma().order.findFirst({
          where: { id: checkout.orderId, tenantId: input.tenantId },
          select: { paymentStatus: true },
        })
      : null;
    if (checkout && order && ["ADVANCE_VERIFIED", "PAID"].includes(order.paymentStatus)) {
      await sendMessage(actor, input.conversationId, `Pago del pedido #${checkout.orderNumber} validado. El stock ya quedó reservado.`);
      await advanceAfterCheckout(input, state, checkout);
    } else {
      await sendMessage(actor, input.conversationId, "Tu comprobante sigue pendiente de revisión manual. Te avisaremos cuando sea validado.");
      await saveState(input, state);
      return { handled: true, steps: 0, waitingDecision: false };
    }
  }

  while (state && state.status === "ACTIVE" && steps < MAX_STEPS) {
    steps += 1;
    const frame = state.frames[state.frames.length - 1];
    if (!frame) { state.status = "DONE"; break; }
    const runtime: PublishedFlowRuntime | null = await getPublishedFlowById(input.tenantId, frame.flowId);
    if (!runtime) { state.status = "DONE"; break; }
    const node = runtime.diagram.nodes.find((item) => item.id === frame.nodeId);
    if (!node) { state.status = "DONE"; break; }

    if (node.type === "START") {
      const target = nextNode(runtime.diagram, node.id);
      if (!target) state.status = "DONE";
      else frame.nodeId = target.id;
      continue;
    }

    if (node.type === "MESSAGE" || node.type === "CHECKOUT") {
      console.info("[flow-engine] enviando bloque", node.type, node.config.templateIds.length);
      let blockComplete = true;
      const firstPendingTemplate = Math.min(frame.templateIndex ?? 0, node.config.templateIds.length);
      for (let index = firstPendingTemplate; index < node.config.templateIds.length; index += 1) {
        const templateId = node.config.templateIds[index];
        try {
          await sendFlowTemplate(actor, input.conversationId, templateId);
          frame.templateIndex = index + 1;
        } catch (error) {
          console.error("[flow-engine] plantilla no enviada:", templateId, error instanceof Error ? error.message.slice(0, 160) : "error");
          blockComplete = false;
          break;
        }
      }
      if (!blockComplete) break;
      delete frame.templateIndex;
      const target = nextNode(runtime.diagram, node.id);
      if (!target) state.status = "DONE";
      else frame.nodeId = target.id;
      continue;
    }

    if (node.type === "CHECKOUT_FIELD") {
      const product = products[0];
      if (!product?.variantId) {
        await sendMessage(actor, input.conversationId, "No pude identificar la variante del producto. Indícame qué producto deseas comprar.");
        state.status = "DONE";
        break;
      }
      if (!state.checkout) {
        const [checkoutSettings, contact] = await Promise.all([
          getTenantCheckoutSettings(input.tenantId),
          getPrisma().conversation.findFirst({
            where: { id: input.conversationId, tenantId: input.tenantId },
            select: { contact: { select: { phone: true, externalId: true } } },
          }),
        ]);
        state.checkout = {
          nodeId: node.id,
          idempotencyKey: `chatbot:${input.conversationId}:${state.flowId}`,
          variantId: product.variantId,
          variantName: product.variantName || "Predeterminada",
          productName: product.productName || "Producto",
          phone: contact?.contact.phone || contact?.contact.externalId || "",
          agencies: checkoutSettings.agencies,
          paymentMethods: checkoutSettings.paymentMethods,
          codPolicy: checkoutSettings.codPolicy,
          codAdvanceType: checkoutSettings.codAdvanceType,
          codAdvanceValue: checkoutSettings.codAdvanceValue,
          provisionalReservationMinutes: checkoutSettings.provisionalReservationMinutes,
          data: {
            quantity: null,
            customerName: null,
            customerFirstName: null,
            customerLastName: null,
            deliveryAddress: null,
            deliveryDistrict: null,
            deliveryReference: null,
            deliveryLatitude: null,
            deliveryLongitude: null,
            deliveryZone: null,
            shippingAgency: null,
            paymentMethod: null,
          },
        };
      }
      state.checkout.activePrompts = node.config.checkoutPrompts?.length
        ? node.config.checkoutPrompts
        : undefined;
      state.checkout.blockFields = state.checkout.activePrompts
        ? undefined
        : node.config.checkoutFields.length ? node.config.checkoutFields : ["cantidad"];
      const field = nextFieldInBlock(state.checkout);
      if (!field) {
        state.checkout.blockFields = undefined;
        state.checkout.activePrompts = undefined;
        const target = nextNode(runtime.diagram, node.id);
        if (!target) state.status = "DONE";
        else frame.nodeId = target.id;
        continue;
      }
      state.checkout.nodeId = node.id;
      state.checkout.pendingField = field;
      await sendMessage(actor, input.conversationId, checkoutQuestion(field, state.checkout));
      state.status = "WAITING_CHECKOUT";
      break;
    }

    if (node.type === "ORDER_SUMMARY") {
      if (!state.checkout) { state.status = "DONE"; break; }
      await sendMessage(actor, input.conversationId, await checkoutSummary(input.tenantId, state.checkout));
      const target = nextNode(runtime.diagram, node.id);
      if (!target) state.status = "DONE";
      else frame.nodeId = target.id;
      continue;
    }

    if (node.type === "ORDER_CONFIRMATION") {
      if (!state.checkout) { state.status = "DONE"; break; }
      state.checkout.nodeId = node.id;
      await sendMessage(actor, input.conversationId, "¿Confirmas los datos del pedido? Responde CONFIRMAR, MODIFICAR o CANCELAR.");
      state.status = "WAITING_CONFIRMATION";
      break;
    }

    if (node.type === "PAYMENT_PROOF") {
      if (!state.checkout?.orderId) { state.status = "DONE"; break; }
      if (!state.checkout.advanceRequired || new Prisma.Decimal(state.checkout.advanceRequired).lte(0)) {
        const target = nextNode(runtime.diagram, node.id);
        state.checkout = undefined;
        if (!target) state.status = "DONE";
        else frame.nodeId = target.id;
        continue;
      }
      state.checkout.nodeId = node.id;
      await sendMessage(actor, input.conversationId, `Envía una foto del comprobante por S/ ${state.checkout.advanceRequired}.`);
      state.status = "WAITING_PAYMENT";
      break;
    }

    if (node.type === "DECISION") {
      const question = node.config.question?.trim() || "Elija una opción";
      const options = node.config.options.map((option, index) =>
        `${option.id === "fallback" ? "0" : String(index + 1)}. ${option.label}`,
      );
      try {
        await sendDecisionMessage(actor, input.conversationId, [question, ...options].join("\n"));
        state.status = "WAITING_DECISION";
      } catch (error) {
        console.error("[flow-engine] decisión no enviada:", error instanceof Error ? error.message.slice(0, 160) : "error");
        // El nodo permanece ACTIVE para no esperar una respuesta a opciones que
        // nunca llegaron al cliente. El próximo evento reintentará este bloque.
      }
      break;
    }

    if (node.type === "GLOBAL_FLOW") {
      const target = nextNode(runtime.diagram, node.id);
      frame.nodeId = target?.id ?? node.id;
      const global = await getPublishedFlowById(input.tenantId, node.config.globalFlowId);
      if (global) {
        state.frames.push({ flowId: global.flowId, versionId: global.versionId, nodeId: "start" });
      }
      continue;
    }

    if (node.type === "END") {
      if (node.config.finalTemplateId) {
        try {
          await sendTemplateMessage(actor, input.conversationId, node.config.finalTemplateId);
        } catch (error) {
          console.error("[flow-engine] plantilla final no enviada:", error instanceof Error ? error.message.slice(0, 160) : "error");
        }
      }
      state.frames.pop();
      if (state.frames.length === 0) state.status = "DONE";
      continue;
    }
  }

  await saveState(input, state);
  return { handled: true, steps, waitingDecision: state?.status === "WAITING_DECISION" };
}
