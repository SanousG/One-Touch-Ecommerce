import type { MetaDraft } from "./meta-preview";

export const BLOCK_TYPES = [
  "START", "MESSAGE", "DECISION", "GLOBAL_FLOW", "CHECKOUT",
  "CHECKOUT_FIELD", "ORDER_SUMMARY", "ORDER_CONFIRMATION", "PAYMENT_PROOF", "END",
] as const;
export type FlowBlockType = (typeof BLOCK_TYPES)[number];

/** Tipos creados automáticamente para cada negocio. El catálogo editable vive en `template_types`. */
export const DEFAULT_TEMPLATE_TYPES = [
  { slug: "MESSAGE", name: "Mensaje" },
  { slug: "CHECKOUT", name: "Checkout" },
  { slug: "GREETING", name: "Saludo" },
  { slug: "PRODUCT", name: "Presentación de producto" },
  { slug: "PROMOTION", name: "Promoción" },
  { slug: "FOLLOW_UP", name: "Seguimiento" },
  { slug: "CONFIRMATION", name: "Confirmación" },
  { slug: "DELIVERY", name: "Entrega" },
  { slug: "THANKS", name: "Agradecimiento" },
  { slug: "FAQ", name: "Pregunta / FAQ" },
] as const;

export type TemplateType = string;

export const TEMPLATE_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  DEFAULT_TEMPLATE_TYPES.map((item) => [item.slug, item.name]),
);

export type TemplateTypeDTO = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isSystem: boolean;
};

/** Todos los tipos excepto Checkout se pueden usar en bloques Mensaje. */
export function isMessageTemplateType(type: TemplateType): boolean {
  return type.toLowerCase() !== "checkout";
}

export const END_MODES = ["FINISH", "HANDOFF", "FINISH_AFTER_CONFIRMATION"] as const;
export type FlowEndMode = (typeof END_MODES)[number];

export const CHECKOUT_FIELDS = [
  "producto",
  "variante",
  "cantidad",
  "nombre",
  "apellido",
  "telefono",
  "entrega",
  "distrito",
  "referencia",
  "ubicacion",
  "modalidad",
  "agencia",
  "pago",
  "adelanto",
  "confirmacion",
  "comprobante",
] as const;

export type FlowOption = { id: string; label: string };
export type CheckoutPrompt = {
  id: string;
  label: string;
  question: string;
  systemField: string | null;
};

export type FlowNodeConfig = {
  metaDraft?: MetaDraft;
  label: string;
  templateIds: string[];
  question: string;
  options: FlowOption[];
  fallbackLabel: string;
  globalFlowId: string;
  checkoutFields: string[];
  checkoutPrompts: CheckoutPrompt[];
  endMode: FlowEndMode;
  finalTemplateId: string;
};

export type FlowNodeDTO = {
  id: string;
  type: FlowBlockType;
  position: { x: number; y: number };
  config: FlowNodeConfig;
};

export type FlowEdgeDTO = {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  label?: string;
};

export type FlowDiagramDTO = { nodes: FlowNodeDTO[]; edges: FlowEdgeDTO[] };

export type AIFlowPlan = {
  intro: Array<{
    name: string;
    type: "GREETING" | "PRODUCT" | "MESSAGE";
    content: string;
    media: "IMAGE" | "VIDEO" | "NONE";
  }>;
  question: string;
  options: Array<{
    label: string;
    templateName: string;
    templateType: "MESSAGE" | "CHECKOUT";
    content: string;
    next: "DECISION" | "END";
  }>;
  fallback: {
    label: string;
    templateName: string;
    content: string;
  };
};

export type AIFlowPreview = {
  plan: AIFlowPlan;
  productName: string;
  availableMedia: {
    image: boolean;
    video: boolean;
  };
  summary: {
    templates: number;
    blocks: number;
    branches: number;
  };
};

export type TemplateSnapshotItem = {
  id: string;
  name: string;
  type: TemplateType;
  content: string;
  imageId: string | null;
  mediaId: string | null;
};

export type GlobalFlowSnapshotItem = {
  id: string;
  name: string;
  versionId: string;
  version: number;
  published: boolean;
  diagram: FlowDiagramDTO;
};

export type FlowVersionDTO = {
  version: number;
  revision: number;
  diagram: FlowDiagramDTO;
  templates: Record<string, TemplateSnapshotItem>;
  globalFlows: Record<string, GlobalFlowSnapshotItem>;
};

export type FlowDTO = {
  id: string;
  tenantId: string;
  productId: string | null;
  scope: "PRODUCT" | "GLOBAL";
  name: string;
  slug: string;
  description: string | null;
  isPublished: boolean;
  publishedAt: string | null;
  hasUnpublishedChanges: boolean;
  productName: string | null;
  productPriceLabel: string | null;
  version: FlowVersionDTO;
};

export type TemplateDTO = {
  id: string;
  name: string;
  type: TemplateType;
  content: string;
  /** Adjunto propio subido por el usuario (Drive). */
  mediaId: string | null;
  mediaUrl: string | null;
  mediaMimeType: string | null;
  mediaFileName: string | null;
  /** Adjunto heredado del catálogo (plantillas antiguas). */
  imageId: string | null;
  imageUrl: string | null;
  imageMimeType: string | null;
  isActive: boolean;
  usedInFlows: Array<{
    flowId: string;
    flowName: string;
    scope: "PRODUCT" | "GLOBAL";
    productName: string | null;
    draft: boolean;
    published: boolean;
  }>;
  createdAt: string;
  updatedAt: string;
};

export type FlowIssue = { nodeId?: string; edgeId?: string; message: string };

export const BLOCK_LABELS: Record<FlowBlockType, string> = {
  START: "Inicio",
  MESSAGE: "Mensaje",
  DECISION: "Decisión",
  GLOBAL_FLOW: "Flujo global",
  CHECKOUT: "Checkout",
  CHECKOUT_FIELD: "Campo de checkout",
  ORDER_SUMMARY: "Resumen del pedido",
  ORDER_CONFIRMATION: "Confirmar pedido",
  PAYMENT_PROOF: "Comprobante de pago",
  END: "Cierre",
};

export function defaultConfig(type: FlowBlockType): FlowNodeConfig {
  return {
    label: BLOCK_LABELS[type],
    templateIds: [],
    question: type === "DECISION" ? "¿Qué desea hacer el cliente?" : "",
    options:
      type === "DECISION"
        ? [
            { id: "option_1", label: "Quiero comprar" },
            { id: "option_2", label: "Tengo una duda" },
            { id: "option_3", label: "Hablar con un asesor" },
          ]
        : [],
    fallbackLabel: "Respuesta no reconocida",
    globalFlowId: "",
    checkoutFields: type === "CHECKOUT" ? [...CHECKOUT_FIELDS] : [],
    checkoutPrompts: [],
    endMode: "FINISH",
    finalTemplateId: "",
  };
}

/**
 * Versiones antiguas usaban `fallback` como ID de la tercera opción y también
 * como salida de respuesta no reconocida. React Flow requiere IDs únicos.
 */
export function normalizeLegacyDecisionHandles(diagram: FlowDiagramDTO): FlowDiagramDTO {
  const renamed = new Map<string, string>();
  const nodes = diagram.nodes.map((rawNode) => {
    const node = {
      ...rawNode,
      config: {
        ...defaultConfig(rawNode.type),
        ...rawNode.config,
        checkoutPrompts: rawNode.config.checkoutPrompts ?? [],
      },
    };
    if (node.type !== "DECISION") return node;
    const legacyIndex = node.config.options.findIndex((option) => option.id === "fallback");
    if (legacyIndex < 0) return node;

    const used = new Set(node.config.options.map((option) => option.id));
    let nextId = `option_legacy_${legacyIndex + 1}`;
    let suffix = 1;
    while (used.has(nextId)) {
      nextId = `option_legacy_${legacyIndex + 1}_${suffix}`;
      suffix += 1;
    }
    renamed.set(node.id, nextId);
    return {
      ...node,
      config: {
        ...node.config,
        options: node.config.options.map((option, index) =>
          index === legacyIndex ? { ...option, id: nextId } : option,
        ),
      },
    };
  });

  const migratedSources = new Set<string>();
  const edges = diagram.edges.map((edge) => {
    const optionId = renamed.get(edge.source);
    if (!optionId || edge.sourceHandle !== "fallback" || migratedSources.has(edge.source)) return edge;
    migratedSources.add(edge.source);
    return { ...edge, sourceHandle: optionId };
  });

  return { nodes, edges };
}
