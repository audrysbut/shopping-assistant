export interface LabConfig {
  relays: string[];
  stunUrls: string[];
  turnUrl: string;
  turnUsername: string;
  turnCredential: string;
  /** Test mode: only ICE relay candidates are allowed, so a connection proves TURN works. */
  forceRelay: boolean;
}

export const CONFIG_STORAGE_KEY = 'shopping-lab-config-v1';

export const PUBLIC_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
];

export const PUBLIC_STUN = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
];

export const LOCAL_TEST_RELAY = 'ws://localhost:8787';

function splitList(value: string | undefined, fallback: string[], allowEmpty = false): string[] {
  if (value === undefined) return fallback;
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length === 0 && !allowEmpty ? fallback : items;
}

export function defaultConfig(): LabConfig {
  const env = import.meta.env;
  return {
    relays: splitList(env.VITE_DEFAULT_RELAYS as string | undefined, PUBLIC_RELAYS),
    stunUrls: splitList(env.VITE_DEFAULT_STUN as string | undefined, PUBLIC_STUN, true),
    turnUrl: (env.VITE_TURN_URL as string | undefined) ?? '',
    turnUsername: (env.VITE_TURN_USERNAME as string | undefined) ?? '',
    turnCredential: (env.VITE_TURN_CREDENTIAL as string | undefined) ?? '',
    forceRelay: String(env.VITE_FORCE_RELAY ?? '').toLowerCase() === 'true',
  };
}

export function parseLines(text: string): string[] {
  return text
    .split(/\r?\n|,/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function normalizeConfig(input: Partial<LabConfig>): LabConfig {
  const defaults = defaultConfig();
  const validRelays = (input.relays ?? defaults.relays)
    .map((url) => url.trim())
    .filter((url) => /^wss?:\/\//i.test(url));
  const relays = validRelays.length > 0 ? validRelays : defaults.relays;
  return {
    relays: [...new Set(relays)],
    stunUrls: [
      ...new Set(
        (input.stunUrls ?? defaults.stunUrls)
          .map((url) => url.trim())
          .filter((url) => /^stuns?:/i.test(url)),
      ),
    ],
    turnUrl: (input.turnUrl ?? '').trim(),
    turnUsername: (input.turnUsername ?? '').trim(),
    turnCredential: (input.turnCredential ?? '').trim(),
    forceRelay: Boolean(input.forceRelay ?? defaults.forceRelay),
  };
}

export function loadConfig(): LabConfig {
  try {
    const raw = window.localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return defaultConfig();
    return normalizeConfig(JSON.parse(raw) as Partial<LabConfig>);
  } catch {
    return defaultConfig();
  }
}

export function saveConfig(config: LabConfig): void {
  const normalized = normalizeConfig(config);
  window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(normalized));
}

export function buildIceServers(config: LabConfig): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  if (config.stunUrls.length > 0) {
    servers.push({ urls: config.stunUrls });
  }
  if (/^turns?:/i.test(config.turnUrl)) {
    servers.push({
      urls: config.turnUrl,
      username: config.turnUsername || undefined,
      credential: config.turnCredential || undefined,
    });
  }
  return servers;
}

export function hasTurn(config: LabConfig): boolean {
  return /^turns?:/i.test(config.turnUrl);
}
