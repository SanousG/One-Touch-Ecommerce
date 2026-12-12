import { asObject } from './events';

export type GraphResult = { state: 'accepted'; wamid: string } |
  { state: 'template_required' | 'unconfirmed' | 'rate_limited' | 'unauthorized' | 'rejected' };

export function classifyGraphResult(status: number, value: unknown): GraphResult {
  const json = asObject(value);
  const code = asObject(json?.error)?.code;
  const messages = json?.messages;
  const wamid = Array.isArray(messages) ? asObject(messages[0])?.id : null;
  if (status >= 200 && status < 300 && typeof wamid === 'string' && /^wamid\.[!-~]{1,500}$/.test(wamid)) {
    return { state: 'accepted', wamid };
  }
  if (code === 131047) return { state: 'template_required' };
  if (status === 429 || code === 130429 || code === 131056) return { state: 'rate_limited' };
  if (status === 401 || status === 403 || code === 190) return { state: 'unauthorized' };
  if (status >= 400 && status < 500 && status !== 408) return { state: 'rejected' };
  return { state: 'unconfirmed' };
}
