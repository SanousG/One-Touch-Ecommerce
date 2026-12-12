import type { Provider } from "./types";
import { metaProfile } from "./meta/profile";
import { wasenderProvider } from "./providers/wasender/adapter";

/** El adaptador legado usa este contrato. Meta procesa HMAC y Graph en su propia cola. */
const providers = new Map<string, Provider>([[wasenderProvider.kind, wasenderProvider]]);
export const metaProviderLabel = "Meta WhatsApp Cloud API";

export function getProvider(kind: string): Provider | null {
  return providers.get(kind) ?? null;
}

export function listProviders(): Array<{
  kind: string;
  label: string;
  available: boolean;
  capabilities: Provider["capabilities"];
}> {
  return [
    {
      kind: "WASENDER",
      label: "WasenderAPI",
      available: true,
      capabilities: wasenderProvider.capabilities,
    },
    {
      kind: "META",
      label: metaProviderLabel,
      available: !!metaProfile(),
      capabilities: { text: true, image: false, video: false, audio: false, document: false, status: true, verify: false, webhook: true },
    },
  ];
}

export function requireProvider(kind: string): Provider {
  const provider = getProvider(kind);
  if (!provider || !provider.available) throw new Error(`El proveedor ${kind} no está disponible`);
  return provider;
}
