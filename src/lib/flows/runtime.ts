import "server-only";
import { Prisma } from "@prisma/client";
import { getPrisma } from "../db/prisma";
import type { CatalogActor } from "../catalog/service";
import { attachVoucher, createOrder } from "../commerce/service";
import type { CheckoutExtraction } from "../ai/openai-bot";
import { getTenantCheckoutSettings } from "../tenants/checkout-settings";
import { sendMessage, sendTemplateMessage } from "../whatsapp/conversations";
import { readWhatsappImage } from "../whatsapp/media-storage";
import { getPublishedFlowById, getPublishedFlowForProduct, type PublishedFlowRuntime } from "./service";
import type { FlowDiagramDTO, FlowNodeDTO, FlowOption } from "./types";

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
  codAdvanceType: "FIXED" | "PERCENTAGE";
  codAdvanceValue: string;
  advanceRequired?: string;
  orderId?: string;
  orderNumber?: number;
  pendingField?: string;
  blockFields?: string[];
  data: CheckoutExtraction;
};
type FlowState = {
  flowId: string;
  versionId: string;
  productId: string | null;
  frames: FlowFrame[];
  status: "ACTIVE" | "WAITING_DECISION" | "WAITING_CHECKOUT" | "WAITING_CONFIRMATION" | "WAITING_MODIFICATION" | "WAITING_PAYMENT" | "PAYMENT_UNDER_REVIEW" | "DONE";
  checkout?: CheckoutState;
};

type EngineInput = {
  tenantId: string;
  connectionId: string;
  conversationId: string;
  body: string;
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
  if (!data.customerName) missing.push("nombre completo");
  if (!data.deliveryZone) missing.push("modalidad de envío: Lima, provincia o recojo");
  if (data.deliveryZone !== "PICKUP" && !data.deliveryAddress) missing.push("dirección de envío");
  if (data.deliveryZone === "PROVINCE" && !data.shippingAgency) {
    missing.push(`agencia de envío: ${checkout.agencies.join(", ") || "no hay agencias configuradas"}`);
  }
  if (!data.paymentMethod) {
    missing.push(`método de pago: ${["Contraentrega", ...checkout.paymentMethods].join(", ")}`);
  }
  return missing;
}

function nextCheckoutField(data: CheckoutExtraction, checkout: CheckoutState): string | null {
  if (!data.quantity) return "cantidad";
  if (!data.customerName) return "nombre";
  if (!data.deliveryZone) return "modalidad";
  if (data.deliveryZone !== "PICKUP" && !data.deliveryAddress) return "direccion";
  if (data.deliveryZone === "PROVINCE" && !data.shippingAgency) return "agencia";
  if (!data.paymentMethod) return "pago";
  return null;
}

function checkoutQuestion(field: string, checkout: CheckoutState): string {
  if (field === "cantidad") return `¿Cuántas unidades de ${checkout.productName} deseas comprar?`;
  if (field === "nombre") return "¿Cuál es tu nombre completo?";
  if (field === "modalidad") return "¿La entrega será delivery en Lima, envío a provincia o recojo?";
  if (field === "direccion") return checkout.data.deliveryZone === "PROVINCE"
    ? "¿Cuál es la dirección de destino en provincia?"
    : "¿Cuál es la dirección del delivery en Lima?";
  if (field === "agencia") return checkout.agencies.length
    ? `¿Qué agencia prefieres: ${checkout.agencies.join(", ")}?`
    : "No hay agencias configuradas para provincia. ¿Prefieres delivery en Lima o recojo?";
  if (field === "pago") return `¿Cómo deseas pagar: ${["Contraentrega", ...checkout.paymentMethods].join(", ")}?`;
  return "Indícame el dato solicitado para continuar.";
}

function checkoutFieldComplete(field: string, checkout: CheckoutState): boolean {
  if (field === "cantidad") return Boolean(checkout.data.quantity);
  if (field === "nombre") return Boolean(checkout.data.customerName);
  if (field === "modalidad") return Boolean(checkout.data.deliveryZone);
  if (field === "direccion") return checkout.data.deliveryZone === "PICKUP" || Boolean(checkout.data.deliveryAddress);
  if (field === "agencia") return checkout.data.deliveryZone !== "PROVINCE" || Boolean(checkout.data.shippingAgency);
  if (field === "pago") return Boolean(checkout.data.paymentMethod);
  return true;
}

function normalizedCheckoutField(field: string) {
  return field === "entrega" ? "direccion" : field;
}

function nextFieldInBlock(checkout: CheckoutState, after?: string): string | null {
  const fields = (checkout.blockFields ?? []).map(normalizedCheckoutField);
  const start = after ? Math.max(0, fields.indexOf(after) + 1) : 0;
  for (let index = start; index < fields.length; index += 1) {
    const field = fields[index];
    if (
      (field === "direccion" && checkout.data.deliveryZone === "PICKUP") ||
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
  const isCod = normalizedText(checkout.data.paymentMethod ?? "") === "contraentrega";
  const configuredAdvance = new Prisma.Decimal(checkout.codAdvanceValue);
  const advance = isCod
    ? (checkout.codAdvanceType === "PERCENTAGE"
        ? subtotalDecimal.mul(configuredAdvance).div(100)
        : configuredAdvance)
    : subtotalDecimal;
  checkout.advanceRequired = (advance.gt(subtotalDecimal) ? subtotalDecimal : advance).toFixed(2);
  return [
    "Resumen de tu pedido:",
    `• Producto: ${checkout.productName}`,
    `• Variante: ${checkout.variantName}`,
    `• Cantidad: ${quantity}`,
    `• Cliente: ${checkout.data.customerName}`,
    `• Entrega: ${delivery}`,
    ...(checkout.data.deliveryZone === "PICKUP" ? [] : [`• Dirección: ${checkout.data.deliveryAddress}`]),
    ...(checkout.data.deliveryZone === "PROVINCE" ? [`• Agencia: ${checkout.data.shippingAgency}`] : []),
    `• Pago: ${checkout.data.paymentMethod}`,
    `• Subtotal: S/ ${subtotal}`,
    `• Pago requerido para validar: S/ ${checkout.advanceRequired}`,
    ...(checkout.data.deliveryZone === "PICKUP" ? [] : ["• Envío: por confirmar"]),
    "",
    "Responde CONFIRMAR para crear el pedido pendiente y enviar tu comprobante, MODIFICAR para corregir datos o CANCELAR.",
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
        const { extractCheckoutData } = await import("../ai/openai-bot");
        checkout.data = await extractCheckoutData({
          message: input.body,
          current: checkout.data,
          agencies: checkout.agencies,
          paymentMethods: checkout.paymentMethods,
          requestedField: checkout.pendingField,
        });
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
          const nextField = nextCheckoutField(checkout.data, checkout);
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
      const order = await createOrder(
        actor,
        {
          customerName: checkout.data.customerName!,
          customerPhone: checkout.phone,
          deliveryMode: checkout.data.deliveryZone === "PICKUP" ? "PICKUP" : "LOCAL",
          deliveryAddress: checkout.data.deliveryZone === "PICKUP" ? null : checkout.data.deliveryAddress,
          shippingCost: 0,
          shippingKnown: checkout.data.deliveryZone === "PICKUP",
          paymentMethod: normalizedText(checkout.data.paymentMethod ?? "") === "contraentrega"
            ? "CASH_ON_DELIVERY"
            : "TRANSFER",
          requiresAdvance: true,
          advanceRequired: checkout.advanceRequired!,
          notes: checkout.data.deliveryZone === "PROVINCE"
            ? `Envío a provincia por ${checkout.data.shippingAgency}; costo por confirmar. Pago elegido: ${checkout.data.paymentMethod}.`
            : `Pago elegido: ${checkout.data.paymentMethod}.`,
          items: [{ variantId: checkout.variantId, quantity: checkout.data.quantity! }],
        },
        checkout.idempotencyKey,
        { conversationId: input.conversationId, origin: "CHATBOT", reserveStock: false },
      );
      checkout.orderId = order.id;
      checkout.orderNumber = order.orderNumber;
      await sendMessage(
        actor,
        input.conversationId,
        `Pedido #${order.orderNumber} creado como pendiente. El stock se reservará cuando un operador valide el pago.`,
      );
      const frame = state.frames[state.frames.length - 1];
      const runtime = frame ? await getPublishedFlowById(input.tenantId, frame.flowId) : null;
      const node = runtime?.diagram.nodes.find((item) => item.id === frame?.nodeId);
      const target = runtime && node ? nextNode(runtime.diagram, node.id) : null;
      if (frame && target) {
        frame.nodeId = target.id;
        state.status = "ACTIVE";
      } else {
        state.status = "WAITING_PAYMENT";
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
      await attachVoucher(
        actor,
        checkout.orderId,
        {
          storageKey,
          fileName: `comprobante-${latest.externalId ?? Date.now()}.jpg`,
          mimeType: stored.mimeType,
          sizeBytes: stored.bytes.length,
        },
        { amountReported: checkout.advanceRequired, reference: "Recibido por WhatsApp" },
      );
      state.status = "PAYMENT_UNDER_REVIEW";
      await sendMessage(
        actor,
        input.conversationId,
        `Comprobante recibido para el pedido #${checkout.orderNumber}. Está pendiente de validación manual; todavía no se reservó stock.`,
      );
      await saveState(input, state);
      return { handled: true, steps: 0, waitingDecision: false };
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
          codAdvanceType: checkoutSettings.codAdvanceType,
          codAdvanceValue: checkoutSettings.codAdvanceValue,
          data: {
            quantity: null,
            customerName: null,
            deliveryAddress: null,
            deliveryZone: null,
            shippingAgency: null,
            paymentMethod: null,
          },
        };
      }
      state.checkout.blockFields = node.config.checkoutFields.length
        ? node.config.checkoutFields
        : ["cantidad"];
      const field = nextFieldInBlock(state.checkout);
      if (!field) {
        state.checkout.blockFields = undefined;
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
