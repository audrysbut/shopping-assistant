export const INVITE_VERSION = 1;
export const INVITE_TTL_MS = 15 * 60 * 1000;
export const MAX_INVITE_TTL_MS = 24 * 60 * 60 * 1000;

export interface InvitePayload {
  v: 1;
  id: string;
  pk: string;
  relays: string[];
  exp: number;
}

export class InviteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InviteError';
  }
}

export function randomHex(bytes = 16): string {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return [...data].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InviteError('This invite code contains unexpected characters.');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new InviteError('This invite code is damaged.');
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function createInvitePayload(input: {
  publicKey: string;
  relays: string[];
  ttlMs?: number;
  now?: number;
}): InvitePayload {
  const now = input.now ?? Date.now();
  const ttl = Math.min(Math.max(input.ttlMs ?? INVITE_TTL_MS, 30_000), MAX_INVITE_TTL_MS);
  const relays = [...new Set(input.relays)].slice(0, 8);
  if (relays.length === 0) throw new InviteError('At least one Nostr relay is required.');
  return {
    v: INVITE_VERSION,
    id: randomHex(12),
    pk: input.publicKey,
    relays,
    exp: now + ttl,
  };
}

export function encodeInvite(payload: InvitePayload): string {
  const json = JSON.stringify(payload);
  return bytesToBase64Url(new TextEncoder().encode(json));
}

export function decodeInvite(token: string): InvitePayload {
  let parsed: unknown;
  try {
    const bytes = base64UrlToBytes(token.trim());
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof InviteError) throw error;
    throw new InviteError('This is not a valid invite code.');
  }
  if (!parsed || typeof parsed !== 'object') throw new InviteError('This is not a valid invite code.');
  const value = parsed as Record<string, unknown>;
  if (value.v !== INVITE_VERSION) throw new InviteError('This invite was created by a newer app version.');
  if (typeof value.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(value.id)) {
    throw new InviteError('This invite code is missing a valid invite ID.');
  }
  if (typeof value.pk !== 'string' || !/^[a-f0-9]{64}$/.test(value.pk)) {
    throw new InviteError('This invite code is missing a valid session key.');
  }
  if (!Array.isArray(value.relays)) throw new InviteError('This invite has no relay hints.');
  const relays = value.relays.filter(
    (relay): relay is string => typeof relay === 'string' && /^wss?:\/\/[^\s]+$/i.test(relay),
  );
  if (relays.length === 0 || relays.length > 8) throw new InviteError('This invite has invalid relay hints.');
  if (typeof value.exp !== 'number' || !Number.isFinite(value.exp)) {
    throw new InviteError('This invite has no valid expiry time.');
  }
  return { v: 1, id: value.id, pk: value.pk, relays: [...new Set(relays)], exp: value.exp };
}

export function isInviteExpired(payload: InvitePayload, now = Date.now()): boolean {
  return now >= payload.exp;
}

export function inviteLink(payload: InvitePayload, baseUrl: string): string {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${base}#/invite/${encodeInvite(payload)}`;
}

export function extractInviteTokenFromHash(hash: string): string | null {
  const match = /^#\/invite\/([^/?#]+)/.exec(hash);
  return match ? match[1] : null;
}

export function parseInviteInput(rawInput: string): InvitePayload {
  const input = rawInput.trim();
  if (!input) throw new InviteError('Nothing was scanned.');

  let token: string | null = null;
  if (input.startsWith('#/invite/')) {
    token = extractInviteTokenFromHash(input);
  } else if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new InviteError('This invite link is not a valid URL.');
    }
    token = extractInviteTokenFromHash(url.hash);
    if (!token) throw new InviteError('This link does not contain an invite.');
  } else {
    token = input;
  }

  if (!token) throw new InviteError('This link does not contain an invite.');
  return decodeInvite(decodeURIComponent(token));
}

export function formatInviteCode(payload: InvitePayload): string {
  return `${payload.id.slice(0, 4)}…${payload.id.slice(-4)} / ${payload.pk.slice(0, 8)}…${payload.pk.slice(-4)}`;
}
