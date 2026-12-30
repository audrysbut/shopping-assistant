import { describe, expect, it, vi } from 'vitest';
import {
  buildIceServers,
  defaultConfig,
  hasTurn,
  normalizeConfig,
  parseLines,
  type LabConfig,
} from '../../src/lib/config';

const base: LabConfig = {
  relays: ['wss://relay.example.com'],
  stunUrls: ['stun:stun.example.com:3478'],
  turnUrl: '',
  turnUsername: '',
  turnCredential: '',
  forceRelay: false,
};

describe('connectivity config', () => {
  it('parses newline- and comma-separated lists', () => {
    expect(parseLines('a\nb, c\r\n\n d ')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('normalizes relay and STUN URLs', () => {
    const config = normalizeConfig({
      ...base,
      relays: [' wss://relay.example.com ', 'wss://relay.example.com', 'http://not-allowed.example', ''],
      stunUrls: ['stun:stun.example.com:3478', 'not-a-stun', 'stun:stun2.example.com:3478'],
    });
    expect(config.relays).toEqual(['wss://relay.example.com']);
    expect(config.stunUrls).toEqual(['stun:stun.example.com:3478', 'stun:stun2.example.com:3478']);
  });

  it('falls back to defaults when no valid relay is supplied', () => {
    const config = normalizeConfig({ ...base, relays: ['http://bad.example'] });
    expect(config.relays.length).toBeGreaterThan(0);
    expect(config.relays.every((url) => url.startsWith('ws'))).toBe(true);
  });

  it('builds ICE servers for STUN only', () => {
    const servers = buildIceServers(base);
    expect(servers).toEqual([{ urls: ['stun:stun.example.com:3478'] }]);
    expect(hasTurn(base)).toBe(false);
  });

  it('adds TURN only when a valid turn/turns URL is configured', () => {
    const withTurn: LabConfig = {
      ...base,
      turnUrl: 'turns:turn.example.com:5349',
      turnUsername: 'user',
      turnCredential: 'secret',
    };
    expect(hasTurn(withTurn)).toBe(true);
    expect(buildIceServers(withTurn)).toEqual([
      { urls: ['stun:stun.example.com:3478'] },
      { urls: 'turns:turn.example.com:5349', username: 'user', credential: 'secret' },
    ]);
    const badTurn = { ...withTurn, turnUrl: 'https://turn.example.com' };
    expect(hasTurn(badTurn)).toBe(false);
    expect(buildIceServers(badTurn)).toHaveLength(1);
  });

  it('supports disabling STUN for local tests', () => {
    expect(buildIceServers({ ...base, stunUrls: [] })).toEqual([]);
  });

  it('lets an empty VITE_DEFAULT_STUN disable STUN while keeping relay fallback', () => {
    vi.stubEnv('VITE_DEFAULT_STUN', '');
    vi.stubEnv('VITE_DEFAULT_RELAYS', '');
    try {
      const config = defaultConfig();
      expect(config.stunUrls).toEqual([]);
      expect(config.relays.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
