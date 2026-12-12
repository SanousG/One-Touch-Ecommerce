import { asObject, isOptionId } from './events';
import type { MetaTemplateDraft } from '../../flows/meta-preview';

function text(value: unknown, max: number, name: string, exact = false): string {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0') ||
      [...value].length > max || exact && value !== value.trim()) throw new Error(`Invalid ${name}`);
  return value;
}

function object(value: unknown) {
  const result = asObject(value);
  if (!result) throw new Error('Invalid message object');
  return result;
}

function items(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > max) throw new Error('Invalid option count');
  return value;
}

export type ApprovedMetaTemplate = MetaTemplateDraft;

export function metaMessage(input: unknown, approvedTemplate?: ApprovedMetaTemplate) {
  const message = object(input);
  if (message.type === "template") {
    if (!approvedTemplate || message.name !== approvedTemplate.name || message.language !== approvedTemplate.language) {
      throw new Error("Meta template is not approved for this operation");
    }
    return { type: "template", template: { name: approvedTemplate.name, language: { code: approvedTemplate.language } } };
  }
  if (message.type === 'text') return { type: 'text', text: { body: text(message.body, 4096, 'text body') } };
  if (message.type !== 'button' && message.type !== 'list') throw new Error('Invalid message type');
  const ids = new Set<string>();
  function option(value: unknown, maxId: number, maxTitle: number) {
    const row = object(value);
    const id = row.id;
    if (!isOptionId(id, maxId) || ids.has(id)) throw new Error('Invalid or duplicate option ID');
    ids.add(id);
    return { id, title: text(row.title, maxTitle, 'option title', true) };
  }
  const body = { text: text(message.body, 1024, 'interactive body') };
  const header = message.header === undefined || message.header === ''
    ? {} : { header: { type: 'text', text: text(message.header, 60, 'header') } };
  if (message.type === 'button') {
    const labels = new Set<string>();
    const buttons = items(message.buttons, 3).map(value => {
      const reply = option(value, 256, 20);
      if (labels.has(reply.title)) throw new Error('Duplicate button title');
      labels.add(reply.title);
      return { type: 'reply', reply };
    });
    return { type: 'interactive', interactive: { type: 'button', body, ...header, action: { buttons } } };
  }
  const sections = items(message.sections, 10).map(value => {
    const section = object(value);
    return {
      title: text(section.title, 24, 'section title'),
      rows: items(section.rows, 10).map(value => {
        const row = object(value);
        const reply = option(row, 200, 24);
        return row.description === undefined || row.description === ''
          ? reply : { ...reply, description: text(row.description, 72, 'row description') };
      }),
    };
  });
  if (ids.size > 10) throw new Error('Too many list rows');
  return {
    type: 'interactive',
    interactive: { type: 'list', body, ...header, action: { button: text(message.button, 20, 'list button'), sections } },
  };
}
