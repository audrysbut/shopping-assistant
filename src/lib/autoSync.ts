import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/pure';
import { AppSyncSession, type SessionHandlers, type SessionState } from './appSync';
import { buildIceServers, type LabConfig } from './config';
import { encodeInvite, decodeInvite, type InvitePayload } from './invite';
import { RelayPool } from './relayPool';
import type { StoredAccount } from './accountStore';

const KIND = 25051;
const PRESENCE_MS = 15_000;

type Presence = { accountId: string; deviceId: string; invite: string; expiresAt: number; at: number };

export interface AutoSyncOptions {
  getConfig: () => LabConfig;
  getAccount: () => StoredAccount | null;
  getProfile: () => { accountId: string; deviceId: string; deviceName: string } | null;
  handlers: SessionHandlers;
  onState: (state: SessionState | null) => void;
}

function healthy(phase?: string) {
  return !!phase && !['idle', 'closed', 'error', 'expired', 'disconnected'].includes(phase);
}

export class AutoSyncManager {
  private hostSession: AppSyncSession | null = null;
  private hostInvite: InvitePayload | null = null;
  private clientSession: AppSyncSession | null = null;
  private pool: RelayPool | null = null;
  private timer: any = null;
  private running = false;
  private kickInFlight = false;
  private opts: AutoSyncOptions;
  private seenEvents = new Set<string>();
  private latestPresenceByDevice = new Map<string, Presence>();
  private activeInviteId: string | null = null;
  private activePeerDeviceId: string | null = null;
  private sk = generateSecretKey();
  private pk = getPublicKey(this.sk);

  constructor(opts: AutoSyncOptions) { this.opts = opts; }

  start() {
    if (this.running) return;
    this.running = true;
    window.addEventListener('online', this.kick);
    document.addEventListener('visibilitychange', this.kick);
    this.timer = setInterval(this.kick, PRESENCE_MS);
    void this.kick();
  }

  stop() {
    this.running = false;
    window.removeEventListener('online', this.kick);
    document.removeEventListener('visibilitychange', this.kick);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.pool?.stop(); this.pool = null;
    this.hostSession?.stop(); this.hostSession = null; this.hostInvite = null;
    this.clientSession?.stop(); this.clientSession = null;
    this.activeInviteId = null; this.activePeerDeviceId = null;
    this.opts.onState(null);
  }

  nudge = () => { void this.kick(); };

  private emit() {
    const client = this.clientSession?.getState();
    const host = this.hostSession?.getState();
    this.opts.onState(healthy(client?.phase) ? client! : (host ?? client ?? null));
  }

  private topic(accountId: string) { return `shop-sync-${accountId.slice(0, 24)}`; }

  private ensurePool(accountId: string, config: LabConfig) {
    if (this.pool) return;
    this.pool = new RelayPool({
      urls: config.relays,
      filter: { kinds: [KIND], '#d': [this.topic(accountId)] },
      onEvent: (ev) => void this.onEvent(ev as Event, accountId),
      onStatus: () => {},
    });
    this.pool.connect();
  }

  private kick = async () => {
    if (!this.running || this.kickInFlight || !navigator.onLine) return;
    const account = this.opts.getAccount(); const profile = this.opts.getProfile();
    if (!account || !profile) return;
    this.kickInFlight = true;
    try {
      const config = this.opts.getConfig();
      this.ensurePool(profile.accountId, config);
      await this.ensureHost(profile, config);
      await this.publishPresence(profile.accountId);
      await this.maybeJoinPeer(profile, config);
    } finally {
      this.kickInFlight = false;
    }
  };

  private async ensureHost(profile: { accountId: string; deviceId: string; deviceName: string }, config: LabConfig) {
    const phase = this.hostSession?.getState().phase;
    const hostHealthy = healthy(phase) && this.hostInvite && this.hostInvite.exp > Date.now() + 30_000;
    if (hostHealthy) return;

    this.hostSession?.stop();
    const session = new AppSyncSession();
    this.hostSession = session;
    session.subscribe(() => this.emit());
    this.hostInvite = session.beginHost({
      relays: config.relays,
      iceServers: buildIceServers(config),
      forceRelay: config.forceRelay,
      profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
      handlers: this.opts.handlers,
      now: Date.now(),
    });
  }

  private async publishPresence(accountId: string) {
    if (!this.pool || !this.hostInvite) return;
    const profile = this.opts.getProfile(); if (!profile) return;
    const content = JSON.stringify({
      accountId,
      deviceId: profile.deviceId,
      invite: encodeInvite(this.hostInvite),
      expiresAt: this.hostInvite.exp,
      at: Date.now(),
    } satisfies Presence);
    const ev = finalizeEvent({
      kind: KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', this.topic(accountId)]],
      content,
    }, this.sk);
    await this.pool.publish(ev);
  }

  private hasHealthyClient() { return healthy(this.clientSession?.getState().phase); }

  private async maybeJoinPeer(profile: { accountId: string; deviceId: string; deviceName: string }, config: LabConfig) {
    if (this.hasHealthyClient()) return;

    const candidates = [...this.latestPresenceByDevice.values()]
      .filter((p) => p.accountId === profile.accountId)
      .filter((p) => p.deviceId !== profile.deviceId)
      .filter((p) => p.expiresAt > Date.now() + 10_000)
      .filter((p) => profile.deviceId > p.deviceId) // deterministic joiner
      .sort((a, b) => b.at - a.at);

    const peer = candidates[0];
    if (!peer) return;

    const invite = decodeInvite(peer.invite);
    if (this.activeInviteId === invite.id && this.hasHealthyClient()) return;

    this.clientSession?.stop();
    const session = new AppSyncSession();
    this.clientSession = session;
    this.activePeerDeviceId = peer.deviceId;
    this.activeInviteId = invite.id;
    session.subscribe(() => this.emit());
    await session.join(invite, {
      iceServers: buildIceServers(config),
      forceRelay: config.forceRelay,
      profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
      handlers: this.opts.handlers,
    });
  }

  private async onEvent(ev: Event, accountId: string) {
    try {
      if (!verifyEvent(ev) || this.seenEvents.has(ev.id)) return;
      this.seenEvents.add(ev.id);
      const msg = JSON.parse(ev.content) as Presence;
      if (!msg || msg.accountId !== accountId) return;
      const myId = this.opts.getProfile()?.deviceId || '';
      if (!msg.deviceId || msg.deviceId === myId) return;
      if (!msg.invite || typeof msg.at !== 'number' || typeof msg.expiresAt !== 'number') return;
      if (msg.expiresAt <= Date.now()) return;
      const prev = this.latestPresenceByDevice.get(msg.deviceId);
      if (!prev || msg.at >= prev.at) this.latestPresenceByDevice.set(msg.deviceId, msg);
      const profile = this.opts.getProfile(); if (!profile) return;
      await this.maybeJoinPeer(profile, this.opts.getConfig());
    } catch {
      // ignore malformed presence
    }
  }
}
