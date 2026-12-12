"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  addEdge,
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Icon } from "@/components/ui/icon";
import { inputClass } from "@/components/catalog/products-view";
import { FlowNodeCard, type FlowRFNode } from "./flow-node-card";
import { FlowSimulator } from "./flow-simulator";
import { MetaMessageFields } from "./meta-message-fields";
import { metaOptions } from "@/lib/flows/meta-preview";
import {
  BLOCK_LABELS,
  defaultConfig,
  isMessageTemplateType,
  type AIFlowPlan,
  type AIFlowPreview,
  type FlowBlockType,
  type FlowDTO,
  type FlowDiagramDTO,
  type FlowIssue,
  type GlobalFlowSnapshotItem,
  type TemplateDTO,
  type TemplateSnapshotItem,
} from "@/lib/flows/types";

const nodeTypes = { flow: FlowNodeCard };
const CHECKOUT_SYSTEM_FIELDS = [
  "cantidad", "nombre", "apellido", "modalidad", "entrega",
  "distrito", "referencia", "ubicacion", "agencia", "pago",
] as const;

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

type Props = {
  flow: FlowDTO;
  templates: TemplateDTO[];
  globalFlows: { id: string; name: string; published: boolean; version: number }[];
  canPublish: boolean;
};

type AIChatAction = {
  type: "ADD_BLOCK" | "UPDATE_BLOCK" | "DELETE_BLOCK" | "CONNECT_BLOCKS" | "DELETE_CONNECTION" | "NO_CHANGE";
  blockType: FlowBlockType | null;
  nodeId: string | null;
  sourceId: string | null;
  targetId: string | null;
  label: string | null;
  question: string | null;
  templateName: string | null;
  templateContent: string | null;
  options: Array<{ label: string }>;
  checkoutPrompts: Array<{
    id: string;
    label: string;
    question: string;
    systemField: string | null;
  }>;
};

type AIChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  changed?: boolean;
};

function toRFNodes(flow: FlowDTO): FlowRFNode[] {
  return flow.version.diagram.nodes.map((node) => ({
    id: node.id,
    type: "flow" as const,
    position: node.position,
    data: { node },
  }));
}

function toRFEdges(flow: FlowDTO): Edge[] {
  return flow.version.diagram.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle,
    label: edge.label,
    type: "smoothstep",
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    style: { stroke: "#4f46e5", strokeWidth: 2 },
    labelStyle: { fontSize: 10, fill: "#0f172a" },
    labelBgStyle: { fill: "#ffffff", fillOpacity: 0.95 },
  }));
}

export function FlowEditor(props: Props) {
  return (
    <ReactFlowProvider>
      <FlowEditorInner {...props} />
    </ReactFlowProvider>
  );
}

function FlowEditorInner({ flow, templates, globalFlows, canPublish }: Props) {
  const router = useRouter();
  const [published, setPublished] = useState(flow.isPublished);
  const [hasUnpublishedChanges, setHasUnpublishedChanges] = useState(flow.hasUnpublishedChanges);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowRFNode>(toRFNodes(flow));
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(toRFEdges(flow));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [revision, setRevision] = useState(flow.version.revision);
  const [status, setStatus] = useState<string | null>(null);
  const [issues, setIssues] = useState<FlowIssue[]>([]);
  const [saving, setSaving] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [editorTemplates, setEditorTemplates] = useState(templates);

  const onConnect = (connection: Connection) => setEdges((current) => addEdge({ ...connection, type: "smoothstep", markerEnd: { type: MarkerType.ArrowClosed } }, current));

  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const diagram = useMemo(() => ({
    nodes: nodes.map((node) => ({
      ...node.data.node,
      position: {
        x: node.position.x,
        y: node.position.y,
      },
    })),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle ?? undefined,
      label: typeof edge.label === "string" ? edge.label : undefined,
    })),
  }), [nodes, edges]);

  const templateSnapshots: Record<string, TemplateSnapshotItem> = Object.fromEntries(
    editorTemplates.map((template) => [template.id, {
      id: template.id,
      name: template.name,
      type: template.type,
      content: template.content,
      imageId: template.imageId,
      mediaId: template.mediaId,
    }]),
  );

  const globalSnapshots: Record<string, GlobalFlowSnapshotItem> = Object.fromEntries(
    Object.entries(flow.version.globalFlows).map(([id, item]) => [id, item]),
  );

  function addBlock(type: FlowBlockType) {
    if (type === "START" && nodes.some((node) => node.data.node.type === "START")) {
      setStatus("Solo puede existir un bloque Inicio");
      return;
    }
    const id = newId("n");
    const node: FlowRFNode = {
      id,
      type: "flow",
      position: { x: 100 + (nodes.length % 4) * 260, y: 80 + Math.floor(nodes.length / 4) * 180 },
      data: {
        node: {
          id,
          type,
          position: { x: 100 + (nodes.length % 4) * 260, y: 80 + Math.floor(nodes.length / 4) * 180 },
          config: defaultConfig(type),
        },
      },
    };
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setSimulating(false);
  }

  function updateConfig(patch: Partial<FlowRFNode["data"]["node"]["config"]>) {
    if (!selected) return;
    setNodes((current) => current.map((node) =>
      node.id === selected.id
        ? { ...node, data: { node: { ...node.data.node, config: { ...node.data.node.config, ...patch } } } }
        : node,
    ));
  }

  async function resolveAIMessageTemplate(action: AIChatAction): Promise<string | null> {
    if (action.blockType !== "MESSAGE") return null;
    const existing = editorTemplates.find((template) =>
      template.name.toLocaleLowerCase() === action.templateName?.trim().toLocaleLowerCase()
    );
    if (existing && !action.templateContent) return existing.id;
    if (!action.templateContent?.trim()) return existing?.id ?? null;
    const response = await fetch("/api/admin/templates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: action.templateName?.trim() || action.label?.trim() || "Mensaje creado por IA",
        type: "MESSAGE",
        content: action.templateContent.trim(),
      }),
    });
    const data = (await response.json()) as { error?: string; template?: TemplateDTO };
    if (!response.ok || !data.template) throw new Error(data.error ?? "No se pudo crear la plantilla del mensaje");
    setEditorTemplates((current) => [data.template!, ...current]);
    return data.template.id;
  }

  async function applyAIAction(action: AIChatAction): Promise<boolean> {
    if (action.type === "NO_CHANGE") return false;
    const findNode = (id: string | null) => nodes.find((item) => item.id === id);

    if (action.type === "ADD_BLOCK") {
      if (!action.blockType) throw new Error("La IA no indicó qué bloque agregar");
      if (action.blockType === "START" && nodes.some((item) => item.data.node.type === "START")) {
        throw new Error("El flujo ya tiene un bloque Inicio");
      }
      const templateId = await resolveAIMessageTemplate(action);
      if (action.blockType === "MESSAGE" && !templateId) {
        throw new Error("El bloque Mensaje necesita contenido o una plantilla existente");
      }
      const source = findNode(action.sourceId);
      const rightmost = nodes.reduce((max, item) => Math.max(max, item.position.x), 80);
      const id = newId("ai");
      const config = defaultConfig(action.blockType);
      config.label = action.label?.trim() || BLOCK_LABELS[action.blockType];
      if (action.blockType === "MESSAGE" && templateId) config.templateIds = [templateId];
      if (action.blockType === "DECISION") {
        config.question = action.question?.trim() || "¿Qué desea hacer?";
        config.options = action.options.map((option, index) => ({
          id: `option_${Date.now().toString(36)}_${index + 1}`,
          label: option.label.slice(0, 120),
        }));
      }
      if (action.blockType === "CHECKOUT_FIELD") {
        config.checkoutFields = [];
        config.checkoutPrompts = action.checkoutPrompts.map((prompt, index) => ({
          id: `prompt_${Date.now().toString(36)}_${index + 1}`,
          label: prompt.label.slice(0, 80),
          question: prompt.question.slice(0, 500),
          systemField: CHECKOUT_SYSTEM_FIELDS.includes((prompt.systemField ?? "") as typeof CHECKOUT_SYSTEM_FIELDS[number])
            ? prompt.systemField
            : null,
        }));
      }
      const position = source
        ? { x: source.position.x + 280, y: source.position.y }
        : { x: rightmost + 280, y: 100 + (nodes.length % 4) * 170 };
      const created: FlowRFNode = {
        id,
        type: "flow",
        position,
        data: { node: { id, type: action.blockType, position, config } },
      };
      setNodes((current) => [...current, created]);
      if (source) {
        const sourceNode = source.data.node;
        const usedHandles = new Set(edges.filter((edge) => edge.source === source.id).map((edge) => edge.sourceHandle));
        const sourceHandle = sourceNode.type === "DECISION"
          ? sourceNode.config.options.find((option) => !usedHandles.has(option.id))?.id ?? "fallback"
          : undefined;
        setEdges((current) => addEdge({
          id: newId("ai_edge"),
          source: source.id,
          target: id,
          sourceHandle,
          type: "smoothstep",
          markerEnd: { type: MarkerType.ArrowClosed },
        }, current));
      }
      setSelectedId(id);
      setSimulating(false);
      setStatus("La IA agregó un bloque al borrador. Guarda cuando estés conforme.");
      return true;
    }

    if (action.type === "UPDATE_BLOCK") {
      const target = findNode(action.nodeId);
      if (!target) throw new Error("No encontré el bloque que la IA intentó modificar");
      const templateId = target.data.node.type === "MESSAGE"
        ? await resolveAIMessageTemplate({ ...action, blockType: "MESSAGE" })
        : null;
      setNodes((current) => current.map((item) => {
        if (item.id !== target.id) return item;
        const config = { ...item.data.node.config };
        if (action.label?.trim()) config.label = action.label.trim();
        if (item.data.node.type === "MESSAGE" && templateId) config.templateIds = [templateId];
        if (item.data.node.type === "DECISION") {
          if (action.question?.trim()) config.question = action.question.trim();
          if (action.options.length) {
            config.options = action.options.map((option, index) => ({
              id: `option_${Date.now().toString(36)}_${index + 1}`,
              label: option.label.slice(0, 120),
            }));
          }
        }
        if (item.data.node.type === "CHECKOUT_FIELD" && action.checkoutPrompts.length) {
          config.checkoutFields = [];
          config.checkoutPrompts = action.checkoutPrompts.map((prompt, index) => ({
            id: `prompt_${Date.now().toString(36)}_${index + 1}`,
            label: prompt.label.slice(0, 80),
            question: prompt.question.slice(0, 500),
            systemField: CHECKOUT_SYSTEM_FIELDS.includes((prompt.systemField ?? "") as typeof CHECKOUT_SYSTEM_FIELDS[number])
              ? prompt.systemField
              : null,
          }));
        }
        return { ...item, data: { node: { ...item.data.node, config } } };
      }));
      setSelectedId(target.id);
      setStatus("La IA actualizó el bloque en el borrador.");
      return true;
    }

    if (action.type === "DELETE_BLOCK") {
      const target = findNode(action.nodeId);
      if (!target) throw new Error("No encontré el bloque que la IA intentó eliminar");
      if (target.data.node.type === "START") throw new Error("El bloque Inicio no se puede eliminar");
      setNodes((current) => current.filter((item) => item.id !== target.id));
      setEdges((current) => current.filter((edge) => edge.source !== target.id && edge.target !== target.id));
      if (selectedId === target.id) setSelectedId(null);
      setStatus("La IA eliminó el bloque del borrador.");
      return true;
    }

    if (action.type === "DELETE_CONNECTION") {
      const connection = edges.find((edge) =>
        edge.source === action.sourceId && edge.target === action.targetId
      );
      if (!connection) throw new Error("No encontré la conexión que la IA intentó eliminar");
      setEdges((current) => current.filter((edge) => edge.id !== connection.id));
      if (selectedEdgeId === connection.id) setSelectedEdgeId(null);
      setStatus("La IA eliminó la conexión. Los bloques permanecen intactos.");
      return true;
    }

    const source = findNode(action.sourceId);
    const target = findNode(action.targetId);
    if (!source || !target) throw new Error("No encontré uno de los bloques que se deben conectar");
    if (edges.some((edge) => edge.source === source.id && edge.target === target.id)) return false;
    const usedHandles = new Set(edges.filter((edge) => edge.source === source.id).map((edge) => edge.sourceHandle));
    const sourceHandle = source.data.node.type === "DECISION"
      ? source.data.node.config.options.find((option) => !usedHandles.has(option.id))?.id ?? "fallback"
      : undefined;
    setEdges((current) => addEdge({
      id: newId("ai_edge"),
      source: source.id,
      target: target.id,
      sourceHandle,
      type: "smoothstep",
      markerEnd: { type: MarkerType.ArrowClosed },
    }, current));
    setStatus("La IA conectó los bloques en el borrador.");
    return true;
  }

  function removeSelected() {
    if (!selected || selected.data.node.type === "START") return;
    setNodes((current) => current.filter((node) => node.id !== selected.id));
    setEdges((current) => current.filter((edge) => edge.source !== selected.id && edge.target !== selected.id));
    setSelectedId(null);
  }

  async function save() {
    setSaving(true);
    setStatus(null);
    setIssues([]);
    try {
      const response = await fetch(`/api/admin/flows/${flow.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diagram, expectedRevision: revision }),
      });
      const data = (await response.json()) as { error?: string; flow?: FlowDTO };
      if (!response.ok || !data.flow) { setStatus(data.error ?? "No se pudo guardar"); return; }
      setRevision(data.flow.version.revision);
      setPublished(data.flow.isPublished);
      setHasUnpublishedChanges(data.flow.hasUnpublishedChanges);
      setStatus("Borrador guardado. La versión publicada no se ha cambiado.");
      router.refresh();
    } catch {
      setStatus("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  async function publish() {
    setSaving(true);
    setStatus(null);
    setIssues([]);
    try {
      const response = await fetch(`/api/admin/flows/${flow.id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: revision }),
      });
      const data = (await response.json()) as { error?: string; issues?: FlowIssue[]; flow?: FlowDTO };
      if (!response.ok || !data.flow) {
        setStatus(data.error ?? "No se pudo publicar");
        setIssues(data.issues ?? []);
        return;
      }
      setRevision(data.flow.version.revision);
      setPublished(true);
      setHasUnpublishedChanges(false);
      setStatus("Flujo publicado correctamente.");
      router.refresh();
    } catch {
      setStatus("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="-mx-6 -mb-5 -mt-5 flex h-[calc(100dvh-56px)] flex-col overflow-hidden bg-background">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-border bg-surface px-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="text-sm font-bold text-primary">Flujos de venta</span>
          <nav className="hidden items-center gap-1 text-xs text-muted md:flex">
            <Link href="/dashboard/flows" className="hover:text-primary">Flujos de venta</Link>
            <Icon name="chevronRight" size={13} />
            <span className="truncate text-foreground">{flow.name}</span>
          </nav>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${hasUnpublishedChanges ? "bg-amber-50 text-amber-700" : "bg-emerald-50 text-emerald-700"}`}>
            {!published ? "Borrador" : hasUnpublishedChanges ? "Cambios sin publicar" : "Publicado"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {flow.scope === "PRODUCT" ? (
            <button type="button" onClick={() => { setSelectedId(null); setSimulating(false); }} disabled={saving} className="inline-flex items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-3 py-1.5 text-sm font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50">
              <Icon name="star" size={16} /> Diseñar con IA
            </button>
          ) : null}
          <button type="button" onClick={save} disabled={saving} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50">
            <Icon name="check" size={16} /> Guardar
          </button>
          <button type="button" onClick={() => setSimulating((value) => !value)} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm">
            <Icon name="play" size={16} /> Probar flujo
          </button>
          <button type="button" onClick={publish} disabled={saving || !canPublish} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
            <Icon name="rocket" size={16} /> Publicar
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-14 shrink-0 flex-col items-center gap-1 border-r border-border bg-surface py-3">
          {(["START", "MESSAGE", "DECISION", "GLOBAL_FLOW", "CHECKOUT", "CHECKOUT_FIELD", "ORDER_SUMMARY", "ORDER_CONFIRMATION", "PAYMENT_PROOF", "END"] as FlowBlockType[]).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => addBlock(type)}
              title={`Añadir ${BLOCK_LABELS[type]}`}
              className="flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-background hover:text-primary"
            >
              <Icon name={type === "START" ? "hub" : type === "MESSAGE" ? "chat" : type === "DECISION" ? "split" : type === "GLOBAL_FLOW" ? "sync" : ["CHECKOUT", "CHECKOUT_FIELD", "ORDER_SUMMARY", "ORDER_CONFIRMATION", "PAYMENT_PROOF"].includes(type) ? "bag" : "check"} size={18} />
            </button>
          ))}
          <div className="my-2 h-px w-8 bg-border" />
          <button type="button" onClick={() => setSelectedId(null)} title="Deseleccionar" className="flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-background"><Icon name="grid" size={18} /></button>
        </aside>

        <div className="relative min-w-0 flex-1">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_, node) => { setSelectedEdgeId(null); setSelectedId(node.id); setSimulating(false); }}
            onEdgeClick={(_, edge) => { setSelectedId(null); setSelectedEdgeId(edge.id); setSimulating(false); }}
            onPaneClick={() => { setSelectedId(null); setSelectedEdgeId(null); }}
            fitView
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="#cbd5e1" />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable nodeColor="#4f46e5" />
          </ReactFlow>
          {(status || issues.length > 0) ? (
            <div className="absolute left-3 top-3 z-10 max-w-md rounded-lg border border-border bg-surface/95 p-3 text-xs shadow-sm">
              {status ? <p className={issues.length ? "text-red-700" : "text-emerald-700"}>{status}</p> : null}
              {issues.length ? (
                <ul className="mt-1 space-y-0.5 text-red-700">
                  {issues.map((issue, index) => <li key={index}>• {issue.message}{issue.nodeId ? ` (${issue.nodeId})` : ""}</li>)}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>

        <aside className="flex w-96 shrink-0 flex-col overflow-hidden border-l border-border bg-surface">
          {simulating ? (
            <FlowSimulator
              diagram={diagram}
              templates={templateSnapshots}
              globalFlows={globalSnapshots}
              productName={flow.productName}
              productPriceLabel={flow.productPriceLabel}
            />
          ) : flow.scope === "PRODUCT" ? (
            <AIFlowChatPanel
              flowId={flow.id}
              productName={flow.productName ?? flow.name}
              diagram={diagram}
              templates={editorTemplates}
              applyAction={applyAIAction}
            />
          ) : (
            <div className="p-4 text-xs text-muted">
              El asistente conversacional está disponible en flujos de productos.
            </div>
          )}
        </aside>
      </div>
      {selected && !simulating ? (
        <BlockPropertiesDialog
          node={selected.data.node}
          diagram={diagram}
          templates={editorTemplates}
          globalFlows={globalFlows}
          updateConfig={updateConfig}
          removeSelected={removeSelected}
          onClose={() => setSelectedId(null)}
        />
      ) : null}
      {selectedEdgeId && !simulating ? (
        <ConnectionDialog
          edge={edges.find((edge) => edge.id === selectedEdgeId) ?? null}
          nodes={nodes}
          onDelete={() => {
            setEdges((current) => current.filter((edge) => edge.id !== selectedEdgeId));
            setSelectedEdgeId(null);
            setStatus("Conexión eliminada. Los bloques permanecen intactos.");
          }}
          onClose={() => setSelectedEdgeId(null)}
        />
      ) : null}
    </div>
  );
}

function AIFlowChatPanel({
  flowId,
  productName,
  diagram,
  templates,
  applyAction,
}: {
  flowId: string;
  productName: string;
  diagram: FlowDiagramDTO;
  templates: TemplateDTO[];
  applyAction: (action: AIChatAction) => Promise<boolean>;
}) {
  const initialMessage: AIChatMessage = {
    id: newId("chat"),
    role: "assistant",
    content: `Construiremos el flujo de ${productName} bloque por bloque. ¿Con qué bloque deseas comenzar o qué parte del flujo actual quieres modificar?`,
  };
  const storageKey = `one-touch:flow-ai-chat:${flowId}`;
  const [messages, setMessages] = useState<AIChatMessage[]>([initialMessage]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let restored: AIChatMessage[] | null = null;
    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved) as unknown;
        if (Array.isArray(parsed)) {
          const valid = parsed.slice(-100).flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const row = item as Record<string, unknown>;
            if ((row.role !== "user" && row.role !== "assistant") || typeof row.content !== "string") return [];
            return [{
              id: typeof row.id === "string" ? row.id : newId("chat"),
              role: row.role,
              content: row.content.slice(0, 4000),
              changed: row.changed === true,
            } satisfies AIChatMessage];
          });
          if (valid.length) restored = valid;
        }
      }
    } catch {
      window.localStorage.removeItem(storageKey);
    } finally {
      const next = restored;
      queueMicrotask(() => {
        if (next) setMessages(next);
        setHistoryLoaded(true);
      });
    }
  }, [storageKey]);

  useEffect(() => {
    if (!historyLoaded) return;
    window.localStorage.setItem(storageKey, JSON.stringify(messages.slice(-100)));
  }, [historyLoaded, messages, storageKey]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  async function submit(message: string) {
    const content = message.trim();
    if (!content || sending) return;
    const userMessage: AIChatMessage = { id: newId("chat"), role: "user", content };
    setMessages((current) => [...current, userMessage]);
    setInput("");
    setSending(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/flows/${flowId}/chat-ai`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: content,
          history: messages.map(({ role, content: historyContent }) => ({ role, content: historyContent })),
          diagram,
          templates: templates.map((template) => ({
            id: template.id,
            name: template.name,
            type: template.type,
            content: template.content,
          })),
        }),
      });
      const data = (await response.json()) as { error?: string; message?: string; action?: AIChatAction };
      if (!response.ok || !data.message || !data.action) {
        throw new Error(data.error ?? "La IA no pudo procesar este mensaje");
      }
      const changed = await applyAction(data.action);
      setMessages((current) => [...current, {
        id: newId("chat"),
        role: "assistant",
        content: data.message!,
        changed,
      }]);
    } catch (caught) {
      const messageText = caught instanceof Error ? caught.message : "No se pudo conectar con el asistente";
      setError(messageText);
      setMessages((current) => [...current, {
        id: newId("chat"),
        role: "assistant",
        content: `No pude aplicar ese cambio: ${messageText}. Puedes describirlo de otra manera.`,
      }]);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-surface">
      <header className="border-b border-border bg-gradient-to-r from-violet-50 to-indigo-50 px-4 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-600 text-white">
            <Icon name="star" size={17} />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">Diseñar con IA</h2>
            <p className="truncate text-[11px] text-muted">{productName} · {diagram.nodes.length} bloques</p>
          </div>
        </div>
        <p className="mt-2 text-[11px] leading-4 text-violet-800">Conversa y construye el flujo bloque por bloque. Los cambios no se guardan automáticamente.</p>
        <p className="mt-1 text-[10px] font-medium text-violet-700">Acceso limitado a flujos de venta y plantillas.</p>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-3">
          {messages.map((message) => (
            <div key={message.id} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[90%] rounded-2xl px-3 py-2 text-xs leading-5 ${
                message.role === "user"
                  ? "rounded-br-md bg-violet-600 text-white"
                  : "rounded-bl-md border border-border bg-background text-foreground"
              }`}>
                <p className="whitespace-pre-wrap">{message.content}</p>
                {message.changed ? <p className="mt-1.5 border-t border-emerald-200 pt-1.5 text-[10px] font-semibold text-emerald-700">✓ Aplicado al lienzo</p> : null}
              </div>
            </div>
          ))}
          {sending ? <div className="self-start rounded-2xl rounded-bl-md border border-border bg-background px-3 py-2 text-xs text-muted">Diseñando…</div> : null}
          <div ref={bottomRef} />
        </div>
      </div>

      <div className="border-t border-border p-3">
        {messages.length === 1 ? (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {["Mensaje inicial", "Crear decisión", "Pedir datos"].map((suggestion) => (
              <button key={suggestion} type="button" onClick={() => submit(suggestion)} className="rounded-full border border-violet-200 bg-violet-50 px-2.5 py-1 text-[10px] text-violet-700">
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
        <form
          onSubmit={(event) => { event.preventDefault(); void submit(input); }}
          className="rounded-xl border border-border bg-background p-2 focus-within:border-violet-300"
        >
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submit(input);
              }
            }}
            rows={3}
            maxLength={2000}
            placeholder="Describe el siguiente bloque…"
            className="w-full resize-none bg-transparent px-1 text-xs outline-none"
          />
          <div className="mt-1 flex items-center justify-between gap-2">
            <span className="text-[9px] text-muted">Shift + Enter: nueva línea</span>
            <button type="submit" disabled={sending || !input.trim()} className="inline-flex h-8 items-center gap-1 rounded-lg bg-violet-600 px-3 text-xs font-semibold text-white disabled:opacity-50">
              <Icon name="arrow" size={13} /> Enviar
            </button>
          </div>
        </form>
        {error ? <p className="mt-1.5 text-[10px] text-red-600">{error}</p> : null}
      </div>
    </section>
  );
}

function AIFlowGeneratorDialog({
  flowId,
  productName,
  onClose,
}: {
  flowId: string;
  productName: string;
  onClose: () => void;
}) {
  const [objective, setObjective] = useState(`Crear un flujo de venta para ${productName} que presente el producto, responda dudas y conduzca a la compra.`);
  const [instructions, setInstructions] = useState("");
  const [tone, setTone] = useState("amable");
  const [complexity, setComplexity] = useState("completo");
  const [allowImage, setAllowImage] = useState(true);
  const [allowVideo, setAllowVideo] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [applying, setApplying] = useState(false);
  const [preview, setPreview] = useState<AIFlowPreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function generate(event: React.FormEvent) {
    event.preventDefault();
    setGenerating(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/flows/${flowId}/generate-ai`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ objective, instructions, tone, complexity, allowImage, allowVideo }),
      });
      const data = (await response.json()) as { error?: string; preview?: AIFlowPreview };
      if (!response.ok || !data.preview) {
        setError(data.error ?? "No se pudo generar el flujo");
        return;
      }
      setPreview(data.preview);
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setGenerating(false);
    }
  }

  async function apply(event: React.FormEvent) {
    event.preventDefault();
    if (!preview) return;
    setApplying(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/flows/${flowId}/generate-ai`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "apply",
          plan: preview.plan,
          allowImage,
          allowVideo,
        }),
      });
      const data = (await response.json()) as { error?: string; flow?: FlowDTO };
      if (!response.ok || !data.flow) {
        setError(data.error ?? "No se pudo aplicar el flujo");
        return;
      }
      window.location.reload();
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setApplying(false);
    }
  }

  function updatePlan(updater: (plan: AIFlowPlan) => AIFlowPlan) {
    setPreview((current) => current ? { ...current, plan: updater(current.plan) } : current);
  }

  const busy = generating || applying;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]" onClick={() => !busy && onClose()}>
      <form onSubmit={preview ? apply : generate} onClick={(event) => event.stopPropagation()} className={`max-h-[92vh] w-full ${preview ? "max-w-5xl" : "max-w-2xl"} overflow-y-auto rounded-2xl border border-border bg-surface shadow-2xl`}>
        <div className="border-b border-border bg-gradient-to-r from-violet-50 to-indigo-50 p-6">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-violet-600 text-white shadow-sm">
              <Icon name="star" size={21} />
            </div>
            <div>
              <h2 className="text-xl font-semibold">Diseñar flujo con IA</h2>
              <p className="mt-1 text-sm text-muted">
                {preview
                  ? "Revisa y edita la propuesta. Nada se guardará hasta que pulses Aplicar flujo."
                  : <>La IA propondrá plantillas, decisiones, ramas y conexiones para <strong>{productName}</strong>.</>}
              </p>
            </div>
          </div>
          <div className="mt-5 flex items-center gap-2 text-xs font-semibold">
            <span className={`rounded-full px-3 py-1 ${!preview ? "bg-violet-600 text-white" : "bg-white text-violet-700"}`}>1. Configuración</span>
            <span className="h-px w-8 bg-violet-200" />
            <span className={`rounded-full px-3 py-1 ${preview ? "bg-violet-600 text-white" : "bg-white/70 text-muted"}`}>2. Revisar y aplicar</span>
          </div>
        </div>

        {!preview ? <div className="space-y-4 p-6">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">¿Qué debe lograr este flujo?</span>
            <textarea required minLength={10} maxLength={1000} rows={5} value={objective} onChange={(event) => setObjective(event.target.value)} className={`${inputClass} h-auto min-h-28 resize-y py-2`} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Condiciones e información adicional</span>
            <textarea
              maxLength={2000}
              rows={6}
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              placeholder="Ejemplo: formas de pago, entrega, promociones, restricciones o datos que debe solicitar."
              className={`${inputClass} h-auto min-h-32 resize-y py-2`}
            />
            <span className="text-[11px] text-muted">La IA también utilizará nombre, descripción, variantes, precios y stock reales del producto.</span>
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">Tono de atención</span>
              <select value={tone} onChange={(event) => setTone(event.target.value)} className={inputClass}>
                <option value="amable">Amable y cercano</option>
                <option value="profesional">Profesional</option>
                <option value="directo">Directo y comercial</option>
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">Nivel del flujo</span>
              <select value={complexity} onChange={(event) => setComplexity(event.target.value)} className={inputClass}>
                <option value="simple">Simple y corto</option>
                <option value="completo">Completo</option>
              </select>
            </label>
          </div>

          <fieldset className="rounded-xl border border-border p-4">
            <legend className="px-1 text-sm font-medium">Multimedia del producto</legend>
            <div className="mt-1 flex flex-wrap gap-5 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={allowImage} onChange={(event) => setAllowImage(event.target.checked)} /> Usar imagen disponible</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={allowVideo} onChange={(event) => setAllowVideo(event.target.checked)} /> Usar video disponible</label>
            </div>
          </fieldset>

          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
            El diagrama borrador actual será reemplazado. La versión publicada seguirá intacta hasta que revises y publiques el nuevo flujo.
          </div>
          {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}
        </div> : (
          <div className="space-y-5 p-6">
            <div className="grid gap-3 sm:grid-cols-3">
              <PreviewStat label="Plantillas nuevas" value={preview.summary.templates} />
              <PreviewStat label="Bloques" value={preview.summary.blocks} />
              <PreviewStat label="Ramas" value={preview.summary.branches} />
            </div>

            <section className="rounded-xl border border-border bg-background p-4">
              <h3 className="text-sm font-semibold">Estructura propuesta</h3>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-lg bg-emerald-50 px-3 py-2 font-medium text-emerald-700">Inicio</span>
                <Icon name="arrow" size={14} className="text-muted" />
                <span className="rounded-lg bg-primary-soft px-3 py-2 font-medium text-primary">Presentación · {preview.plan.intro.length} plantillas</span>
                <Icon name="arrow" size={14} className="text-muted" />
                <span className="rounded-lg bg-violet-50 px-3 py-2 font-medium text-violet-700">Decisión · {preview.plan.options.length + 1} salidas</span>
                <Icon name="arrow" size={14} className="text-muted" />
                <span className="rounded-lg bg-amber-50 px-3 py-2 font-medium text-amber-700">Mensajes / Checkout / BOT</span>
              </div>
            </section>

            <section className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold">Plantillas de presentación</h3>
                <p className="text-xs text-muted">Se enviarán en este orden desde el bloque Presentación.</p>
              </div>
              {preview.plan.intro.map((template, index) => (
                <div key={index} className="grid gap-3 rounded-xl border border-border p-4 md:grid-cols-[minmax(0,1fr)_160px]">
                  <div className="space-y-2">
                    <input
                      required
                      maxLength={80}
                      value={template.name}
                      onChange={(event) => updatePlan((plan) => ({
                        ...plan,
                        intro: plan.intro.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item),
                      }))}
                      className={inputClass}
                    />
                    <textarea
                      required
                      maxLength={4000}
                      rows={3}
                      value={template.content}
                      onChange={(event) => updatePlan((plan) => ({
                        ...plan,
                        intro: plan.intro.map((item, itemIndex) => itemIndex === index ? { ...item, content: event.target.value } : item),
                      }))}
                      className={`${inputClass} resize-y`}
                    />
                  </div>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted">Multimedia</span>
                    <select
                      value={template.media}
                      onChange={(event) => updatePlan((plan) => ({
                        ...plan,
                        intro: plan.intro.map((item, itemIndex) => itemIndex === index
                          ? { ...item, media: event.target.value as "IMAGE" | "VIDEO" | "NONE" }
                          : item),
                      }))}
                      className={inputClass}
                    >
                      <option value="NONE">Sin archivo</option>
                      <option value="IMAGE" disabled={!preview.availableMedia.image}>Imagen del producto</option>
                      <option value="VIDEO" disabled={!preview.availableMedia.video}>Video del producto</option>
                    </select>
                    {!preview.availableMedia.image && !preview.availableMedia.video ? (
                      <span className="text-[11px] text-amber-700">Este producto no tiene multimedia disponible.</span>
                    ) : null}
                  </label>
                </div>
              ))}
            </section>

            <section className="space-y-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-semibold">Pregunta de la decisión</span>
                <input
                  required
                  maxLength={300}
                  value={preview.plan.question}
                  onChange={(event) => updatePlan((plan) => ({ ...plan, question: event.target.value }))}
                  className={inputClass}
                />
              </label>
              <div className="grid gap-3 lg:grid-cols-2">
                {preview.plan.options.map((option, index) => (
                  <div key={index} className="space-y-2 rounded-xl border border-violet-100 bg-violet-50/30 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-violet-700">Rama {index + 1}</span>
                      <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-semibold text-muted">{option.templateType === "CHECKOUT" ? "Checkout" : "Mensaje"}</span>
                    </div>
                    <input
                      required
                      maxLength={120}
                      value={option.label}
                      onChange={(event) => updatePlan((plan) => ({
                        ...plan,
                        options: plan.options.map((item, itemIndex) => itemIndex === index ? { ...item, label: event.target.value } : item),
                      }))}
                      className={inputClass}
                      aria-label={`Etiqueta de la rama ${index + 1}`}
                    />
                    <input
                      required
                      maxLength={80}
                      value={option.templateName}
                      onChange={(event) => updatePlan((plan) => ({
                        ...plan,
                        options: plan.options.map((item, itemIndex) => itemIndex === index ? { ...item, templateName: event.target.value } : item),
                      }))}
                      className={inputClass}
                      aria-label={`Nombre de plantilla de la rama ${index + 1}`}
                    />
                    <textarea
                      required
                      maxLength={4000}
                      rows={4}
                      value={option.content}
                      onChange={(event) => updatePlan((plan) => ({
                        ...plan,
                        options: plan.options.map((item, itemIndex) => itemIndex === index ? { ...item, content: event.target.value } : item),
                      }))}
                      className={`${inputClass} resize-y`}
                      aria-label={`Contenido de plantilla de la rama ${index + 1}`}
                    />
                    <p className="text-[11px] text-muted">{option.next === "DECISION" && option.templateType === "MESSAGE" ? "Después vuelve a la decisión." : "Después continúa al cierre/BOT."}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="space-y-2 rounded-xl border border-dashed border-violet-300 bg-violet-50/40 p-4">
              <span className="text-xs font-semibold uppercase tracking-wide text-violet-700">Respuesta no reconocida</span>
              <input
                required
                maxLength={120}
                value={preview.plan.fallback.label}
                onChange={(event) => updatePlan((plan) => ({ ...plan, fallback: { ...plan.fallback, label: event.target.value } }))}
                className={inputClass}
              />
              <input
                required
                maxLength={80}
                value={preview.plan.fallback.templateName}
                onChange={(event) => updatePlan((plan) => ({ ...plan, fallback: { ...plan.fallback, templateName: event.target.value } }))}
                className={inputClass}
              />
              <textarea
                required
                maxLength={4000}
                rows={3}
                value={preview.plan.fallback.content}
                onChange={(event) => updatePlan((plan) => ({ ...plan, fallback: { ...plan.fallback, content: event.target.value } }))}
                className={`${inputClass} resize-y`}
              />
            </section>

            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
              Al aplicar se crearán {preview.summary.templates} plantillas y se reemplazará únicamente el borrador. La versión publicada seguirá funcionando hasta que publiques esta propuesta.
            </div>
            {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-border bg-background px-6 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="rounded-lg border border-border bg-surface px-4 py-2 text-sm disabled:opacity-50">Cancelar</button>
          {preview ? (
            <button type="button" disabled={busy} onClick={() => { setPreview(null); setError(null); }} className="rounded-lg border border-border bg-surface px-4 py-2 text-sm disabled:opacity-50">Volver</button>
          ) : null}
          <button type="submit" disabled={busy || (!preview && objective.trim().length < 10)} className="inline-flex min-w-40 items-center justify-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 disabled:opacity-50">
            <Icon name={preview ? "check" : "star"} size={16} />
            {generating ? "Diseñando…" : applying ? "Aplicando…" : preview ? "Aplicar flujo" : "Generar propuesta"}
          </button>
        </div>
      </form>
    </div>
  );
}

function PreviewStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-violet-100 bg-violet-50/50 p-3">
      <p className="text-2xl font-bold text-violet-700">{value}</p>
      <p className="text-xs text-muted">{label}</p>
    </div>
  );
}

function ConnectionDialog({
  edge,
  nodes,
  onDelete,
  onClose,
}: {
  edge: Edge | null;
  nodes: FlowRFNode[];
  onDelete: () => void;
  onClose: () => void;
}) {
  if (!edge) return null;
  const source = nodes.find((node) => node.id === edge.source)?.data.node;
  const target = nodes.find((node) => node.id === edge.target)?.data.node;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl border border-border bg-surface shadow-2xl" onClick={(event) => event.stopPropagation()}>
        <header className="border-b border-border px-5 py-4">
          <h2 className="font-semibold">Conexión entre bloques</h2>
          <p className="mt-1 text-xs text-muted">Puedes eliminar la línea sin borrar los bloques.</p>
        </header>
        <div className="p-5">
          <div className="flex items-center gap-2 rounded-xl border border-border bg-background p-3 text-sm">
            <span className="min-w-0 flex-1 truncate font-medium">{source?.config.label ?? edge.source}</span>
            <Icon name="arrow" size={16} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate text-right font-medium">{target?.config.label ?? edge.target}</span>
          </div>
        </div>
        <footer className="flex justify-end gap-2 border-t border-border bg-background px-5 py-4">
          <button type="button" onClick={onClose} className="rounded-lg border border-border bg-surface px-4 py-2 text-sm">Cancelar</button>
          <button type="button" onClick={onDelete} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white">Eliminar conexión</button>
        </footer>
      </div>
    </div>
  );
}

function BlockPropertiesDialog({
  node,
  diagram,
  templates,
  globalFlows,
  updateConfig,
  removeSelected,
  onClose,
}: {
  node: FlowRFNode["data"]["node"];
  diagram: FlowDiagramDTO;
  templates: TemplateDTO[];
  globalFlows: { id: string; name: string; published: boolean; version: number }[];
  updateConfig: (patch: Partial<FlowRFNode["data"]["node"]["config"]>) => void;
  removeSelected: () => void;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div className="flex h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl" onClick={(event) => event.stopPropagation()}>
        <header className="flex items-center justify-between gap-3 border-b border-border bg-background px-5 py-3">
          <div>
            <h2 className="font-semibold">Propiedades del bloque</h2>
            <p className="text-xs text-muted">Configura el bloque y cierra para volver al asistente.</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg border border-border bg-surface px-3 py-1.5 text-sm">
            Cerrar
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <Inspector
            node={node}
            diagram={diagram}
            templates={templates}
            globalFlows={globalFlows}
            updateConfig={updateConfig}
            removeSelected={removeSelected}
          />
        </div>
      </div>
    </div>
  );
}

function Inspector({
  node,
  diagram,
  templates,
  globalFlows,
  updateConfig,
  removeSelected,
}: {
  node: FlowRFNode["data"]["node"];
  diagram: FlowDiagramDTO;
  templates: TemplateDTO[];
  globalFlows: { id: string; name: string; published: boolean; version: number }[];
  updateConfig: (patch: Partial<FlowRFNode["data"]["node"]["config"]>) => void;
  removeSelected: () => void;
}) {
  const config = node.config;
  const metaSources = diagram.nodes.flatMap(source => {
    if (source.type !== "MESSAGE" || !source.config.metaDraft ||
        !diagram.edges.some(edge => edge.source === source.id && edge.target === node.id)) return [];
    const options = metaOptions(source.config.metaDraft);
    return options.length ? [{ source, options }] : [];
  });
  const available = templates.filter((template) =>
    template.isActive && (node.type === "CHECKOUT" ? template.type === "CHECKOUT" : isMessageTemplateType(template.type)),
  );

  function toggleTemplate(id: string) {
    const exists = config.templateIds.includes(id);
    updateConfig({ templateIds: exists ? config.templateIds.filter((item) => item !== id) : [...config.templateIds, id] });
  }

  function moveTemplate(index: number, direction: -1 | 1) {
    const next = [...config.templateIds];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    updateConfig({ templateIds: next });
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="border-b border-border p-4">
        <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
          {BLOCK_LABELS[node.type]}
        </span>
        <p className="mt-2 font-mono text-[11px] text-muted">{node.id}</p>
      </div>
      <div className="flex flex-col gap-4 p-4 text-sm">
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Etiqueta del bloque</span>
          <input value={config.label} onChange={(event) => updateConfig({ label: event.target.value })} className={inputClass} />
        </label>

        {node.type === "MESSAGE" ? <MetaMessageFields draft={config.metaDraft} inputClass={inputClass}
          onChange={metaDraft => updateConfig({ metaDraft })} /> : null}

        {node.type === "MESSAGE" && !config.metaDraft ? (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted">Plantillas (en orden)</span>
            {config.templateIds.map((id, index) => (
              <div key={id} className="rounded-lg border border-border p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium">{templates.find((item) => item.id === id)?.name ?? id}</span>
                  <div className="flex gap-1">
                    <button type="button" onClick={() => moveTemplate(index, -1)} title="Subir" className="p-1 text-muted"><Icon name="arrowLeft" size={14} className="-rotate-90" /></button>
                    <button type="button" onClick={() => moveTemplate(index, 1)} title="Bajar" className="p-1 text-muted"><Icon name="arrowLeft" size={14} className="rotate-90" /></button>
                    <button type="button" onClick={() => toggleTemplate(id)} title="Quitar" className="p-1 text-red-500"><Icon name="trash" size={14} /></button>
                  </div>
                </div>
                <p className="mt-1 line-clamp-2 text-[11px] text-muted">{templates.find((item) => item.id === id)?.content}</p>
              </div>
            ))}
            <select
              value=""
              onChange={(event) => event.target.value && toggleTemplate(event.target.value)}
              className={inputClass}
            >
              <option value="">+ Añadir plantilla…</option>
              {available.filter((item) => !config.templateIds.includes(item.id)).map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
            <p className="text-[11px] text-muted">Las plantillas se guardan en el snapshot del flujo; editarlas después no cambia la versión publicada.</p>
          </div>
        ) : null}

        {node.type === "DECISION" ? (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Pregunta</span>
              <input value={config.question} onChange={(event) => updateConfig({ question: event.target.value })} className={inputClass} />
            </label>
            <span className="text-xs font-medium text-muted">Opciones y ramas</span>
            {metaSources.map(({ source, options }) => (
              <button key={source.id} type="button" className="text-left text-xs font-medium text-primary"
                disabled={options.length > 10}
                onClick={() => updateConfig({ options })}>Usar IDs de {source.config.label}</button>
            ))}
            {config.options.map((option, index) => (
              <div key={option.id} className="flex items-center gap-1">
                <input
                  value={option.label}
                  onChange={(event) => {
                    const options = [...config.options];
                    options[index] = { ...option, label: event.target.value };
                    updateConfig({ options });
                  }}
                  className={inputClass}
                />
                <button type="button" onClick={() => updateConfig({ options: config.options.filter((item) => item.id !== option.id) })} className="p-1 text-red-500" title="Quitar opción">
                  <Icon name="trash" size={14} />
                </button>
              </div>
            ))}
            <button
              type="button"
              disabled={config.options.length >= (metaSources.length ? 10 : 6)}
              onClick={() => updateConfig({ options: [...config.options, { id: newId("option"), label: "Nueva opción" }] })}
              className="self-start text-xs font-medium text-primary"
            >
              + Añadir opción
            </button>
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Etiqueta de respuesta no reconocida</span>
              <input value={config.fallbackLabel} onChange={(event) => updateConfig({ fallbackLabel: event.target.value })} className={inputClass} />
            </label>
            <p className="text-[11px] text-muted">Conecte cada salida desde los puntos laterales del nodo. La salida <code>fallback</code> es obligatoria para publicar.</p>
          </div>
        ) : null}

        {node.type === "GLOBAL_FLOW" ? (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">Flujo global reutilizable</span>
            <select value={config.globalFlowId} onChange={(event) => updateConfig({ globalFlowId: event.target.value })} className={inputClass}>
              <option value="">Seleccione…</option>
              {globalFlows.map((item) => (
                <option key={item.id} value={item.id}>{item.name} {item.published ? `(v${item.version})` : "(sin publicar)"}</option>
              ))}
            </select>
          </label>
        ) : null}

        {node.type === "CHECKOUT" ? (
          <div className="space-y-2 rounded-lg bg-amber-50 p-3 text-[11px] text-amber-800">
            <p className="font-semibold">Pasos secuenciales del bloque</p>
            <ol className="list-decimal space-y-1 pl-4">
              <li>Cantidad</li>
              <li>Nombre completo</li>
              <li>Lima, provincia o recojo</li>
              <li>Dirección</li>
              <li>Agencia, solo para provincia</li>
              <li>Método de pago</li>
              <li>Resumen y confirmación</li>
              <li>Comprobante y validación</li>
            </ol>
            <p>El BOT realiza una sola pregunta por mensaje. El stock se reserva después de validar el comprobante.</p>
          </div>
        ) : null}

        {node.type === "CHECKOUT_FIELD" ? (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted">Datos que solicitará este bloque</span>
            {config.checkoutPrompts.map((prompt, index) => (
              <div key={prompt.id} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-muted">Dato {index + 1}</span>
                  <button
                    type="button"
                    onClick={() => updateConfig({
                      checkoutPrompts: config.checkoutPrompts.filter((item) => item.id !== prompt.id),
                    })}
                    className="text-[11px] font-medium text-red-600"
                  >
                    Eliminar
                  </button>
                </div>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted">Nombre del dato</span>
                  <input
                    value={prompt.label}
                    placeholder="Ej. DNI, color o referencia"
                    onChange={(event) => updateConfig({
                      checkoutPrompts: config.checkoutPrompts.map((item) =>
                        item.id === prompt.id ? { ...item, label: event.target.value } : item
                      ),
                    })}
                    className={inputClass}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted">Pregunta para el cliente</span>
                  <textarea
                    value={prompt.question}
                    placeholder="Ej. ¿Cuál es tu número de DNI?"
                    onChange={(event) => updateConfig({
                      checkoutPrompts: config.checkoutPrompts.map((item) =>
                        item.id === prompt.id ? { ...item, question: event.target.value } : item
                      ),
                    })}
                    className={`${inputClass} min-h-20 resize-y`}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted">Usar también como dato del pedido</span>
                  <select
                    value={prompt.systemField ?? ""}
                    onChange={(event) => updateConfig({
                      checkoutPrompts: config.checkoutPrompts.map((item) =>
                        item.id === prompt.id ? { ...item, systemField: event.target.value || null } : item
                      ),
                    })}
                    className={inputClass}
                  >
                    <option value="">Dato personalizado</option>
                    <option value="cantidad">Cantidad</option>
                    <option value="nombre">Nombre del cliente</option>
                    <option value="apellido">Apellido del cliente</option>
                    <option value="modalidad">Modalidad de entrega</option>
                    <option value="entrega">Dirección</option>
                    <option value="distrito">Distrito</option>
                    <option value="referencia">Referencia</option>
                    <option value="ubicacion">Ubicación de WhatsApp</option>
                    <option value="agencia">Agencia</option>
                    <option value="pago">Método de pago</option>
                  </select>
                </label>
              </div>
            ))}
            <button
              type="button"
              onClick={() => updateConfig({
                checkoutFields: [],
                checkoutPrompts: [
                  ...config.checkoutPrompts,
                  {
                    id: newId("checkout_data"),
                    label: "",
                    question: "",
                    systemField: null,
                  },
                ],
              })}
              className="self-start rounded-lg border border-border px-3 py-2 text-xs font-semibold text-primary"
            >
              + Agregar dato
            </button>
            {config.checkoutPrompts.length === 0 && config.checkoutFields.length > 0 ? (
              <p className="rounded-lg bg-amber-50 p-2 text-[11px] text-amber-800">
                Este bloque usa la configuración anterior: {config.checkoutFields.join(", ")}. Agrega un dato para reemplazarla por preguntas propias.
              </p>
            ) : null}
            <p className="text-[11px] text-muted">El BOT hará las preguntas escritas aquí, una por una. Los datos personalizados aparecerán en el resumen y en el pedido.</p>
          </div>
        ) : null}

        {node.type === "ORDER_SUMMARY" ? <p className="rounded-lg bg-cyan-50 p-3 text-[11px] text-cyan-800">Muestra producto, entrega, pago y adelanto calculado.</p> : null}
        {node.type === "ORDER_CONFIRMATION" ? <p className="rounded-lg bg-emerald-50 p-3 text-[11px] text-emerald-800">Permite confirmar, modificar o cancelar antes de crear el pedido pendiente.</p> : null}
        {node.type === "PAYMENT_PROOF" ? <p className="rounded-lg bg-fuchsia-50 p-3 text-[11px] text-fuchsia-800">Solicita la imagen del comprobante y espera validación manual.</p> : null}

        {node.type === "END" ? (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Tipo de cierre</span>
              <select value={config.endMode} onChange={(event) => updateConfig({ endMode: event.target.value as typeof config.endMode })} className={inputClass}>
                <option value="FINISH">Finalizar conversación</option>
                <option value="HANDOFF">Derivar a un asesor</option>
                <option value="FINISH_AFTER_CONFIRMATION">Finalizar después de confirmación válida</option>
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Plantilla final (opcional)</span>
              <select value={config.finalTemplateId} onChange={(event) => updateConfig({ finalTemplateId: event.target.value })} className={inputClass}>
                <option value="">Ninguna</option>
                {templates.filter((item) => isMessageTemplateType(item.type) && item.isActive).map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        {node.type !== "START" ? (
          <button type="button" onClick={removeSelected} className="self-start text-xs font-medium text-red-600">Eliminar bloque</button>
        ) : (
          <p className="text-[11px] text-muted">El bloque Inicio no se puede eliminar.</p>
        )}
      </div>
    </div>
  );
}
