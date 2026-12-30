import { describe, expect, it } from 'vitest';
import {
  createInvitePayload,
  decodeInvite,
  encodeInvite,
  extractInviteTokenFromHash,
  formatInviteCode,
  INVITE_TTL_MS,
  inviteLink,
  InviteError,
  isInviteExpired,
  parseInviteInput,
} from '../../src/lib/invite';

const PUBLIC_KEY = 'a'.repeat(64);
const NOW = 1_800_000_000_000;
const RELAYS = ['wss://relay.example.com', 'wss://relay2.example.com'];

function fixture(overrides: Partial<Parameters<typeof createInvitePayload>[0]> = {}) {
  return createInvitePayload({ publicKey: PUBLIC_KEY, relays: RELAYS, now: NOW, ...overrides });
}

describe('invite tokens', () => {
  it('creates a short-lived payload with sane defaults', () => {
    const invite = fixture();
    expect(invite.v).toBe(1);
    expect(invite.id).toMatch(/^[a-f0-9]{24}$/);
    expect(invite.pk).toBe(PUBLIC_KEY);
    expect(invite.relays).toEqual(RELAYS);
    expect(invite.exp).toBe(NOW + INVITE_TTL_MS);
    expect(formatInviteCode(invite)).toContain(invite.id.slice(0, 4));
  });

  it('round-trips through base64url encoding', () => {
    const invite = fixture();
    const token = encodeInvite(invite);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeInvite(token)).toEqual(invite);
  });

  it('caps TTL at 24 hours and deduplicates relays', () => {
    const invite = fixture({ relays: [...RELAYS, RELAYS[0]], ttlMs: 99 * 24 * 60 * 60 * 1000 });
    expect(invite.relays).toEqual(RELAYS);
    expect(invite.exp).toBe(NOW + 24 * 60 * 60 * 1000);
  });

  it('rejects an empty relay list', () => {
    expect(() => fixture({ relays: [] })).toThrow(InviteError);
  });

  it('builds a fragment link that survives base paths', () => {
    const invite = fixture();
    const url = inviteLink(invite, 'https://owner.github.io/shoping-assistant/');
    expect(url).toMatch(/^https:\/\/owner\.github\.io\/shoping-assistant\/#\/invite\/[A-Za-z0-9_-]+$/);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/shoping-assistant/');
    expect(extractInviteTokenFromHash(parsed.hash)).not.toBeNull();
  });

  it('parses full links, hash routes and raw tokens', () => {
    const invite = fixture();
    const url = inviteLink(invite, 'https://owner.github.io/shoping-assistant/');
    const token = encodeInvite(invite);
    expect(parseInviteInput(url)).toEqual(invite);
    expect(parseInviteInput(`#/invite/${token}`)).toEqual(invite);
    expect(parseInviteInput(token)).toEqual(invite);
    expect(parseInviteInput(`  ${url}  `)).toEqual(invite);
  });

  it('treats expiry as a separate check', () => {
    const invite = fixture({ ttlMs: 60_000 });
    expect(isInviteExpired(invite, NOW + 59_999)).toBe(false);
    expect(isInviteExpired(invite, NOW + 60_000)).toBe(true);
    expect(decodeInvite(encodeInvite(invite))).toEqual(invite);
  });

  it('rejects malformed tokens and non-invite links', () => {
    const token = encodeInvite(fixture());
    const forged = btoa(JSON.stringify({ v: 1, id: 'abc', pk: 'short', relays: ['https://bad'], exp: NOW }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    expect(() => decodeInvite('!!!not-base64!!!')).toThrow(InviteError);
    expect(() => decodeInvite('e30')).toThrow(InviteError);
    expect(() => decodeInvite(forged)).toThrow(InviteError);
    expect(token.length).toBeGreaterThan(100);
    expect(() => parseInviteInput('https://example.com/')).toThrow(/does not contain an invite/i);
    expect(() => parseInviteInput('not an invite')).toThrow(InviteError);
    expect(() => parseInviteInput('')).toThrow(InviteError);
  });

  it('rejects unknown versions and insecure relay schemes', () => {
    const invite = fixture();
    const future = encodeInvite({ ...invite, v: 2 } as never);
    expect(() => decodeInvite(future)).toThrow(/newer app version/i);
    const mixed = encodeInvite({ ...invite, relays: ['https://relay.example.com'] });
    expect(() => decodeInvite(mixed)).toThrow(/invalid relay hints/i);
  });
});
