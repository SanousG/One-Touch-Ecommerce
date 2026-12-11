"use client";

import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { BLOCK_LABELS, type FlowNodeDTO } from "@/lib/flows/types";

export type FlowRFNode = Node<{ node: FlowNodeDTO }, "flow">;

const accent: Record<FlowNodeDTO["type"], string> = {
  START: "bg-emerald-500",
  MESSAGE: "bg-primary",
  DECISION: "bg-violet-600",
  GLOBAL_FLOW: "bg-sky-600",
  CHECKOUT: "bg-amber-600",
  CHECKOUT_FIELD: "bg-orange-500",
  ORDER_SUMMARY: "bg-cyan-600",
  ORDER_CONFIRMATION: "bg-emerald-600",
  PAYMENT_PROOF: "bg-fuchsia-600",
  END: "bg-slate-500",
};

export function FlowNodeCard({ data, selected }: NodeProps<FlowRFNode>) {
  const node = data.node;
  const isDecision = node.type === "DECISION";
  const isEnd = node.type === "END";
  const isStart = node.type === "START";

  return (
    <div
      className={`w-56 rounded-lg border bg-surface shadow-sm ${selected ? "ring-2 ring-primary" : "border-border"}`}
    >
      <div className={`h-1.5 w-full rounded-t-lg ${accent[node.type]}`} />
      <div className="px-3 py-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted">
          {BLOCK_LABELS[node.type]}
        </p>
        <p className="truncate text-sm font-semibold" title={node.config.label}>{node.config.label}</p>

        {node.type === "MESSAGE" ? (
          <p className="mt-1 text-[11px] text-muted">
            {node.config.templateIds.length} {node.config.templateIds.length === 1 ? "plantilla" : "plantillas"}
          </p>
        ) : null}
        {node.type === "CHECKOUT" ? (
          <p className="mt-1 text-[10px] text-amber-700">Preguntas una por una → comprobante</p>
        ) : null}
        {node.type === "CHECKOUT_FIELD" ? (
          <p className="mt-1 line-clamp-2 text-[10px] text-orange-700">
            {node.config.checkoutPrompts.length
              ? node.config.checkoutPrompts.map((prompt) => prompt.label || "Sin nombre").join(" → ")
              : node.config.checkoutFields.length ? node.config.checkoutFields.join(" → ") : "Sin datos"}
          </p>
        ) : null}
        {isDecision ? (
          <div className="mt-1 space-y-0.5">
            {node.config.options.map((option) => (
              <div key={option.id} className="relative -mr-3 pr-3">
                <p className="truncate rounded bg-background px-1.5 py-0.5 text-[10px] text-muted">
                  {option.label}
                </p>
                <Handle
                  id={option.id}
                  type="source"
                  position={Position.Right}
                  title={option.label}
                  className="!h-2.5 !w-2.5 !bg-violet-600"
                />
              </div>
            ))}
            <div className="relative -mr-3 pr-3">
              <p className="truncate rounded border border-dashed border-violet-300 bg-violet-50 px-1.5 py-0.5 text-[10px] text-violet-700">
                {node.config.fallbackLabel || "Respuesta no reconocida"}
              </p>
              <Handle
                id="fallback"
                type="source"
                position={Position.Right}
                title={node.config.fallbackLabel || "Respuesta no reconocida"}
                className="!h-2.5 !w-2.5 !border-violet-600 !bg-white"
              />
            </div>
          </div>
        ) : null}
        {node.type === "GLOBAL_FLOW" ? (
          <p className="mt-1 truncate text-[11px] text-muted">{node.config.globalFlowId || "Sin flujo seleccionado"}</p>
        ) : null}
        {isEnd ? (
          <p className="mt-1 text-[11px] text-muted">{node.config.endMode}</p>
        ) : null}
      </div>

      {!isStart ? <Handle type="target" position={Position.Left} className="!h-2.5 !w-2.5 !bg-primary" /> : null}

      {!isEnd ? (
        !isDecision ? (
          <Handle type="source" position={Position.Right} className="!h-2.5 !w-2.5 !bg-primary" />
        ) : null
      ) : null}
    </div>
  );
}
