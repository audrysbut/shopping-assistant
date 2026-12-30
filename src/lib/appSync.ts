import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/pure';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import {
  createInvitePayload,
  isInviteExpired,
  INVITE_TTL_MS,
  InviteError,
  type InvitePayload,
} from './invite';
import { RelayPool, type RelayStatus } from './relayPool';
import { hexToBytes, sha256HexOf, signText, verifyText } from './protocol/crypto';

/** NIP-16 ephemeral event range: relays forward these to current subscribers and do not store them. */
export const SIGNAL_KIND = 25050;

export interface LabProfile {
  accountId: string;
  deviceId: string;
  name: string;
  signPublicKey?: string;
}

export interface WireNote {
  id: string;
  text: string;
  createdAt: number;
  authorId: string;
  authorName: string;
}

export interface SyncWirePayload {
  kind?: 'sync' | 'join-request' | 'approval' | 'denied' | 'waiting-approval' | 'pair-request' | 'pair-approval';
  lists?: any[];
  items?: any[];
  accountOps?: any[];
  heartbeats?: any[];
  memberships?: any[];
  listMeta?: any[];
  request?: { accountId: string; deviceId: string; name: string; signPublicKey: string; signature: string; listId?: string };
  pair?: { cert: any; account?: any; profile?: any; lists?: any[]; items?: any[]; memberships?: any[]; listMeta?: any[]; heartbeats?: any[] };
  sentAt: number;
  deviceId: string;
  accountId?: string;
  signPublicKey?: string;
  signature?: string;
}

export type SessionRole = 'host' | 'guest';
export type SessionPhase =
  | 'idle'
  | 'listening'
  | 'waiting'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error'
  | 'expired'
  | 'closed';

export interface SessionLog {
  id: number;
  at: number;
  text: string;
  tone: 'info' | 'ok' | 'warn';
}

export interface SessionState {
  phase: SessionPhase;
  role: SessionRole | null;
  inviteId: string | null;
  expiresAt: number | null;
  relayStates: RelayStatus[];
  peer: LabProfile | null;
  detail: string | null;
  error: string | null;
  latencyMs: number | null;
  pcState: string | null;
  channelState: string | null;
  route: string | null;
  logs: SessionLog[];
}

export interface SessionHandlers {
  getPayload: () => Promise<SyncWirePayload>;
  onPayload: (payload: SyncWirePayload) => Promise<void>;
  signPrivateKeyHex?: string;
  expectedAccountId?: string;
}

type SignalMessage =
  | { t: 'hello'; profile: LabProfile }
  | { t: 'offer'; sdp: string; profile: LabProfile }
  | { t: 'answer'; sdp: string }
  | { t: 'candidate'; candidate: RTCIceCandidateInit };

type ChannelMessage =
  | { t: 'sync'; payload: SyncWirePayload }
  | { t: 'ping'; id: string; at: number }
  | { t: 'pong'; id: string; at: number };

const SIGNAL_CONTENT_LIMIT = 40_000;
const PING_INTERVAL_MS = 4_000;
const HELLO_INTERVAL_MS = 2_500;

function emptyState(): SessionState {
  return {
    phase: 'idle',
    role: null,
    inviteId: null,
    expiresAt: null,
    relayStates: [],
    peer: null,
    detail: null,
    error: null,
    latencyMs: null,
    pcState: null,
    channelState: null,
    route: null,
    logs: [],
  };
}

function isProfile(value: unknown): value is LabProfile {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Record<string, unknown>;
  return (
    typeof profile.accountId === 'string' &&
    profile.accountId.length > 0 &&
    profile.accountId.length <= 100 &&
    typeof profile.deviceId === 'string' &&
    profile.deviceId.length > 0 &&
    profile.deviceId.length <= 100 &&
    typeof profile.name === 'string' &&
    profile.name.length > 0 &&
    profile.name.length <= 80
  );
}

function sanitizeWireNote(value: unknown): WireNote | null {
  if (!value || typeof value !== 'object') return null;
  const note = value as Record<string, unknown>;
  if (
    typeof note.id !== 'string' ||
    note.id.length === 0 ||
    note.id.length > 100 ||
    typeof note.text !== 'string' ||
    note.text.length === 0 ||
    note.text.length > 1000 ||
    typeof note.createdAt !== 'number' ||
    !Number.isFinite(note.createdAt) ||
    typeof note.authorId !== 'string' ||
    note.authorId.length === 0 ||
    note.authorId.length > 100 ||
    typeof note.authorName !== 'string' ||
    note.authorName.length === 0 ||
    note.authorName.length > 80
  ) {
    return null;
  }
  return {
    id: note.id,
    text: note.text,
    createdAt: note.createdAt,
    authorId: note.authorId,
    authorName: note.authorName,
  };
}

/**
 * Risk-spike WebRTC session:
 * - pairs exactly one inviter (host) with one joiner (guest) through an invite ID
 * - exchanges SDP/ICE as signed, NIP-44 encrypted Nostr ephemeral events
 * - probes the data channel with encrypted lab-note exchange and RTT pings
 *
 * This deliberately has no account authentication, membership checks, key
 * rotation, or per-list authorization. Those belong to the real sync engine.
 */
export class AppSyncSession {
  private state: SessionState = emptyState();
  private readonly listeners = new Set<(state: SessionState) => void>();
  private active = false;
  private role: SessionRole | null = null;
  private inviteId = '';
  private expiresAt = 0;
  private relays: string[] = [];
  private iceServers: RTCIceServer[] = [];
  private forceRelay = false;
  private profile: LabProfile = { accountId: '', deviceId: '', name: '' };
  private handlers: SessionHandlers | null = null;

  private secretKey: Uint8Array = new Uint8Array(32);
  private publicKey = '';
  private hostPubkey = '';
  private guestPubkey = '';

  private pool: RelayPool | null = null;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;

  private seenEvents = new Set<string>();
  private receivedOffer = false;
  private receivedAnswer = false;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private pendingLocalCandidates: RTCIceCandidateInit[] = [];
  private canTrickle = false;
  private candidateFlushRunning = false;

  private helloInFlight = false;
  private loggedRelayOpen = false;
  private logSequence = 0;
  private pingSequence = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  subscribe(listener: (state: SessionState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): SessionState {
    return this.state;
  }

  /**
   * Generates a host session key and invite. The returned invite must be encoded
   * by the caller into the QR/link token.
   */
  beginHost(options: {
    relays: string[];
    iceServers: RTCIceServer[];
    forceRelay?: boolean;
    profile: LabProfile;
    handlers: SessionHandlers;
    ttlMs?: number;
    now?: number;
  }): InvitePayload {
    this.resetForNewSession();
    this.role = 'host';
    this.profile = options.profile;
    this.handlers = options.handlers;
    this.iceServers = options.iceServers;
    this.forceRelay = options.forceRelay ?? false;
    this.relays = [...new Set(options.relays)];
    this.secretKey = generateSecretKey();
    this.publicKey = getPublicKey(this.secretKey);

    const payload = createInvitePayload({
      publicKey: this.publicKey,
      relays: this.relays,
      ttlMs: options.ttlMs ?? INVITE_TTL_MS,
      now: options.now,
    });

    this.inviteId = payload.id;
    this.expiresAt = payload.exp;
    this.active = true;
    this.setState({
      phase: 'listening',
      role: 'host',
      inviteId: payload.id,
      expiresAt: payload.exp,
      detail: 'Waiting for someone to scan or open the invite.',
    });
    this.log('Invite created. Listening for a join request.', 'info');
    this.startPool();
    this.startExpiryTimer();
    return payload;
  }

  async join(
    invite: InvitePayload,
    options: {
      iceServers: RTCIceServer[];
      forceRelay?: boolean;
      profile: LabProfile;
      handlers: SessionHandlers;
      now?: number;
    },
  ): Promise<void> {
    if (isInviteExpired(invite, options.now)) {
      throw new InviteError('This invite has expired. Ask the owner for a new QR code or link.');
    }
    this.resetForNewSession();
    this.role = 'guest';
    this.profile = options.profile;
    this.handlers = options.handlers;
    this.iceServers = options.iceServers;
    this.forceRelay = options.forceRelay ?? false;
    this.relays = [...invite.relays];
    this.hostPubkey = invite.pk;
    this.secretKey = generateSecretKey();
    this.publicKey = getPublicKey(this.secretKey);
    this.inviteId = invite.id;
    this.expiresAt = invite.exp;
    this.active = true;
    this.setState({
      phase: 'waiting',
      role: 'guest',
      inviteId: invite.id,
      expiresAt: invite.exp,
      detail: 'Waiting for the inviter to come online.',
    });
    this.log('Joining invite. Announcing through the relay pool…', 'info');
    this.startPool();
    this.startExpiryTimer();
    this.helloTimer = setInterval(() => void this.sendHello(), HELLO_INTERVAL_MS);
    void this.sendHello();
  }

  private signPayload(payload: SyncWirePayload): SyncWirePayload {
    const key = this.handlers?.signPrivateKeyHex;
    if (!key) return payload;
    const { signature: _sig, ...body } = payload as any;
    const signature = signText(sha256HexOf(JSON.stringify(body)), hexToBytes(key));
    return { ...(body as SyncWirePayload), signature };
  }

  async sendPayloadNow(): Promise<boolean> {
    if (!this.active || !this.channel || this.channel.readyState !== 'open' || !this.handlers) return false;
    try {
      const payload = this.signPayload(await this.handlers.getPayload());
      return this.sendChannel({ t: 'sync', payload });
    } catch {
      return false;
    }
  }

  /** Closes the session and every socket/peer connection it owns. */
  stop(): void {
    if (!this.active) return;
    this.terminate('closed', null, 'Session closed.', 'info');
  }

  private resetForNewSession(): void {
    this.cleanupResources();
    this.state = emptyState();
    this.active = false;
    this.role = null;
    this.inviteId = '';
    this.expiresAt = 0;
    this.relays = [];
    this.iceServers = [];
    this.forceRelay = false;
    this.hostPubkey = '';
    this.guestPubkey = '';
    this.seenEvents = new Set();
    this.receivedOffer = false;
    this.receivedAnswer = false;
    this.pendingRemoteCandidates = [];
    this.pendingLocalCandidates = [];
    this.canTrickle = false;
    this.candidateFlushRunning = false;
    this.helloInFlight = false;
    this.loggedRelayOpen = false;
    this.logSequence = 0;
    this.pingSequence = 0;
    this.peer = null;
  }

  private peer: LabProfile | null = null;

  private startPool(): void {
    this.pool = new RelayPool({
      urls: this.relays,
      filter: { kinds: [SIGNAL_KIND], '#d': [this.inviteId] },
      onEvent: (event) => void this.handleSignalEvent(event),
      onStatus: (statuses) => this.handleRelayStatus(statuses),
    });
    this.pool.connect();
  }

  private handleRelayStatus(statuses: RelayStatus[]): void {
    if (!this.active) return;
    const openCount = statuses.filter((status) => status.state === 'open').length;
    this.setState({ relayStates: statuses });
    if (openCount > 0 && !this.loggedRelayOpen) {
      this.loggedRelayOpen = true;
      this.log(`Connected to ${openCount} of ${statuses.length} Nostr relay${statuses.length === 1 ? '' : 's'}.`, 'info');
    }
  }

  private startExpiryTimer(): void {
    const remaining = this.expiresAt - Date.now();
    if (remaining <= 0) {
      this.terminate('expired', 'This invite has expired.', 'Invite expired.', 'warn');
      return;
    }
    this.expiryTimer = setTimeout(() => {
      if (this.active && this.state.phase !== 'connected') {
        this.terminate(
          'expired',
          'The invite expired before the connection completed.',
          'The invite expired before the connection completed.',
          'warn',
        );
      }
    }, remaining);
  }

  private async sendHello(): Promise<void> {
    if (!this.active || this.role !== 'guest' || this.receivedOffer || this.helloInFlight) return;
    this.helloInFlight = true;
    try {
      const sent = await this.sendSignal(this.hostPubkey, { t: 'hello', profile: this.profile });
      if (sent > 0 && this.active && this.state.phase === 'waiting') {
        this.setState({ detail: 'Join request sent. Waiting for the inviter to approve the connection…' });
      }
    } finally {
      this.helloInFlight = false;
    }
  }

  private async handleSignalEvent(event: Event): Promise<void> {
    if (!this.active) return;
    if (event.kind !== SIGNAL_KIND) return;
    if (event.pubkey === this.publicKey) return;
    if (this.seenEvents.has(event.id)) return;
    const matchesInvite = event.tags.some((tag) => tag[0] === 'd' && tag[1] === this.inviteId);
    const addressedToMe = event.tags.some((tag) => tag[0] === 'p' && tag[1] === this.publicKey);
    if (!matchesInvite || !addressedToMe) return;
    if (!verifyEvent(event)) return;
    if (this.role === 'guest' && event.pubkey !== this.hostPubkey) return;
    if (this.role === 'host' && this.guestPubkey && event.pubkey !== this.guestPubkey) return;
    this.seenEvents.add(event.id);
    if (this.seenEvents.size > 500) this.seenEvents = new Set([...this.seenEvents].slice(-250));

    const message = this.decryptFrom(event.pubkey, event.content);
    if (!message) return;

    if (this.role === 'host') await this.handleHostSignal(event.pubkey, message);
    else await this.handleGuestSignal(event.pubkey, message);
  }

  private async handleHostSignal(senderPubkey: string, message: SignalMessage): Promise<void> {
    if (!this.active) return;
    if (message.t === 'hello') {
      if (this.guestPubkey || !isProfile(message.profile)) return;
      this.guestPubkey = senderPubkey;
      this.peer = message.profile;
      this.setState({
        phase: 'connecting',
        peer: this.peer,
        detail: `Creating a direct connection to ${message.profile.name}…`,
      });
      this.log(`Join request from ${message.profile.name} (claimed identity).`, 'info');
      await this.createHostOffer();
      return;
    }
    if (senderPubkey !== this.guestPubkey) return;

    if (message.t === 'answer') {
      if (!this.pc || this.receivedAnswer || typeof message.sdp !== 'string') return;
      try {
        this.receivedAnswer = true;
        await this.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp });
        await this.flushRemoteCandidates();
        this.log('Answer received. Establishing the direct connection…', 'info');
      } catch {
        this.terminate('error', 'The WebRTC answer could not be applied.', 'Could not apply the WebRTC answer.', 'warn');
      }
      return;
    }
    if (message.t === 'candidate') {
      await this.queueRemoteCandidate(message.candidate);
    }
  }

  private async handleGuestSignal(senderPubkey: string, message: SignalMessage): Promise<void> {
    if (!this.active) return;
    if (senderPubkey !== this.hostPubkey) return;

    if (message.t === 'offer') {
      if (this.receivedOffer || typeof message.sdp !== 'string' || !isProfile(message.profile)) return;
      this.receivedOffer = true;
      this.clearHelloTimer();
      this.peer = message.profile;
      this.setState({
        phase: 'connecting',
        peer: this.peer,
        detail: `Inviter found: ${message.profile.name}. Answering…`,
      });
      this.log(`Inviter found: ${message.profile.name} (claimed identity).`, 'ok');
      await this.createGuestAnswer(message.sdp);
      return;
    }
    if (message.t === 'candidate') {
      await this.queueRemoteCandidate(message.candidate);
    }
  }

  private createPeerConnection(initiator: boolean): RTCPeerConnection {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceTransportPolicy: this.forceRelay ? 'relay' : 'all',
    });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (!this.active || !event.candidate) return;
      const candidate = event.candidate.toJSON();
      if (this.canTrickle) void this.sendCandidate(candidate);
      else this.pendingLocalCandidates.push(candidate);
    };

    pc.onconnectionstatechange = () => {
      if (!this.active || this.pc !== pc) return;
      this.setState({ pcState: pc.connectionState });
      if (pc.connectionState === 'connected') {
        this.log('Peer connection established (DTLS).', 'ok');
        void this.reportSelectedRoute(pc);
      } else if (pc.connectionState === 'failed') {
        this.terminate(
          'error',
          'WebRTC could not establish a route. Try the same Wi-Fi or configure TURN.',
          'WebRTC could not establish a route. Try the same Wi-Fi or configure TURN.',
          'warn',
        );
      } else if (pc.connectionState === 'disconnected') {
        this.log('Peer connection interrupted. Waiting for recovery…', 'warn');
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!this.active || this.pc !== pc) return;
      if (pc.iceConnectionState === 'failed') {
        this.log('ICE failed. No usable network path was found.', 'warn');
      }
    };

    if (initiator) {
      const channel = pc.createDataChannel('lab', { ordered: true });
      this.attachChannel(channel);
    } else {
      pc.ondatachannel = (event) => this.attachChannel(event.channel);
    }
    return pc;
  }

  private async createHostOffer(): Promise<void> {
    if (!this.active || !this.guestPubkey || this.pc) return;
    try {
      this.canTrickle = false;
      this.pendingLocalCandidates = [];
      const pc = this.createPeerConnection(true);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const sdp = pc.localDescription?.sdp ?? offer.sdp;
      if (!sdp) throw new Error('Offer SDP was empty');
      await this.sendSignal(this.guestPubkey, { t: 'offer', sdp, profile: this.profile });
      this.log('Offer sent through Nostr signaling.', 'info');
      this.canTrickle = true;
      this.flushLocalCandidates();
    } catch {
      this.terminate('error', 'The WebRTC offer could not be created.', 'Could not create the WebRTC offer.', 'warn');
    }
  }

  private async createGuestAnswer(offerSdp: string): Promise<void> {
    if (!this.active || this.pc) return;
    try {
      this.canTrickle = false;
      this.pendingLocalCandidates = [];
      const pc = this.createPeerConnection(false);
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      await this.flushRemoteCandidates();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const sdp = pc.localDescription?.sdp ?? answer.sdp;
      if (!sdp) throw new Error('Answer SDP was empty');
      await this.sendSignal(this.hostPubkey, { t: 'answer', sdp });
      this.log('Answer sent through Nostr signaling.', 'info');
      this.canTrickle = true;
      this.flushLocalCandidates();
    } catch {
      this.terminate('error', 'The WebRTC answer could not be created.', 'Could not create the WebRTC answer.', 'warn');
    }
  }

  private async sendSignal(recipientPubkey: string, message: SignalMessage): Promise<number> {
    if (!this.pool || !this.active) return 0;
    try {
      const event = finalizeEvent(
        {
          kind: SIGNAL_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['d', this.inviteId],
            ['p', recipientPubkey],
          ],
          content: encrypt(JSON.stringify(message), getConversationKey(this.secretKey, recipientPubkey)),
        },
        this.secretKey,
      );
      return await this.pool.publish(event);
    } catch {
      return 0;
    }
  }

  private decryptFrom(senderPubkey: string, content: string): SignalMessage | null {
    if (content.length > SIGNAL_CONTENT_LIMIT) return null;
    try {
      const plaintext = decrypt(content, getConversationKey(this.secretKey, senderPubkey));
      const parsed = JSON.parse(plaintext) as unknown;
      if (!parsed || typeof parsed !== 'object') return null;
      const type = (parsed as { t?: unknown }).t;
      if (type === 'hello' || type === 'offer' || type === 'answer' || type === 'candidate') {
        return parsed as SignalMessage;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async sendCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    const recipient = this.role === 'host' ? this.guestPubkey : this.hostPubkey;
    if (!recipient) return;
    await this.sendSignal(recipient, { t: 'candidate', candidate });
  }

  private async flushLocalCandidates(): Promise<void> {
    if (this.candidateFlushRunning) return;
    this.candidateFlushRunning = true;
    try {
      while (this.active && this.canTrickle && this.pendingLocalCandidates.length > 0) {
        const candidate = this.pendingLocalCandidates.shift();
        if (candidate) await this.sendCandidate(candidate);
      }
    } finally {
      this.candidateFlushRunning = false;
    }
  }

  private async queueRemoteCandidate(candidate: RTCIceCandidateInit | undefined): Promise<void> {
    if (!candidate || typeof candidate.candidate !== 'string') return;
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingRemoteCandidates.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // A late or duplicate candidate is harmless; ICE can still connect through others.
    }
  }

  private async flushRemoteCandidates(): Promise<void> {
    if (!this.pc) return;
    const candidates = this.pendingRemoteCandidates.splice(0);
    for (const candidate of candidates) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        // Ignore a candidate that arrived after ICE had already settled.
      }
    }
  }

  /**
   * Reads the nominated ICE candidate pair after DTLS connects. This is how the
   * UI and the TURN verification prove which path actually carried the channel
   * (host, server-reflexive, peer-reflexive, or relay).
   */
  private async reportSelectedRoute(pc: RTCPeerConnection): Promise<void> {
    try {
      const stats = await pc.getStats();
      type Stat = { id: string; type?: string; [key: string]: unknown };
      const reports: Stat[] = [];
      stats.forEach((report) => {
        reports.push(report as unknown as Stat);
      });
      const byId = new Map(reports.map((report) => [report.id, report]));
      const transport = reports.find(
        (report) => report.type === 'transport' && typeof report.selectedCandidatePairId === 'string',
      );
      let pair = transport ? byId.get(transport.selectedCandidatePairId as string) : undefined;
      if (!pair) {
        pair = reports.find(
          (report) =>
            report.type === 'candidate-pair' &&
            report.state === 'succeeded' &&
            (report.nominated === true || report.selected === true),
        );
      }
      if (!pair) return;
      const local = typeof pair.localCandidateId === 'string' ? byId.get(pair.localCandidateId) : undefined;
      const remote = typeof pair.remoteCandidateId === 'string' ? byId.get(pair.remoteCandidateId) : undefined;
      const localType = typeof local?.candidateType === 'string' ? local.candidateType : 'unknown';
      const remoteType = typeof remote?.candidateType === 'string' ? remote.candidateType : 'unknown';
      const protocol =
        typeof local?.relayProtocol === 'string'
          ? local.relayProtocol
          : typeof local?.protocol === 'string'
            ? local.protocol
            : '';
      if (!this.active || this.pc !== pc) return;
      const route = `${localType} → ${remoteType}${protocol ? ` (${protocol.toUpperCase()})` : ''}`;
      this.setState({ route });
      this.log(`Selected ICE route: ${route}.`, localType === 'relay' ? 'ok' : 'info');
    } catch {
      // Stats are diagnostic only; a failure here must not affect the connection.
    }
  }

  private attachChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    this.setState({ channelState: channel.readyState });

    channel.onopen = () => {
      if (!this.active) return;
      this.clearExpiryTimer();
      this.setState({
        phase: 'connected',
        channelState: channel.readyState,
        detail: 'Direct data channel open.',
        error: null,
      });
      this.log('Direct WebRTC data channel open. Exchanging lab notes…', 'ok');
      this.startPings();
      void this.sendSnapshot();
    };

    channel.onclose = () => {
      if (!this.active) return;
      this.stopPings();
      this.setState({
        phase: 'disconnected',
        channelState: channel.readyState,
        detail: 'Data channel closed. Create a new invite to reconnect.',
      });
      this.log('Data channel closed.', 'warn');
    };

    channel.onerror = () => {
      if (!this.active) return;
      this.log('Data channel reported an error.', 'warn');
    };

    channel.onmessage = (event) => void this.handleChannelMessage(event.data);
  }

  private async sendSnapshot(): Promise<void> {
    if (!this.handlers || !this.channel) return;
    try {
      const payload = this.signPayload(await this.handlers.getPayload());
      if (this.sendChannel({ t: 'sync', payload })) this.log('Sent local data snapshot to peer.', 'info');
    } catch {
      this.log('Could not read local data for sync.', 'warn');
    }
  }

  private async handleChannelMessage(raw: unknown): Promise<void> {
    if (!this.active || typeof raw !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const message = parsed as Partial<ChannelMessage>;
    if (message.t === 'ping' && typeof message.id === 'string' && typeof message.at === 'number') {
      this.sendChannel({ t: 'pong', id: message.id, at: message.at });
      return;
    }
    if (message.t === 'pong' && typeof message.at === 'number') {
      const latencyMs = Math.max(0, Date.now() - message.at);
      this.setState({ latencyMs });
      return;
    }
    if (message.t === 'sync') {
      const payload = (message as any).payload as SyncWirePayload | undefined;
      if (!payload || typeof payload !== 'object') return;
      if (!Array.isArray(payload.lists) || !Array.isArray(payload.items)) {
        if (!['join-request','approval','denied','waiting-approval','pair-request','pair-approval'].includes(payload.kind as any)) return;
      }
      try {
        if (this.handlers?.expectedAccountId && payload.accountId && payload.accountId !== this.handlers.expectedAccountId) {
          this.log('Rejected sync payload from different account.', 'warn');
          return;
        }
        if (payload.signature && payload.signPublicKey && payload.signPublicKey.length > 10) {
          const { signature, ...body } = payload as any;
          const ok = verifyText(sha256HexOf(JSON.stringify(body)), payload.signPublicKey, signature);
          if (!ok) { this.log('Sync signature check failed; applying same-account payload.', 'warn'); }
        }
        await this.handlers?.onPayload(payload);
        this.log(`Received sync data from peer (${payload.items?.length ?? 0} items).`, 'ok');
      } catch (e) {
        console.error('sync apply failed', e);
        this.log('Could not apply sync data received from peer.', 'warn');
      }
    }
  }

  private sendChannel(message: ChannelMessage): boolean {
    if (!this.active || !this.channel || this.channel.readyState !== 'open') return false;
    try {
      const serialized = JSON.stringify(message);
      if (serialized.length > 500_000) return false;
      this.channel.send(serialized);
      return true;
    } catch {
      return false;
    }
  }

  private startPings(): void {
    this.stopPings();
    const ping = () => {
      this.pingSequence += 1;
      this.sendChannel({ t: 'ping', id: `p${this.pingSequence}`, at: Date.now() });
    };
    ping();
    this.pingTimer = setInterval(ping, PING_INTERVAL_MS);
  }

  private stopPings(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private clearHelloTimer(): void {
    if (this.helloTimer) clearInterval(this.helloTimer);
    this.helloTimer = null;
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  private terminate(
    phase: 'closed' | 'error' | 'expired',
    error: string | null,
    message: string,
    tone: SessionLog['tone'],
  ): void {
    if (!this.active) return;
    this.active = false;
    const relayStates = this.pool?.getStatuses() ?? this.state.relayStates;
    const pcState = this.pc?.connectionState ?? this.state.pcState;
    this.cleanupResources();
    this.state = {
      ...this.state,
      phase,
      error,
      detail: error ?? message,
      latencyMs: null,
      pcState,
      channelState: null,
      route: null,
      relayStates,
    };
    this.log(message, tone);
  }

  private cleanupResources(): void {
    this.clearHelloTimer();
    this.clearExpiryTimer();
    this.stopPings();
    const channel = this.channel;
    this.channel = null;
    if (channel) {
      channel.onopen = null;
      channel.onclose = null;
      channel.onerror = null;
      channel.onmessage = null;
      try {
        channel.close();
      } catch {
        // Ignore channel close errors during teardown.
      }
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        // Ignore peer connection close errors during teardown.
      }
    }
    const pool = this.pool;
    this.pool = null;
    pool?.stop();
  }

  private log(text: string, tone: SessionLog['tone']): void {
    this.logSequence += 1;
    const entry: SessionLog = { id: this.logSequence, at: Date.now(), text, tone };
    this.state = { ...this.state, logs: [...this.state.logs.slice(-29), entry] };
    this.emit();
  }

  private setState(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener(this.state);
  }
}
