"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/ui/icon";
import { inputClass } from "@/components/catalog/products-view";
import type { FlowDTO } from "@/lib/flows/types";
import type { ProductDTO } from "@/lib/catalog/service";

type Props = { flows: FlowDTO[]; products: ProductDTO[] };

function statusOf(flow: FlowDTO) {
  if (!flow.isPublished) return { label: "Borrador", className: "bg-surface-soft text-muted" };
  if (flow.hasUnpublishedChanges) return { label: "Cambios sin publicar", className: "bg-amber-50 text-amber-700" };
  return { label: "Publicado", className: "bg-emerald-50 text-emerald-700" };
}

export function FlowsList({ flows, products }: Props) {
  const router = useRouter();
  const [showCreate, setShowCreate] = useState(false);
  const [duplicateTarget, setDuplicateTarget] = useState<FlowDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FlowDTO | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const status = statusOf;

  async function removeFlow() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const response = await fetch(`/api/admin/flows/${deleteTarget.id}`, { method: "DELETE" });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) {
        setDeleteError(data.error ?? "No se pudo eliminar el flujo");
        return;
      }
      setDeleteTarget(null);
      router.refresh();
    } catch {
      setDeleteError("No se pudo conectar con el servidor");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Flujos de venta</h1>
          <p className="mt-1 text-xs text-muted">Diagramas de conversación por producto y flujos globales reutilizables.</p>
        </div>
        <div className="flex gap-2">
          <Link href="/dashboard/templates" className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm">
            <Icon name="chat" size={16} /> Plantillas
          </Link>
          <button type="button" onClick={() => setShowCreate(true)} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white">
            <Icon name="plus" size={17} /> Nuevo flujo
          </button>
        </div>
      </div>

      {flows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-surface px-6 py-14 text-center">
          <Icon name="split" size={26} className="mx-auto mb-3 text-slate-300" />
          <p className="font-semibold">Todavía no hay flujos</p>
          <p className="mt-1 text-xs text-muted">Cree uno desde un producto o como flujo global reutilizable.</p>
        </div>
      ) : (
        <section className="overflow-hidden rounded-xl border border-border bg-surface shadow-sm">
          <table className="w-full text-left text-sm">
            <thead className="bg-background text-xs uppercase tracking-wider text-muted">
              <tr>
                <th className="px-5 py-3 font-semibold">Flujo</th>
                <th className="px-4 py-3 font-semibold">Ámbito</th>
                <th className="px-4 py-3 font-semibold">Estado</th>
                <th className="px-5 py-3 text-right font-semibold">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {flows.map((flow) => {
                const item = status(flow);
                return (
                  <tr key={flow.id} className="hover:bg-background/60">
                    <td className="px-5 py-3">
                      <p className="font-medium">{flow.name}</p>
                      <p className="font-mono text-xs text-muted">{flow.slug} · v{flow.version.version}</p>
                    </td>
                    <td className="px-4 py-3 text-xs">{flow.scope === "GLOBAL" ? "Global" : flow.productName ?? "Producto"}</td>
                    <td className="px-4 py-3"><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${item.className}`}>{item.label}</span></td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                         <Link href={`/dashboard/flows/${flow.id}`} className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline">
                           Abrir editor <Icon name="chevronRight" size={14} />
                         </Link>
                         <button
                           type="button"
                           onClick={() => setDuplicateTarget(flow)}
                           className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold text-muted hover:bg-primary-soft hover:text-primary"
                           title="Duplicar flujo"
                         >
                           <Icon name="copy" size={15} /> Duplicar
                         </button>
                         <button
                          type="button"
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget(flow);
                          }}
                          className="rounded-lg p-1.5 text-muted hover:bg-red-50 hover:text-red-700"
                          title="Eliminar flujo"
                        >
                          <Icon name="trash" size={17} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {showCreate ? <CreateFlowDialog products={products} onClose={() => setShowCreate(false)} /> : null}
      {duplicateTarget ? (
        <DuplicateFlowDialog
          source={duplicateTarget}
          products={products}
          flows={flows}
          onClose={() => setDuplicateTarget(null)}
        />
      ) : null}

      {deleteTarget ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-[2px]"
          onClick={() => {
            if (!deleting) {
              setDeleteTarget(null);
              setDeleteError(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-flow-title"
            aria-describedby="delete-flow-description"
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-md overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl"
          >
            <div className="p-6">
              <div className="flex items-start gap-4">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-600">
                  <Icon name="trash" size={21} />
                </div>
                <div className="min-w-0">
                  <h2 id="delete-flow-title" className="text-lg font-semibold tracking-tight">
                    Eliminar flujo
                  </h2>
                  <p id="delete-flow-description" className="mt-1.5 text-sm leading-6 text-muted">
                    Estás a punto de eliminar <span className="font-semibold text-foreground">&ldquo;{deleteTarget.name}&rdquo;</span> y todas sus versiones.
                    Esta acción es permanente y no se puede deshacer.
                  </p>
                  {deleteTarget.isPublished ? (
                    <p className="mt-2 text-xs font-medium text-amber-700">
                      Este flujo está publicado y dejará de ejecutarse después de eliminarlo.
                    </p>
                  ) : null}
                </div>
              </div>

              {deleteError ? (
                <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                  {deleteError}
                </div>
              ) : null}
            </div>

            <div className="flex justify-end gap-2 border-t border-border bg-background px-6 py-4">
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError(null);
                }}
                className="rounded-lg border border-border bg-surface px-4 py-2 text-sm font-medium hover:bg-surface-soft disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void removeFlow()}
                className="inline-flex min-w-36 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Icon name="trash" size={16} />
                {deleting ? "Eliminando…" : "Sí, eliminar"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function DuplicateFlowDialog({
  source,
  products,
  flows,
  onClose,
}: {
  source: FlowDTO;
  products: ProductDTO[];
  flows: FlowDTO[];
  onClose: () => void;
}) {
  const router = useRouter();
  const occupiedProductIds = new Set(
    flows.filter((flow) => flow.scope === "PRODUCT" && flow.productId).map((flow) => flow.productId),
  );
  const availableProducts = products.filter((product) => !occupiedProductIds.has(product.id));
  const [scope, setScope] = useState<"PRODUCT" | "GLOBAL">("GLOBAL");
  const [productId, setProductId] = useState(availableProducts[0]?.id ?? "");
  const [name, setName] = useState(`${source.name} (copia)`);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/flows/${source.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope,
          productId: scope === "PRODUCT" ? productId : undefined,
          name: scope === "GLOBAL" ? name : undefined,
        }),
      });
      const data = (await response.json()) as { error?: string; flow?: { id: string } };
      if (!response.ok || !data.flow) {
        setError(data.error ?? "No se pudo duplicar el flujo");
        return;
      }
      onClose();
      router.push(`/dashboard/flows/${data.flow.id}`);
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-[2px]" onClick={() => !saving && onClose()}>
      <form onSubmit={submit} onClick={(event) => event.stopPropagation()} className="w-full max-w-lg space-y-4 rounded-2xl border border-border bg-surface p-6 shadow-2xl">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary">
            <Icon name="copy" size={19} />
          </div>
          <div>
            <h2 className="text-lg font-semibold">Duplicar flujo</h2>
            <p className="mt-1 text-sm text-muted">
              Se copiarán bloques, conexiones, plantillas y posiciones de <span className="font-medium text-foreground">&ldquo;{source.name}&rdquo;</span>.
            </p>
          </div>
        </div>

        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Destino de la copia</span>
          <select value={scope} onChange={(event) => setScope(event.target.value as "PRODUCT" | "GLOBAL")} className={inputClass}>
            <option value="GLOBAL">Flujo global reutilizable</option>
            <option value="PRODUCT" disabled={availableProducts.length === 0}>Otro producto sin flujo</option>
          </select>
        </label>

        {scope === "PRODUCT" ? (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">Producto de destino</span>
            <select required value={productId} onChange={(event) => setProductId(event.target.value)} className={inputClass}>
              {availableProducts.map((product) => (
                <option key={product.id} value={product.id}>{product.name}</option>
              ))}
            </select>
            <span className="text-[11px] text-muted">Cada producto puede tener un solo flujo principal.</span>
          </label>
        ) : (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">Nombre de la copia</span>
            <input required minLength={2} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} className={inputClass} />
            <span className="text-[11px] text-muted">La copia global podrá reutilizarse dentro de otros diagramas.</span>
          </label>
        )}

        <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          La copia se creará como borrador. El estado publicado del flujo original no se copiará.
        </p>
        {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" disabled={saving} onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-sm disabled:opacity-50">Cancelar</button>
          <button type="submit" disabled={saving || (scope === "PRODUCT" && !productId)} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            <Icon name="copy" size={16} /> {saving ? "Duplicando…" : "Crear copia"}
          </button>
        </div>
      </form>
    </div>
  );
}

function CreateFlowDialog({ products, onClose }: { products: ProductDTO[]; onClose: () => void }) {
  const router = useRouter();
  const [scope, setScope] = useState<"PRODUCT" | "GLOBAL">("PRODUCT");
  const [productId, setProductId] = useState(products[0]?.id ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/flows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, productId: scope === "PRODUCT" ? productId : undefined, name, description }),
      });
      const data = (await response.json()) as { error?: string; flow?: { id: string } };
      if (!response.ok || !data.flow) { setError(data.error ?? "No se pudo crear el flujo"); return; }
      onClose();
      router.push(`/dashboard/flows/${data.flow.id}`);
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
      <form onSubmit={submit} onClick={(event) => event.stopPropagation()} className="w-full max-w-lg space-y-3 rounded-xl border border-border bg-surface p-6 shadow-xl">
        <h2 className="text-lg font-semibold">Nuevo flujo de venta</h2>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Tipo</span>
          <select value={scope} onChange={(event) => setScope(event.target.value as "PRODUCT" | "GLOBAL")} className={inputClass}>
            <option value="PRODUCT">Flujo de producto</option>
            <option value="GLOBAL">Flujo global reutilizable</option>
          </select>
        </label>
        {scope === "PRODUCT" ? (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">Producto</span>
            <select value={productId} onChange={(event) => setProductId(event.target.value)} className={inputClass}>
              {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
            </select>
          </label>
        ) : (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">Nombre del flujo global</span>
            <input required minLength={2} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} className={inputClass} />
          </label>
        )}
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Descripción (opcional)</span>
          <input value={description} onChange={(event) => setDescription(event.target.value)} className={inputClass} />
        </label>
        {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-sm">Cancelar</button>
          <button type="submit" disabled={saving || (scope === "PRODUCT" && !productId)} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {saving ? "Creando…" : "Crear flujo"}
          </button>
        </div>
      </form>
    </div>
  );
}
