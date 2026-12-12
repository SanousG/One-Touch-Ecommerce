import { digest } from './security';

export const statusRank = { sent: 1, failed: 2, delivered: 3, read: 4, played: 5 } as const;
export type KnownStatus = keyof typeof statusRank;
export type Sender = { bsuid?: string; phone?: string };
type Payload = {
  TEXT: { wamid: string; timestamp: number; sender: Sender; body: string };
  INTERACTIVE: { wamid: string; timestamp: number; sender: Sender; replyType: string; optionId: string;
      interactiveType: string; selectedOptionId: string; contextWamid?: string };
  STATUS: { wamid: string; timestamp: number; status: KnownStatus; recipient?: Sender; participantKey: string; correlationId?: string };
  UNSUPPORTED: { category: string };
  UNKNOWN: { category: string };
};
type Route = {
  waba_id: string | null;
  phone_number_id: string | null;
};
type Event<K extends keyof Payload> = Route & { kind: K; dedupe_key: string; payload: Payload[K] };
export type InboundEvent = { [K in keyof Payload]: Event<K> }[keyof Payload];

export const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

const metaId = (value: unknown) => typeof value === 'string' && /^\d{1,32}$/.test(value) ? value : null;
const messageId = (value: unknown) =>
  typeof value === 'string' && /^wamid\.[!-~]{1,500}$/.test(value) ? value : null;
const timestamp = (value: unknown) =>
  typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : null;

export function isOptionId(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && value.isWellFormed() &&
    [...value].length <= max && [...value].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
}

function identity(phone: unknown, bsuid: unknown): Sender | undefined {
  const result: Sender = {};
  if (typeof phone === 'string' && /^\d{1,20}$/.test(phone)) result.phone = phone;
  if (typeof bsuid === 'string' && /^[!-~]{1,128}$/.test(bsuid)) result.bsuid = bsuid;
  return result.bsuid || result.phone ? result : undefined;
}

function event<K extends keyof Payload>(route: Route, kind: K, payload: Payload[K], key: unknown): Event<K> {
  const dedupe_key = digest(JSON.stringify([route.waba_id, route.phone_number_id, kind === 'INTERACTIVE' ? 'TEXT' : kind, key]));
  return { ...route, kind, dedupe_key, payload };
}

function quarantineEvent(route: Route, kind: 'UNSUPPORTED' | 'UNKNOWN', category: string, input: unknown): InboundEvent {
  const key = [category, digest(JSON.stringify(input ?? null))];
  return kind === 'UNKNOWN' ? event(route, 'UNKNOWN', { category }, key) : event(route, 'UNSUPPORTED', { category }, key);
}

function message(route: Route, input: unknown): InboundEvent {
  const item = asObject(input);
  if (typeof item?.type === 'string' && !['text', 'interactive', 'button'].includes(item.type)) {
    return quarantineEvent(route, 'UNSUPPORTED', 'message_type', input);
  }
  const wamid = messageId(item?.id);
  const time = timestamp(item?.timestamp);
  const sender = identity(item?.from, item?.from_user_id);
  if (item?.type === 'interactive' || item?.type === 'button') {
    const interactive = asObject(item.interactive);
    const replyType = item.type === 'button' ? 'template_button' : interactive?.type;
    if (replyType !== 'button_reply' && replyType !== 'list_reply' && replyType !== 'template_button' ||
        replyType === 'template_button' && item.type !== 'button') {
      return quarantineEvent(route, 'UNSUPPORTED', 'interactive_type', input);
    }
    const optionId = replyType === 'template_button' ? asObject(item.button)?.payload : asObject(interactive?.[replyType])?.id;
    const contextId = asObject(item.context)?.id;
    const contextWamid = messageId(contextId);
    const maxId = replyType === 'list_reply' ? 200 : 256;
    if (!wamid || time === null || !sender || contextId !== undefined && !contextWamid || !isOptionId(optionId, maxId)) {
      return quarantineEvent(route, 'UNKNOWN', 'malformed_interactive_reply', input);
    }
    return event(route, 'INTERACTIVE', { wamid, timestamp: time, sender, replyType, optionId,
      interactiveType: replyType, selectedOptionId: optionId,
      contextWamid: contextWamid ?? undefined }, wamid);
  }
  const body = asObject(item?.text)?.body;
  if (item?.type !== 'text' || !wamid || time === null || !sender || typeof body !== 'string' ||
      body.includes('\u0000') || !body.isWellFormed()) {
    return quarantineEvent(route, 'UNKNOWN', 'malformed_message', input);
  }
  return event(route, 'TEXT', { wamid, timestamp: time, sender, body }, wamid);
}

function status(route: Route, input: unknown): InboundEvent {
  const item = asObject(input);
  const wamid = messageId(item?.id);
  const time = timestamp(item?.timestamp);
  const name = item?.status;
  if (!wamid || time === null || typeof name !== 'string') {
    return quarantineEvent(route, 'UNKNOWN', 'malformed_status', input);
  }
  if (!Object.hasOwn(statusRank, name)) return quarantineEvent(route, 'UNSUPPORTED', 'status_type', input);
  const recipient = identity(item?.recipient_id, item?.recipient_user_id);
  const participant = identity(item?.recipient_participant_id, item?.recipient_participant_user_id);
  const participantKey = participant?.bsuid ?? participant?.phone ?? '';
  const opaque = item?.biz_opaque_callback_data;
  const correlationId = typeof opaque === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(opaque)
    ? opaque : undefined;
  const payload = { wamid, timestamp: time, status: name as KnownStatus, recipient, participantKey, correlationId };
  return event(route, 'STATUS', payload, [wamid, name, time, participantKey || recipient?.bsuid || recipient?.phone]);
}

export class InvalidEnvelope extends Error {}

export function normalize(input: unknown): InboundEvent[] {
  const envelope = asObject(input);
  if (envelope?.object !== 'whatsapp_business_account' || !Array.isArray(envelope.entry) || !envelope.entry.length) {
    throw new InvalidEnvelope();
  }
  const events: InboundEvent[] = [];
  function add(item: InboundEvent) {
    if (events.length === 250) throw new InvalidEnvelope();
    events.push(item);
  }

  for (const entryInput of envelope.entry) {
    const entry = asObject(entryInput);
    const accountRoute = { waba_id: metaId(entry?.id), phone_number_id: null };
    if (!Array.isArray(entry?.changes) || !entry.changes.length) {
      add(quarantineEvent(accountRoute, 'UNKNOWN', 'entry_without_changes', entryInput));
      continue;
    }
    for (const changeInput of entry.changes) {
      const change = asObject(changeInput);
      const value = asObject(change?.value);
      const route = { ...accountRoute, phone_number_id: metaId(asObject(value?.metadata)?.phone_number_id) };
      if (change?.field !== 'messages') {
        add(quarantineEvent(route, change && typeof change.field === 'string' ? 'UNSUPPORTED' : 'UNKNOWN',
          'change_field', changeInput));
        continue;
      }
      const messages = Array.isArray(value?.messages) ? value.messages : [];
      const statuses = Array.isArray(value?.statuses) ? value.statuses : [];
      for (const item of messages) add(message(route, item));
      for (const item of statuses) add(status(route, item));
      if (!messages.length && !statuses.length) add(quarantineEvent(route, 'UNKNOWN', 'empty_change', changeInput));
    }
  }
  return events;
}
