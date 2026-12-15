"use client";

import { useEffect, useState, type FormEvent } from "react";
import { inputClass } from "@/components/catalog/products-view";
import { Icon } from "@/components/ui/icon";
import {
  metaTemplateBodyLimit, metaTemplateCategories, type MetaTemplateInput, type MetaTemplatePage,
  type MetaTemplateSubmission, type OfficialMetaTemplate,
} from "@/lib/whatsapp/meta/template-types";

type Connection = { id: string; name: string; phone: string | null };
const primaryButton = "rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";
const secondaryButton = "rounded-lg border border-border px-4 py-2 text-sm font-medium hover:bg-background disabled:opacity-50";
const labelClass = "flex flex-col gap-1.5 text-xs font-medium text-muted";
const emptyPage: MetaTemplatePage = { templates: [], nextCursor: null };

function WhatsAppPreview({ body }: { body: string }) {
  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted">Vista previa en WhatsApp</p>
      <div className="min-h-36 rounded-xl border border-border bg-[#e5ddd5] p-4">
        <p className="ml-auto max-w-[92%] whitespace-pre-wrap break-words rounded-lg rounded-tr-none bg-[#dcf8c6] p-3 text-sm text-slate-900 shadow-sm">
          {body || "Escribe el contenido de la plantilla…"}
        </p>
      </div>
    </div>
  );
}

function Status({ value }: { value: string }) {
  const color = { APPROVED: "bg-emerald-50 text-emerald-700", PENDING: "bg-amber-50 text-amber-800",
    REJECTED: "bg-red-50 text-red-700" }[value] ?? "bg-surface-soft text-muted";
  return <span className={`rounded-full px-2 py-1 text-xs font-semibold ${color}`}>{value}</span>;
}

async function loadTemplates(endpoint: string, query = new URLSearchParams(), signal?: AbortSignal): Promise<MetaTemplatePage> {
  const response = await fetch(`${endpoint}?${query}`, { cache: "no-store", signal }).catch(() => null);
  const data = await response?.json().catch(() => null) as (MetaTemplatePage & { error?: string }) | null | undefined;
  if (!response?.ok || !Array.isArray(data?.templates)) throw new Error(data?.error ?? "No se pudo consultar Meta.");
  return data;
}

function TemplateForm({ endpoint, onConfirmed, onClose }: {
  endpoint: string;
  onConfirmed: (result: MetaTemplateSubmission) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<MetaTemplateInput>({ name: "", category: "UTILITY", language: "es", body: "" });
  const [busy, setBusy] = useState(false);
  const [needsCheck, setNeedsCheck] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || needsCheck) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form),
      });
      const data = await response.json() as MetaTemplateSubmission & { error?: string; code?: string };
      if (response.ok && data.template) {
        onConfirmed(data);
      } else {
        setNeedsCheck(response.status >= 500 || data.code === "IN_PROGRESS" || data.code === "DUPLICATE");
        setMessage(data.error ?? "No se pudo confirmar la creación. Comprueba en Meta.");
      }
    } catch {
      setNeedsCheck(true);
      setMessage("La respuesta no se confirmó. Comprueba en Meta antes de volver a enviar.");
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    setBusy(true);
    try {
      const { templates } = await loadTemplates(endpoint, new URLSearchParams({ name: form.name, language: form.language }));
      if (templates[0]) onConfirmed({ template: templates[0], existing: true });
      else {
        setNeedsCheck(false);
        setMessage("Meta todavía no muestra una plantilla con ese nombre e idioma. Si decides volver a enviar, se comprobará de nuevo primero.");
      }
    } catch {
      setMessage("No se pudo comprobar la plantilla. Intenta consultar de nuevo antes de enviar.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-5 rounded-xl border border-border bg-surface p-5 shadow-sm lg:grid-cols-2">
      <fieldset disabled={busy || needsCheck} className="space-y-3 disabled:opacity-70">
        <legend className="mb-2 text-lg font-semibold">Nueva plantilla oficial</legend>
        <label className={labelClass}>
          Nombre técnico
          <input required maxLength={128} pattern="[a-z0-9_]+" placeholder="pedido_listo"
            value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} className={inputClass} />
        </label>
        <label className={labelClass}>
          Categoría
          <select value={form.category} onChange={event => setForm({ ...form, category: event.target.value as MetaTemplateInput["category"] })}
            className={inputClass}>
            {metaTemplateCategories.map(category => <option key={category}>{category}</option>)}
          </select>
        </label>
        <label className={labelClass}>
          Idioma
          <input required maxLength={6} pattern="[a-z]{2,3}(_[A-Z]{2})?" placeholder="es"
            value={form.language} onChange={event => setForm({ ...form, language: event.target.value })} className={inputClass} />
          <span className="text-[11px]">Código de idioma de Meta, por ejemplo es, es_MX, en_US.</span>
        </label>
        <label className={labelClass}>
          Contenido del mensaje
          <textarea required rows={6} maxLength={metaTemplateBodyLimit} value={form.body}
            onChange={event => setForm({ ...form, body: event.target.value })}
            className={`${inputClass} h-auto resize-y py-2`} />
          <span className="text-[11px]">Solo texto estático, sin variables, botones ni archivos.</span>
        </label>
      </fieldset>
      <div className="flex flex-col gap-3">
        <WhatsAppPreview body={form.body} />
        {message ? <p role="status" className="text-sm text-muted">{message}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={secondaryButton}>Cancelar</button>
          {needsCheck ? (
            <button type="button" onClick={() => void check()} disabled={busy} className={primaryButton}>Comprobar en Meta</button>
          ) : (
            <button type="submit" disabled={busy} className={primaryButton}>{busy ? "Consultando Meta…" : "Enviar a revisión de Meta"}</button>
          )}
        </div>
      </div>
    </form>
  );
}

function OfficialCatalog({ connectionId, canCreate, onEditing }: {
  connectionId: string;
  canCreate: boolean;
  onEditing: (open: boolean) => void;
}) {
  const endpoint = `/api/admin/templates/meta/${encodeURIComponent(connectionId)}`;
  const [page, setPage] = useState<MetaTemplatePage>(emptyPage);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [confirmed, setConfirmed] = useState<MetaTemplateSubmission | null>(null);
  const [preview, setPreview] = useState<OfficialMetaTemplate | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadTemplates(endpoint, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [endpoint]);

  async function refresh(after?: string) {
    setError("");
    setLoading(true);
    try {
      const result = await loadTemplates(endpoint, after ? new URLSearchParams({ after }) : undefined);
      setPage(current => {
        if (!after) return result;
        const templates = new Map(current.templates.map(row => [row.id, row]));
        for (const row of result.templates) templates.set(row.id, row);
        return { templates: [...templates.values()], nextCursor: result.nextCursor };
      });
      if (!after) {
        setConfirmed(null);
        setPreview(null);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : "No se pudo consultar Meta.");
    } finally {
      setLoading(false);
    }
  }

  function openForm(open: boolean) {
    setEditing(open);
    onEditing(open);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={() => void refresh()} disabled={loading || editing} className={secondaryButton}>Actualizar</button>
        {canCreate ? (
          <button type="button" onClick={() => openForm(true)} disabled={editing || loading}
            className={`${primaryButton} inline-flex items-center gap-1.5`}><Icon name="plus" size={17} /> Nueva plantilla</button>
        ) : null}
      </div>
      {editing ? (
        <TemplateForm endpoint={endpoint} onClose={() => openForm(false)} onConfirmed={result => {
          setConfirmed(result);
          setPreview(result.template);
          setPage(current => ({ ...current, templates: [result.template, ...current.templates.filter(row => row.id !== result.template.id)] }));
          openForm(false);
        }} />
      ) : null}
      {confirmed ? (
        <p role="status" className="rounded-lg border border-border bg-surface px-4 py-3 text-sm">
          {confirmed.existing ? "Meta ya registra esta plantilla." : "Plantilla presentada a Meta."}{" "}
          <strong>{confirmed.template.name}</strong> · ID {confirmed.template.id} · <Status value={confirmed.template.status} />
        </p>
      ) : null}
      {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
      {loading ? <p role="status" className="text-sm text-muted">Consultando plantillas en Meta…</p> : null}
      {page.templates.length ? (
        <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-sm">
          <table className="w-full text-left text-sm">
            <thead className="bg-background text-xs uppercase tracking-wider text-muted">
              <tr>{["Nombre técnico", "Categoría", "Idioma", "Estado oficial", "ID de Meta", "Vista previa"].map(label =>
                <th key={label} scope="col" className="px-4 py-3 font-semibold">{label}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-border">
              {page.templates.map(template => (
                <tr key={template.id}>
                  <td className="px-4 py-3 font-medium">{template.name}</td>
                  <td className="px-4 py-3">{template.category}</td>
                  <td className="px-4 py-3">{template.language}</td>
                  <td className="px-4 py-3"><Status value={template.status} /></td>
                  <td className="whitespace-nowrap px-4 py-3 font-mono text-xs">{template.id}</td>
                  <td className="px-4 py-3">
                    <button type="button" disabled={!template.body} onClick={() => setPreview(template)}
                      className="font-medium text-primary hover:underline disabled:opacity-50" aria-label={`Ver cuerpo de ${template.name}`}>
                      Ver cuerpo
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : !loading && !error ? (
        <p className="rounded-xl border border-dashed border-border bg-surface p-8 text-center text-sm text-muted">Meta no devolvió plantillas para esta conexión.</p>
      ) : null}
      {page.nextCursor ? (
        <button type="button" disabled={loading || editing} onClick={() => void refresh(page.nextCursor ?? undefined)} className={secondaryButton}>Cargar más</button>
      ) : null}
      {preview?.body ? (
        <section className="max-w-lg space-y-3 rounded-xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="break-all text-sm font-semibold">{preview.name}</h2>
            <button type="button" onClick={() => setPreview(null)} className="text-sm text-muted hover:underline">Cerrar vista previa</button>
          </div>
          <WhatsAppPreview body={preview.body} />
        </section>
      ) : null}
    </div>
  );
}

export function MetaTemplateManager({ connections, canCreate }: { connections: Connection[]; canCreate: boolean }) {
  const [selection, setSelection] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const selected = connections.find(connection => connection.id === selection) ?? connections[0];
  return (
    <div className="flex flex-col gap-4">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Plantillas oficiales Meta</h1>
        <p className="mt-1 text-xs text-muted">Consulta y presenta plantillas de WhatsApp para el WABA asociado a la conexión seleccionada.</p>
      </header>
      {selected ? (
        <>
          <label className={`${labelClass} max-w-sm`}>
            Conexión Meta
            <select value={selected.id} disabled={editing} onChange={event => setSelection(event.target.value)} className={inputClass}>
              {connections.map(connection => (
                <option key={connection.id} value={connection.id}>{connection.name}{connection.phone ? ` · +${connection.phone}` : ""}</option>
              ))}
            </select>
          </label>
          <OfficialCatalog key={selected.id} connectionId={selected.id} canCreate={canCreate} onEditing={setEditing} />
        </>
      ) : (
        <p className="rounded-xl border border-dashed border-border bg-surface p-8 text-center text-sm text-muted">
          No hay conexiones Meta activas con credencial vigente disponibles para este negocio.
        </p>
      )}
    </div>
  );
}
