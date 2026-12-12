"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/ui/icon";
import { inputClass } from "@/components/catalog/products-view";
import { ConnectionsManager } from "@/components/whatsapp/connections-manager";
import type { CategoryDTO } from "@/lib/catalog/service";
import type { TemplateTypeDTO } from "@/lib/flows/types";
import type { ConnectionDTO } from "@/lib/whatsapp/service";
import type { CheckoutSettingsDTO } from "@/lib/tenants/checkout-settings";

type Settings = {
  id: string;
  name: string;
  slug: string;
  role: "OWNER" | "OPERATOR";
};

type ConnectionInfo = {
  provider: string;
  status: string;
  verifiedPhone: string | null;
  expectedPhone: string | null;
  providerLabel: string | null;
  webhookUrl: string | null;
} | null;

type ProviderOption = { kind: string; label: string; available: boolean };

type Props = {
  settings: Settings;
  checkoutSettings: CheckoutSettingsDTO;
  categories: CategoryDTO[];
  templateTypes: TemplateTypeDTO[];
  connection: ConnectionInfo;
  connections: ConnectionDTO[];
  providers: ProviderOption[];
  canEdit: boolean;
  webhookBaseConfigured: boolean;
};

type SectionId = "business" | "checkout" | "whatsapp" | "categories" | "templateTypes" | "store";

type IconName = "settings" | "chat" | "folder" | "tag" | "storefront";

const SECTIONS: Array<{ id: SectionId; icon: IconName; title: string; description: string; summary: string }> = [
  { id: "business", icon: "settings", title: "Datos del negocio", description: "Nombre y dirección de la tienda.", summary: "" },
  { id: "checkout", icon: "storefront", title: "Checkout, pagos y envíos", description: "Agencias, métodos de pago y adelanto para contraentrega.", summary: "" },
  { id: "whatsapp", icon: "chat", title: "Canal de WhatsApp", description: "Conexiones WasenderAPI y Meta WhatsApp Cloud API.", summary: "" },
  { id: "categories", icon: "folder", title: "Categorías del catálogo", description: "Agrupa los productos de la tienda.", summary: "" },
  { id: "templateTypes", icon: "tag", title: "Tipos de plantilla", description: "Crea tipos propios para organizar tus mensajes.", summary: "" },
  { id: "store", icon: "storefront", title: "Tienda", description: "Dominios, políticas y entregas.", summary: "Próximamente" },
];

function BusinessSection({ settings }: { settings: Settings }) {
  const router = useRouter();
  const canEdit = settings.role === "OWNER";
  const [name, setName] = useState(settings.name);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const response = await fetch("/api/admin/tenants/general", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) { setError(data.error ?? "No se pudo guardar"); return; }
      setSaved(true);
      router.refresh();
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted">Nombre del negocio</span>
        <input value={name} disabled={!canEdit} maxLength={60} onChange={(event) => setName(event.target.value)} className={inputClass} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted">Dirección de la tienda</span>
        <input value={settings.slug} disabled className={`${inputClass} opacity-70`} />
      </label>
      <p className="text-[11px] text-muted">El slug no cambia al renombrar. Solo el propietario (OWNER) puede modificar estos datos.</p>
      {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p> : null}
      {saved ? <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700">Datos guardados.</p> : null}
      {canEdit ? (
        <button type="submit" disabled={saving} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {saving ? "Guardando…" : "Guardar cambios"}
        </button>
      ) : null}
    </form>
  );
}

function WhatsappSection({
  connection,
  connections,
  providers,
  canEdit,
  webhookBaseConfigured,
}: {
  connection: ConnectionInfo;
  connections: ConnectionDTO[];
  providers: ProviderOption[];
  canEdit: boolean;
  webhookBaseConfigured: boolean;
}) {
  const phone = connection?.verifiedPhone ?? connection?.expectedPhone ?? null;
  const connected = connection?.status === "CONNECTED";
  const metaPending = connection?.provider === "META" && connection.status === "PENDING";

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-background p-4">
        <p className="text-[11px] font-medium uppercase tracking-wide text-muted">Número vinculado</p>
        <p className="mt-1 text-lg font-semibold">{phone ?? "Sin número registrado"}</p>
        <p className="mt-2 text-xs text-muted">
          {metaPending ? "Los identificadores de Meta se guardaron. El número oficial aún no se ha verificado."
            : "Este número se toma directamente de la sesión de WhatsApp conectada. Ya no se configura por separado."}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
          <div>
            <p className="font-medium text-muted">Estado</p>
            <p className={connected ? "text-emerald-700" : "text-amber-700"}>
              {metaPending ? "Registrada · Pendiente de verificación"
                : connection ? String(connection.status).replaceAll("_", " ").toLowerCase() : "Sin conexión"}
            </p>
          </div>
          <div>
            <p className="font-medium text-muted">Proveedor</p>
            <p>{connection?.providerLabel ?? "—"}</p>
          </div>
        </div>
        {connection?.webhookUrl ? (
          <div className="mt-3">
            <p className="mb-1 text-xs font-medium text-muted">URL del webhook</p>
            <code className="block break-all rounded-lg bg-surface p-2 text-[11px]">{connection.webhookUrl}</code>
          </div>
        ) : null}
      </div>
      <ConnectionsManager
        connections={connections}
        providers={providers}
        canEdit={canEdit}
        webhookBaseConfigured={webhookBaseConfigured}
      />
    </div>
  );
}

function CategoriesSection({ categories }: { categories: CategoryDTO[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) { setError(data.error ?? "No se pudo crear la categoría"); return; }
      setName("");
      router.refresh();
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <ul className="flex flex-wrap gap-2">
        {categories.length === 0 ? (
          <li className="text-xs text-muted">Aún no hay categorías.</li>
        ) : categories.map((category) => (
          <li key={category.id} className="rounded-full border border-border bg-background px-3 py-1 text-xs">
            {category.name}
          </li>
        ))}
      </ul>
      <form onSubmit={submit} className="space-y-3">
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Nueva categoría</span>
          <input required minLength={2} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} placeholder="Ej. Bebidas" className={inputClass} />
        </label>
        {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p> : null}
        <button type="submit" disabled={saving} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {saving ? "Creando…" : "Añadir categoría"}
        </button>
      </form>
    </div>
  );
}

function CheckoutSection({
  initial,
  canEdit,
}: {
  initial: CheckoutSettingsDTO;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [codPolicy, setCodPolicy] = useState(initial.codPolicy);
  const [advanceType, setAdvanceType] = useState(initial.codAdvanceType);
  const [advanceValue, setAdvanceValue] = useState(initial.codAdvanceValue);
  const [reservationMinutes, setReservationMinutes] = useState(String(initial.provisionalReservationMinutes));
  const [agencies, setAgencies] = useState(initial.agencies);
  const [paymentMethods, setPaymentMethods] = useState(initial.paymentMethods);
  const [agency, setAgency] = useState("");
  const [payment, setPayment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  function addUnique(value: string, values: string[], update: (items: string[]) => void) {
    const clean = value.trim();
    if (clean.length < 2 || values.some((item) => item.toLowerCase() === clean.toLowerCase())) return;
    update([...values, clean]);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const response = await fetch("/api/admin/tenants/checkout", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          codPolicy,
          codAdvanceType: advanceType,
          codAdvanceValue: advanceValue,
          provisionalReservationMinutes: Number(reservationMinutes),
          agencies,
          paymentMethods,
        }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) {
        setError(data.error ?? "No se pudo guardar");
        return;
      }
      setSaved(true);
      router.refresh();
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      <div className="space-y-2">
        <p className="text-xs font-semibold">Política de contraentrega</p>
        <select disabled={!canEdit} value={codPolicy} onChange={(event) => setCodPolicy(event.target.value as "IMMEDIATE" | "OPTIONAL" | "REQUIRED")} className={inputClass}>
          <option value="IMMEDIATE">Reservar sin adelanto</option>
          <option value="OPTIONAL">Adelanto opcional para reservar</option>
          <option value="REQUIRED">Adelanto obligatorio</option>
        </select>
      </div>

      {codPolicy !== "IMMEDIATE" ? <div className="space-y-2">
        <p className="text-xs font-semibold">Adelanto para contraentrega</p>
        <div className="grid grid-cols-[1fr_1fr] gap-2">
          <select disabled={!canEdit} value={advanceType} onChange={(event) => setAdvanceType(event.target.value as "FIXED" | "PERCENTAGE")} className={inputClass}>
            <option value="FIXED">Monto fijo (S/)</option>
            <option value="PERCENTAGE">Porcentaje (%)</option>
          </select>
          <input disabled={!canEdit} type="number" min="0.01" max={advanceType === "PERCENTAGE" ? 100 : 100000} step="0.01" value={advanceValue} onChange={(event) => setAdvanceValue(event.target.value)} className={inputClass} />
        </div>
      </div> : null}

      <label className="block space-y-2">
        <span className="text-xs font-semibold">Vigencia de reserva provisional (minutos)</span>
        <input disabled={!canEdit} type="number" min="5" max="1440" step="1" value={reservationMinutes} onChange={(event) => setReservationMinutes(event.target.value)} className={inputClass} />
      </label>

      <ConfigNameList
        title="Agencias para provincia"
        placeholder="Ej. Shalom"
        values={agencies}
        value={agency}
        setValue={setAgency}
        canEdit={canEdit}
        add={() => { addUnique(agency, agencies, setAgencies); setAgency(""); }}
        remove={(name) => setAgencies(agencies.filter((item) => item !== name))}
      />
      <ConfigNameList
        title="Métodos de pago digital"
        placeholder="Ej. Yape"
        values={paymentMethods}
        value={payment}
        setValue={setPayment}
        canEdit={canEdit}
        add={() => { addUnique(payment, paymentMethods, setPaymentMethods); setPayment(""); }}
        remove={(name) => setPaymentMethods(paymentMethods.filter((item) => item !== name))}
      />

      <p className="rounded-lg bg-amber-50 p-3 text-[11px] text-amber-800">
        Lima se procesa como delivery y provincia solicita agencia. La revisión automática del comprobante solo crea una reserva provisional; la confirmación bancaria final sigue siendo humana.
      </p>
      {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p> : null}
      {saved ? <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700">Configuración guardada.</p> : null}
      {canEdit ? <button type="submit" disabled={saving || paymentMethods.length === 0} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? "Guardando…" : "Guardar checkout"}</button> : null}
    </form>
  );
}

function ConfigNameList({
  title, placeholder, values, value, setValue, canEdit, add, remove,
}: {
  title: string;
  placeholder: string;
  values: string[];
  value: string;
  setValue: (value: string) => void;
  canEdit: boolean;
  add: () => void;
  remove: (value: string) => void;
}) {
  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold">{title}</p>
      <div className="flex flex-wrap gap-2">
        {values.length ? values.map((item) => (
          <span key={item} className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs">
            {item}
            {canEdit ? <button type="button" onClick={() => remove(item)} className="text-red-500" aria-label={`Quitar ${item}`}>×</button> : null}
          </span>
        )) : <span className="text-xs text-muted">Sin elementos configurados.</span>}
      </div>
      {canEdit ? (
        <div className="flex gap-2">
          <input value={value} maxLength={80} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} placeholder={placeholder} className={inputClass} />
          <button type="button" onClick={add} className="rounded-lg border border-border px-3 text-sm">Añadir</button>
        </div>
      ) : null}
    </div>
  );
}

function TemplateTypesSection({ templateTypes }: { templateTypes: TemplateTypeDTO[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState<TemplateTypeDTO | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function reset() {
    setEditing(null);
    setName("");
    setDescription("");
    setError(null);
  }

  function startEdit(type: TemplateTypeDTO) {
    setEditing(type);
    setName(type.name);
    setDescription(type.description ?? "");
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(
        editing ? `/api/admin/template-types/${editing.id}` : "/api/admin/template-types",
        {
          method: editing ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, description }),
        },
      );
      const data = (await response.json()) as { error?: string };
      if (!response.ok) { setError(data.error ?? "No se pudo guardar el tipo"); return; }
      reset();
      router.refresh();
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  async function remove(type: TemplateTypeDTO) {
    if (!window.confirm(`¿Eliminar el tipo "${type.name}"?`)) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/template-types/${type.id}`, { method: "DELETE" });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) { setError(data.error ?? "No se pudo eliminar el tipo"); return; }
      if (editing?.id === type.id) reset();
      router.refresh();
    } catch {
      setError("No se pudo conectar con el servidor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <ul className="space-y-2">
        {templateTypes.length === 0 ? (
          <li className="text-xs text-muted">Aún no hay tipos.</li>
        ) : templateTypes.map((type) => (
          <li key={type.id} className="flex items-start justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{type.name}</span>
                {type.isSystem ? (
                  <span className="rounded-full bg-surface-soft px-2 py-0.5 text-[10px] text-muted">Predeterminado</span>
                ) : null}
              </div>
              {type.description ? <p className="mt-0.5 text-[11px] text-muted">{type.description}</p> : null}
            </div>
            {type.isSystem ? null : (
              <div className="flex shrink-0 gap-1">
                <button type="button" onClick={() => startEdit(type)} className="rounded-lg p-1.5 text-muted hover:bg-surface-soft hover:text-primary" title="Editar tipo">
                  <Icon name="edit" size={15} />
                </button>
                <button type="button" onClick={() => remove(type)} disabled={saving} className="rounded-lg p-1.5 text-muted hover:bg-surface-soft hover:text-red-700 disabled:opacity-50" title="Eliminar tipo">
                  <Icon name="trash" size={15} />
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <form onSubmit={submit} className="space-y-3 border-t border-border pt-4">
        <p className="text-xs font-semibold">{editing ? "Editar tipo" : "Nuevo tipo"}</p>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Nombre del tipo</span>
          <input required minLength={2} maxLength={40} value={name} onChange={(event) => setName(event.target.value)} placeholder="Ej. Recordatorio" className={inputClass} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Descripción (opcional)</span>
          <input maxLength={160} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Ej. Mensajes para recordar una cita" className={inputClass} />
        </label>
        <p className="text-[11px] text-muted">Los tipos nuevos aparecen en Plantillas y en los bloques Mensaje de los flujos. Checkout está reservado.</p>
        {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p> : null}
        <div className="flex justify-end gap-2">
          {editing ? <button type="button" onClick={reset} className="rounded-lg border border-border px-4 py-2 text-sm">Cancelar</button> : null}
          <button type="submit" disabled={saving} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {saving ? "Guardando…" : editing ? "Guardar tipo" : "Añadir tipo"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function ConfigurationCards({ settings, checkoutSettings, categories, templateTypes, connection, connections, providers, canEdit, webhookBaseConfigured }: Props) {
  const [active, setActive] = useState<SectionId | null>(null);

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActive(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const summaries: Record<SectionId, string> = {
    business: settings.name,
    checkout: `${checkoutSettings.agencies.length} agencias · ${checkoutSettings.paymentMethods.length} pagos`,
    whatsapp: connection?.verifiedPhone ?? connection?.expectedPhone ?? "Sin conectar",
    categories: `${categories.length} ${categories.length === 1 ? "categoría" : "categorías"}`,
    templateTypes: `${templateTypes.length} ${templateTypes.length === 1 ? "tipo" : "tipos"}`,
    store: "Próximamente",
  };

  const activeSection = SECTIONS.find((section) => section.id === active);

  return (
    <>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {SECTIONS.map((section) => (
          <button
            key={section.id}
            type="button"
            onClick={() => setActive(section.id)}
            className="flex flex-col items-start rounded-xl border border-border bg-surface p-5 text-left shadow-sm transition hover:border-primary/40 hover:bg-background"
          >
            <div className="flex w-full items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Icon name={section.icon} size={20} className="text-primary" />
                <h2 className="text-sm font-semibold">{section.title}</h2>
              </div>
              <span className="text-primary" aria-hidden>→</span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-muted">{section.description}</p>
            <p className="mt-3 text-xs font-medium text-foreground">{summaries[section.id]}</p>
          </button>
        ))}
      </div>

      {active && activeSection ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={() => setActive(null)} role="presentation">
          <div
            className={`max-h-[90vh] w-full overflow-y-auto rounded-xl border border-border bg-surface p-6 shadow-xl ${active === "whatsapp" ? "max-w-3xl" : active === "templateTypes" ? "max-w-2xl" : "max-w-lg"}`}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-5 flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <Icon name={activeSection.icon} size={19} className="text-primary" />
                <div>
                  <h2 className="text-base font-semibold">{activeSection.title}</h2>
                  <p className="text-[11px] text-muted">{activeSection.description}</p>
                </div>
              </div>
              <button type="button" onClick={() => setActive(null)} aria-label="Cerrar" className="rounded-full px-2 text-xl leading-none text-muted hover:bg-background">×</button>
            </div>
            {active === "business" ? <BusinessSection settings={settings} /> : null}
            {active === "checkout" ? <CheckoutSection initial={checkoutSettings} canEdit={canEdit} /> : null}
            {active === "whatsapp" ? (
              <WhatsappSection
                connection={connection}
                connections={connections}
                providers={providers}
                canEdit={canEdit}
                webhookBaseConfigured={webhookBaseConfigured}
              />
            ) : null}
            {active === "categories" ? <CategoriesSection categories={categories} /> : null}
            {active === "templateTypes" ? <TemplateTypesSection templateTypes={templateTypes} /> : null}
            {active === "store" ? (
              <p className="rounded-lg border border-dashed border-border bg-background px-3 py-6 text-center text-xs text-muted">
                Dominios personalizados, políticas de tienda y métodos de entrega. Próximamente.
              </p>
            ) : null}
            <p className="mt-5 text-right text-[11px] text-muted">Clic fuera o Esc para cerrar</p>
          </div>
        </div>
      ) : null}
    </>
  );
}
