import type { FlowDiagramDTO, FlowOption } from "./types";

export const META_PRESET_IDS = ["BUY_NOW", "MORE_INFO", "HUMAN_AGENT"] as const;
type Row = { id: string; title: string; description?: string };
export type MetaTemplateDraft = { type: "template"; name: string; language: string };
export const metaTemplateName = /^[a-z0-9_]{1,128}$/;
export const metaTemplateLanguage = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
export type MetaDraft =
  | MetaTemplateDraft
  | { type: "text"; body: string }
  | { type: "button"; body: string; buttons: Row[] }
  | { type: "list"; body: string; header: string; button: string; sections: { title: string; rows: Row[] }[] };

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Mensaje Meta no válido");
  return value as Record<string, unknown>;
}

function field(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0") || /[<>]/.test(value) || [...value].length > max) {
    throw new Error(`Campo Meta no válido (máximo ${max} caracteres)`);
  }
  return value;
}

function entries(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`Seleccione como máximo ${max} opciones`);
  return value;
}

export function normalizeMetaDraft(input: unknown): MetaDraft {
  const raw = object(input);
  if (raw.type === "template") {
    return { type: "template", name: field(raw.name, 128), language: field(raw.language, 6) };
  }
  const ids = new Set<string>();
  const row = (value: unknown, max: number): Row => {
    const item = object(value);
    const id = field(item.id, 80);
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || id === "fallback" || ids.has(id)) throw new Error("ID de respuesta Meta no válido o duplicado");
    ids.add(id);
    return { id, title: field(item.title, max), ...(max === 24 ? { description: field(item.description ?? "", 72) } : {}) };
  };
  const body = field(raw.body, raw.type === "text" ? 4096 : 1024);
  switch (raw.type) {
    case "text": return { type: "text", body };
    case "button": return { type: "button", body, buttons: entries(raw.buttons, 3).map(item => row(item, 20)) };
    case "list": {
      const sections = entries(raw.sections, 10).map(value => {
        const section = object(value);
        return { title: field(section.title, 24), rows: entries(section.rows, 10).map(item => row(item, 24)) };
      });
      if (ids.size > 10) throw new Error("Una lista admite hasta diez opciones en total");
      return { type: "list", body, header: field(raw.header, 60), button: field(raw.button, 20), sections };
    }
    default: throw new Error("Tipo de mensaje Meta no válido");
  }
}

export function metaOptions(draft: MetaDraft): FlowOption[] {
  const rows = draft.type === "list" ? draft.sections.flatMap(section => section.rows) : draft.type === "button" ? draft.buttons : [];
  return rows.map(({ id, title }) => ({ id, label: title }));
}

export function metaDraftReady(draft: MetaDraft): boolean {
  if (draft.type === "template") return metaTemplateName.test(draft.name) && metaTemplateLanguage.test(draft.language);
  if (!draft.body.trim()) return false;
  if (draft.type === "text") return true;
  const options = metaOptions(draft);
  if (!options.length || options.some(option => !option.label || option.label !== option.label.trim())) return false;
  if (draft.type === "button") return new Set(options.map(option => option.label)).size === options.length;
  return Boolean(draft.button.trim()) && draft.sections.every(section => section.title.trim() && section.rows.length);
}

type Scope = { tenantId: string; connectionId: string; assignmentId: string; participant: string; contextWamid: string };
export type PendingReply = Scope & {
  flowVersion: string;
  decisionId: string;
  replyType: "button_reply" | "list_reply" | "template_button";
  optionIds: string[];
  consumed: boolean;
};
export type InteractiveReply = Scope & { optionId: string; replyType: string };

export function prepareMetaDecision(
  diagram: FlowDiagramDTO, flowVersion: string, messageId: string, scope: Scope,
): PendingReply | null {
  const message = diagram.nodes.find(node => node.id === messageId && node.type === "MESSAGE")?.config.metaDraft;
  if (!message || (message.type !== "button" && message.type !== "list") || !metaDraftReady(message)) return null;
  const edges = diagram.edges.filter(edge => edge.source === messageId);
  if (edges.length !== 1) return null;
  const decision = diagram.nodes.find(node => node.id === edges[0].target && node.type === "DECISION");
  if (!decision) return null;
  return {
    ...scope, flowVersion, decisionId: decision.id, consumed: false,
    replyType: message.type === "button" ? "button_reply" : "list_reply",
    optionIds: metaOptions(message).map(option => option.id),
  };
}

/** Pure decision step: the caller owns transactional persistence (or local simulator state). */
export function resolveMetaReply(
  diagram: FlowDiagramDTO, flowVersion: string, pending: PendingReply, reply: InteractiveReply,
) {
  if (pending.consumed || pending.flowVersion !== flowVersion || pending.tenantId !== reply.tenantId ||
      pending.connectionId !== reply.connectionId || pending.assignmentId !== reply.assignmentId ||
      pending.participant !== reply.participant || pending.contextWamid !== reply.contextWamid ||
      pending.replyType !== reply.replyType || !pending.optionIds.includes(reply.optionId)) return null;
  const decision = diagram.nodes.find(node => node.id === pending.decisionId && node.type === "DECISION");
  if (!decision?.config.options.some(option => option.id === reply.optionId)) return null;
  const exits = diagram.edges.filter(edge => edge.source === decision.id && edge.sourceHandle === reply.optionId);
  if (exits.length !== 1) return null;
  const target = diagram.nodes.find(node => node.id === exits[0].target);
  return target ? { target, pending: { ...pending, consumed: true } } : null;
}
