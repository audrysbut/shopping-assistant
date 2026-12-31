import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/pure';
import { AppSyncSession, type SessionHandlers, type SessionState } from './appSync';
import { buildIceServers, type LabConfig } from './config';
import { encodeInvite, decodeInvite, type InvitePayload } from './invite';
import { RelayPool } from './relayPool';
import type { StoredAccount } from './accountStore';

const KIND = 25051;
const PRESENCE_MS = 5_000;

type Presence = { accountId: string; deviceId: string; invite: string; expiresAt: number; at: number };

export interface AutoSyncOptions {
  getConfig: () => LabConfig;
  getAccount: () => StoredAccount | null;
  getProfile: () => { accountId: string; deviceId: string; deviceName: string } | null;
  getSharedListIds: () => Promise<string[]>;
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
  private sharedSessions = new Map<string, { host: AppSyncSession; invite: InvitePayload; client?: AppSyncSession; clientInviteId?: string }>();
  private pool: RelayPool | null = null;
  private timer: any = null;
  private running = false;
  private kickInFlight = false;
  private opts: AutoSyncOptions;
  private seenEvents = new Set<string>();
  private latestPresenceByDevice = new Map<string, Presence>();
  private latestListPresence = new Map<string, Presence>();
  private activeInviteId: string | null = null;
  private sk = generateSecretKey();
  private pk = getPublicKey(this.sk);

  constructor(opts: AutoSyncOptions) { this.opts = opts; }

  start() {
    if (this.running) return;
    this.running = true;
    window.addEventListener('online', this.kick);
    document.addEventListener('visibilitychange', this.kick);
    this.timer = setInterval(() => { void this.kick(); void this.pushNow(); }, PRESENCE_MS);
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
    for (const s of this.sharedSessions.values()) { try{s.host?.stop();}catch{} try{s.client?.stop();}catch{} }
    this.sharedSessions.clear();
    this.opts.onState(null);
  }

  nudge = () => {
    void this.kick();
    void this.pushNow();
  };

  private async pushNow() {
    try {
      if (healthy(this.hostSession?.getState().phase)) await this.hostSession?.sendPayloadNow();
      if (this.hasHealthyClient()) await this.clientSession?.sendPayloadNow();
      for (const s of this.sharedSessions.values()) {
        if (s.client && healthy(s.client.getState().phase)) await s.client.sendPayloadNow();
        if (s.host && healthy(s.host?.getState().phase)) await s.host?.sendPayloadNow();
      }
    } catch {}
  }

  private emit() {
    const client = this.clientSession?.getState();
    const host = this.hostSession?.getState();
    const sharedClient = [...this.sharedSessions.values()].map(v => v.client?.getState()).find(s => s && healthy(s.phase));
    const sharedHost = [...this.sharedSessions.values()].map(v => v.host?.getState()).find(s => s && healthy(s.phase));
    this.opts.onState(healthy(client?.phase) ? client! : (sharedClient ?? sharedHost ?? (healthy(host?.phase) ? host! : (client ?? host ?? null))));
  }

  private topic(accountId: string) { return `shop-sync-${accountId.slice(0, 24)}`; }
  private listTopic(listId: string) { return `shop-list-${listId.slice(0, 24)}`; }
  private hasHealthyClient() { return healthy(this.clientSession?.getState().phase); }
  private hasHealthyShared(listId: string) { const e=this.sharedSessions.get(listId); return healthy(e?.client?.getState().phase); }

  private poolTopicsKey = '';
  private ensurePool(accountId: string, config: LabConfig, listIds: string[]) {
    const topics = [this.topic(accountId), ...listIds.map((id) => this.listTopic(id))].sort();
    const key = topics.join('|') + '|' + config.relays.join('|');
    const poolAny = this.pool as any;
    if (this.pool && this.poolTopicsKey === key && !poolAny.stopped) return;
    this.pool?.stop();
    this.poolTopicsKey = key;
    this.pool = new RelayPool({
      urls: config.relays,
      filter: { kinds: [KIND], '#d': topics },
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
      const listIds = await this.opts.getSharedListIds();
      this.ensurePool(profile.accountId, config, listIds);
      await this.ensureHost(profile, config);
      await this.publishPresence(profile.accountId);
      for (const listId of listIds) await this.ensureSharedHost(listId, profile, config);
      for (const listId of listIds) await this.publishListPresence(listId, profile.accountId);
      await this.maybeJoinPeer(profile, config);
      for (const listId of listIds) await this.maybeJoinSharedList(listId, profile, config);
      await this.pushNow();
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
      relays: config.relays, iceServers: buildIceServers(config), forceRelay: config.forceRelay,
      profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
      handlers: this.opts.handlers, now: Date.now(),
    });
  }

  private async ensureSharedHost(listId: string, profile: { accountId: string; deviceId: string; deviceName: string }, config: LabConfig) {
    const existing = this.sharedSessions.get(listId);
    const phase = existing?.host?.getState().phase;
    const ok = healthy(phase) && existing?.invite && existing.invite.exp > Date.now() + 30_000;
    if (ok) return;
    existing?.host.stop();
    const session = new AppSyncSession();
    session.subscribe(() => this.emit());
    const invite = session.beginHost({
      relays: config.relays, iceServers: buildIceServers(config), forceRelay: config.forceRelay,
      profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
      handlers: this.opts.handlers, now: Date.now(),
    });
    this.sharedSessions.set(listId, { host: session, invite, client: existing?.client, clientInviteId: existing?.clientInviteId });
  }

  private async publishPresence(accountId: string) {
    if (!this.pool || !this.hostInvite) return;
    const profile = this.opts.getProfile(); if (!profile) return;
    const content = JSON.stringify({ accountId, deviceId: profile.deviceId, invite: encodeInvite(this.hostInvite), expiresAt: this.hostInvite.exp, at: Date.now() } satisfies Presence);
    const ev = finalizeEvent({ kind: KIND, created_at: Math.floor(Date.now()/1000), tags: [['d', this.topic(accountId)]], content }, this.sk);
    await this.pool.publish(ev);
  }

  private async publishListPresence(listId: string, accountId: string) {
    if (!this.pool) return;
    const profile = this.opts.getProfile(); if (!profile) return;
    const entry = this.sharedSessions.get(listId); if (!entry?.invite) return;
    const content = JSON.stringify({ accountId, deviceId: profile.deviceId, listId, invite: encodeInvite(entry.invite), expiresAt: entry.invite.exp, at: Date.now() });
    const ev = finalizeEvent({ kind: KIND, created_at: Math.floor(Date.now()/1000), tags: [['d', this.listTopic(listId)]], content }, this.sk);
    await this.pool.publish(ev);
  }

  private async maybeJoinPeer(profile: { accountId: string; deviceId: string; deviceName: string }, config: LabConfig) {
    if (this.hasHealthyClient()) return;
    const candidates = [...this.latestPresenceByDevice.values()]
      .filter((p) => p.accountId === profile.accountId)
      .filter((p) => p.deviceId !== profile.deviceId)
      .filter((p) => p.expiresAt > Date.now() + 10_000)
      .filter((p) => profile.deviceId > p.deviceId)
      .sort((a,b)=>b.at-a.at);
    const peer = candidates[0]; if (!peer) return;
    const invite = decodeInvite(peer.invite);
    if (this.activeInviteId === invite.id && this.hasHealthyClient()) return;
    this.clientSession?.stop();
    const session = new AppSyncSession();
    this.clientSession = session;
    this.activeInviteId = invite.id;
    session.subscribe(() => this.emit());
    await session.join(invite, { iceServers: buildIceServers(config), forceRelay: config.forceRelay, profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName }, handlers: this.opts.handlers });
  }

  private async maybeJoinSharedList(listId: string, profile: { accountId: string; deviceId: string; deviceName: string }, config: LabConfig) {
    if (this.hasHealthyShared(listId)) return;
    const key = `${listId}:${profile.accountId}:${profile.deviceId}`;
    const candidates = [...this.latestListPresence.values()]
      .filter((p:any) => p.listId === listId)
      .filter((p) => !(p.accountId === profile.accountId && p.deviceId === profile.deviceId))
      .filter((p) => p.expiresAt > Date.now() + 10_000)
      .filter((p) => key > `${listId}:${p.accountId}:${p.deviceId}`)
      .sort((a,b)=>b.at-a.at);
    const peer:any = candidates[0]; if (!peer) return;
    const invite = decodeInvite(peer.invite);
    const existing = this.sharedSessions.get(listId);
    if (existing?.clientInviteId === invite.id && this.hasHealthyShared(listId)) return;
    existing?.client?.stop();
    const session = new AppSyncSession();
    if (existing) { existing.client = session; existing.clientInviteId = invite.id; }
    else { this.sharedSessions.set(listId, { host: null as any, invite: null as any, client: session, clientInviteId: invite.id }); }
    session.subscribe(() => this.emit());
    await session.join(invite, { iceServers: buildIceServers(config), forceRelay: config.forceRelay, profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName }, handlers: this.opts.handlers });
  }

  private async onEvent(ev: Event, _accountId: string) {
    try {
      if (!verifyEvent(ev) || this.seenEvents.has(ev.id)) return;
      this.seenEvents.add(ev.id);
      const msg:any = JSON.parse(ev.content);
      if (!msg || typeof msg.accountId !== 'string' || typeof msg.deviceId !== 'string') return;
      if (!msg.invite || typeof msg.at !== 'number' || typeof msg.expiresAt !== 'number') return;
      if (msg.expiresAt <= Date.now()) return;
      const my = this.opts.getProfile(); if (!my) return;
      if (msg.listId) {
        const prev = this.latestListPresence.get(`${msg.listId}:${msg.accountId}:${msg.deviceId}`);
        if (!prev || msg.at >= prev.at) this.latestListPresence.set(`${msg.listId}:${msg.accountId}:${msg.deviceId}`, msg);
        await this.maybeJoinSharedList(msg.listId, my, this.opts.getConfig());
      } else {
        if (msg.accountId !== my.accountId || msg.deviceId === my.deviceId) return;
        const prev = this.latestPresenceByDevice.get(msg.deviceId);
        if (!prev || msg.at >= prev.at) this.latestPresenceByDevice.set(msg.deviceId, msg);
        await this.maybeJoinPeer(my, this.opts.getConfig());
      }
    } catch {}
  }
}
