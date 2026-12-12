"use client";

import { META_PRESET_IDS, metaOptions, type MetaDraft } from "@/lib/flows/meta-preview";

export function MetaMessageFields({ draft, onChange, inputClass }: {
  draft?: MetaDraft;
  onChange: (draft: MetaDraft | undefined) => void;
  inputClass: string;
}) {
  function changeType(type: string) {
    const body = [...(draft && draft.type !== "template" ? draft.body : "")].slice(0, type === "text" ? 4096 : 1024).join("");
    if (type === "text") onChange({ type, body });
    else if (type === "button") onChange({ type, body, buttons: [] });
    else if (type === "list") onChange({ type, body, header: "", button: "Ver opciones", sections: [] });
    else if (type === "template") onChange({ type, name: "", language: "es" });
    else onChange(undefined);
  }

  function edit(label: string, value: string, limit: number, set: (value: string) => void) {
    return <label className="flex flex-col gap-1 text-xs">
      {label}<input className={inputClass} value={value} maxLength={limit} onChange={event => set(event.target.value)} />
    </label>;
  }

  const newRow = () => ({ id: `op_${crypto.randomUUID()}`, title: "" });
  const assigned = new Set(draft ? metaOptions(draft).map(option => option.id) : []);

  function optionId(id: string, set: (id: string) => void) {
    return <label className="flex flex-col gap-1 text-xs">
      ID de respuesta
      <select className={inputClass} value={META_PRESET_IDS.some(preset => preset === id) ? id : "custom"}
        onChange={event => set(event.target.value === "custom" ? newRow().id : event.target.value)}>
        <option value="custom">Personalizado ({id})</option>
        {META_PRESET_IDS.map(preset => <option key={preset} value={preset}
          disabled={preset !== id && assigned.has(preset)}>{preset}</option>)}
      </select>
    </label>;
  }

  return <fieldset className="flex flex-col gap-2">
    <legend className="text-xs font-medium">Formato del mensaje</legend>
    <select aria-label="Formato del mensaje" className={inputClass} value={draft?.type ?? "legacy"}
      onChange={event => changeType(event.target.value)}>
      <option value="legacy">Texto existente (plantillas internas)</option>
      <option value="text">Texto Meta</option>
      <option value="button">Botones Meta</option>
      <option value="list">Lista Meta</option>
      <option value="template">Plantilla oficial Meta</option>
    </select>
    {draft && <p className="text-xs text-amber-700">Guarde como borrador para simular en el editor o en una conexión Meta de prueba.</p>}
    {draft?.type === "template" && <>
      {edit("Nombre aprobado", draft.name, 128, name => onChange({ ...draft, name }))}
      {edit("Idioma aprobado (p. ej. es_PE)", draft.language, 6, language => onChange({ ...draft, language }))}
      <p className="text-xs text-muted">El servidor debe autorizar ese mismo nombre e idioma. Sin parámetros ni archivos adjuntos.</p>
    </>}
    {draft && draft.type !== "template" && <>
      <label className="flex flex-col gap-1 text-xs">Cuerpo del mensaje
        <textarea className={inputClass} value={draft.body} maxLength={draft.type === "text" ? 4096 : 1024}
          onChange={event => onChange({ ...draft, body: event.target.value })} />
      </label>
    </>}
    {draft?.type === "button" && <>
      {draft.buttons.map(row => <div key={row.id} className="rounded border border-border p-2">
        {optionId(row.id, id => onChange({
          ...draft, buttons: draft.buttons.map(item => item.id === row.id ? { ...item, id } : item),
        }))}
        {edit("Etiqueta", row.title, 20, title => onChange({
          ...draft, buttons: draft.buttons.map(item => item.id === row.id ? { ...item, title } : item),
        }))}
        <button type="button" onClick={() => onChange({ ...draft, buttons: draft.buttons.filter(item => item.id !== row.id) })}>Quitar botón</button>
      </div>)}
      <button type="button" disabled={draft.buttons.length >= 3}
        onClick={() => onChange({ ...draft, buttons: [...draft.buttons, newRow()] })}>Añadir botón</button>
    </>}
    {draft?.type === "list" && <>
      {edit("Encabezado (opcional)", draft.header, 60, header => onChange({ ...draft, header }))}
      {edit("Etiqueta para abrir la lista", draft.button, 20, button => onChange({ ...draft, button }))}
      {draft.sections.map((section, index) => {
        const updateSection = (next: typeof section) => onChange({
          ...draft, sections: draft.sections.map((item, current) => current === index ? next : item),
        });
        return <fieldset key={index} className="rounded border border-border p-2">
          <legend className="text-xs">Sección {index + 1}</legend>
          {edit("Título de sección", section.title, 24, title => updateSection({ ...section, title }))}
          {section.rows.map(row => {
            const updateRow = (next: typeof row) => updateSection({
              ...section, rows: section.rows.map(item => item.id === row.id ? next : item),
            });
            return <div key={row.id} className="my-2 rounded border border-border p-2">
              {optionId(row.id, id => updateRow({ ...row, id }))}
              {edit("Opción", row.title, 24, title => updateRow({ ...row, title }))}
              {edit("Descripción (opcional)", row.description ?? "", 72, description => updateRow({ ...row, description }))}
              <button type="button" onClick={() => updateSection({ ...section, rows: section.rows.filter(item => item.id !== row.id) })}>Quitar opción</button>
            </div>;
          })}
          <button type="button" disabled={metaOptions(draft).length >= 10}
            onClick={() => updateSection({ ...section, rows: [...section.rows, newRow()] })}>Añadir opción</button>
          <button type="button" className="ml-2"
            onClick={() => onChange({ ...draft, sections: draft.sections.filter((_, current) => current !== index) })}>Quitar sección</button>
        </fieldset>;
      })}
      <button type="button" disabled={draft.sections.length >= 10}
        onClick={() => onChange({ ...draft, sections: [...draft.sections, { title: "", rows: [] }] })}>Añadir sección</button>
    </>}
  </fieldset>;
}
