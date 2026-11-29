"use client";

import { useMemo, useState } from "react";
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
import {
  BLOCK_LABELS,
  defaultConfig,
  isMessageTemplateType,
  type AIFlowPlan,
  type AIFlowPreview,
  type FlowBlockType,
  type FlowDTO,
  type FlowIssue,
  type GlobalFlowSnapshotItem,
  type TemplateDTO,
  type TemplateSnapshotItem,
} from "@/lib/flows/types";

const nodeTypes = { flow: FlowNodeCard };

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

type Props = {
  flow: FlowDTO;
  templates: TemplateDTO[];
  globalFlows: { id: string; name: string; published: boolean; version: number }[];
  canPublish: boolean;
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
  const [revision, setRevision] = useState(flow.version.revision);
  const [status, setStatus] = useState<string | null>(null);
  const [issues, setIssues] = useState<FlowIssue[]>([]);
  const [saving, setSaving] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [showAIGenerator, setShowAIGenerator] = useState(false);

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
    templates.map((template) => [template.id, {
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
    <div className="flex h-screen flex-col overflow-hidden bg-background">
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
            <button type="button" onClick={() => setShowAIGenerator(true)} disabled={saving} className="inline-flex items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-3 py-1.5 text-sm font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50">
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
            onNodeClick={(_, node) => { setSelectedId(node.id); setSimulating(false); }}
            onPaneClick={() => setSelectedId(null)}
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

        <aside className="flex w-80 shrink-0 flex-col overflow-hidden border-l border-border bg-surface">
          {simulating ? (
            <FlowSimulator
              diagram={diagram}
              templates={templateSnapshots}
              globalFlows={globalSnapshots}
              productName={flow.productName}
              productPriceLabel={flow.productPriceLabel}
            />
          ) : selected ? (
            <Inspector
              node={selected.data.node}
              templates={templates}
              globalFlows={globalFlows}
              updateConfig={updateConfig}
              removeSelected={removeSelected}
            />
          ) : (
            <div className="p-4 text-xs text-muted">
              Seleccione un bloque para editar sus propiedades. Arrastre los nodos y conecte las salidas con las flechas laterales.
            </div>
          )}
        </aside>
      </div>
      {showAIGenerator ? (
        <AIFlowGeneratorDialog
          flowId={flow.id}
          productName={flow.productName ?? flow.name}
          onClose={() => setShowAIGenerator(false)}
        />
      ) : null}
    </div>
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

function Inspector({
  node,
  templates,
  globalFlows,
  updateConfig,
  removeSelected,
}: {
  node: FlowRFNode["data"]["node"];
  templates: TemplateDTO[];
  globalFlows: { id: string; name: string; published: boolean; version: number }[];
  updateConfig: (patch: Partial<FlowRFNode["data"]["node"]["config"]>) => void;
  removeSelected: () => void;
}) {
  const config = node.config;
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

        {node.type === "MESSAGE" ? (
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
            <span className="text-xs font-medium text-muted">Datos que solicita este bloque, en orden</span>
            {([
              ["cantidad", "Cantidad"],
              ["nombre", "Nombre completo"],
              ["modalidad", "Lima, provincia o recojo"],
              ["entrega", "Dirección"],
              ["agencia", "Agencia"],
              ["pago", "Método de pago"],
            ] as const).map(([field, label]) => {
              const checked = config.checkoutFields.includes(field);
              return (
                <label key={field} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => updateConfig({
                      checkoutFields: checked
                        ? config.checkoutFields.filter((item) => item !== field)
                        : [...config.checkoutFields, field],
                    })}
                  />
                  {label}
                </label>
              );
            })}
            <p className="text-[11px] text-muted">El BOT pregunta cada dato seleccionado por separado y avanza al siguiente bloque cuando todos están completos.</p>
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
