"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { inputClass } from "@/components/catalog/products-view";
import type { ManualOrderVariant } from "@/lib/commerce/types";

type Props = {
  conversationId: string;
  name: string;
  phone: string;
  suggestedIds: string[];
  onDone: () => void;
};

export function MetaManualOrder({ conversationId, name, phone, suggestedIds, onDone }: Props) {
  const endpoint = `/api/admin/conversations/${encodeURIComponent(conversationId)}/order`;
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<ManualOrderVariant[] | null>(null);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [customerName, setCustomerName] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; orderNumber: number } | null>(null);
  const pending = useRef(false);
  const operation = useRef<string | null>(null);
  const lines = (catalog ?? []).filter(row => Object.hasOwn(quantities, row.variantId));
  const total = lines.reduce((sum, row) => sum + Number(row.price) * quantities[row.variantId], 0);

  async function openOrder() {
    if (pending.current) return;
    setOpen(true);
    if (catalog) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      const data = await response.json() as { variants?: ManualOrderVariant[]; error?: string };
      if (!response.ok || !data.variants) {
        setError(data.error ?? "No se pudo cargar el catálogo");
        return;
      }
      setCatalog(data.variants);
      setQuantities(Object.fromEntries(data.variants
        .filter(row => row.available > 0 && suggestedIds.includes(row.variantId))
        .slice(0, 30).map(row => [row.variantId, 1])));
    } catch {
      setError("No se pudo cargar el catálogo. Vuelva a intentarlo.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !lines.length) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      operation.current ??= crypto.randomUUID();
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": operation.current },
        body: JSON.stringify({
          customerName, deliveryMode: "LOCAL", paymentMethod: "CASH_ON_DELIVERY",
          items: lines.map(row => ({ variantId: row.variantId, quantity: quantities[row.variantId] })),
        }),
      });
      const data = await response.json() as { order?: { id: string; orderNumber: number }; error?: string };
      if (!response.ok || !data.order) {
        setError(data.error ?? "No se pudo crear el pedido");
        return;
      }
      setCreated(data.order);
      setOpen(false);
      setQuantities({});
      setCatalog(null);
      operation.current = null;
      onDone();
    } catch {
      setError("No se pudo confirmar el resultado. Puede reintentar el mismo pedido.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 space-y-2">
      {created ? <Link className="block text-xs text-primary hover:underline" href={`/dashboard/orders/${created.id}`}>
        Ver pedido #{created.orderNumber}
      </Link> : null}
      {!open ? <button type="button" className="w-full rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-white"
        onClick={() => void openOrder()}>Crear pedido manual</button> : null}
      {open ? <form onSubmit={submit} className="space-y-2 rounded-lg border border-border p-3 text-xs">
        <label className="block">Nombre del cliente
          <input required maxLength={120} value={customerName} disabled={busy} className={inputClass}
            onChange={event => setCustomerName(event.target.value)} />
        </label>
        <p>WhatsApp del contacto: {phone}</p>
        {catalog ? <>
          <label className="block">Añadir producto y variante
            <select className={inputClass} value="" disabled={busy || lines.length >= 30} onChange={event => {
              const variantId = event.target.value;
              if (variantId) setQuantities(current => ({ ...current, [variantId]: 1 }));
            }}>
              <option value="">Seleccionar variante…</option>
              {catalog.filter(row => !Object.hasOwn(quantities, row.variantId)).map(row =>
                <option key={row.variantId} value={row.variantId} disabled={!row.available}>
                  {row.productName} · {row.variantName} · {row.sku} · S/ {row.price} · {row.available} disp.
                </option>)}
            </select>
          </label>
          {!catalog.some(row => row.available > 0) ? <p>No hay variantes disponibles.</p> : null}
          {lines.map(row => (
            <div key={row.variantId} className="space-y-1 border-b border-border pb-2">
              <p className="font-medium">{row.productName} · {row.variantName}</p>
              <p>S/ {row.price} por unidad · {row.available} disponibles</p>
              <label>Cantidad
                <input type="number" min={1} max={Math.min(row.available, 999)} required disabled={busy}
                  className="ml-2 w-16 rounded border border-border px-1"
                  value={quantities[row.variantId] || ""} onChange={event => {
                    const quantity = event.target.valueAsNumber || 0;
                    setQuantities(current => ({ ...current, [row.variantId]: quantity }));
                  }} />
              </label>
              <button type="button" disabled={busy} className="ml-2 text-red-700" onClick={() => {
                setQuantities(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== row.variantId)));
              }}>Quitar</button>
            </div>
          ))}
          <p>Total estimado: S/ {total.toFixed(2)}. Se revalidan precio y stock al confirmar.</p>
        </> : busy ? <p>Cargando catálogo…</p> : <button type="button" onClick={() => void openOrder()}>Reintentar carga</button>}
        {error ? <p role="alert" className="text-red-700">{error}</p> : null}
        <button type="submit" disabled={busy || !lines.length}
          className="rounded-lg bg-primary px-3 py-2 font-semibold text-white disabled:opacity-50">
          {busy && catalog ? "Creando…" : "Confirmar pedido"}
        </button>
        <button type="button" className="ml-2" disabled={busy} onClick={() => setOpen(false)}>Cerrar</button>
      </form> : null}
    </div>
  );
}
