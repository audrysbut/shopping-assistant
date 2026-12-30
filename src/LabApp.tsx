import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { BrandMark, Icon } from './components/Icons';
import { ScannerModal } from './components/ScannerModal';
import { SettingsModal } from './components/SettingsModal';
import {
  buildIceServers,
  hasTurn,
  loadConfig,
  saveConfig,
  type LabConfig,
} from './lib/config';
import {
  addLocalNote,
  getDb,
  getOrCreateIdentity,
  listWireNotes,
  requestPersistentStorage,
  saveRemoteNotes,
  subscribeToNotes,
  toLabProfile,
  toWireNote,
  type IdentityDoc,
  type LabDatabase,
  type NoteDoc,
} from './lib/db';
import {
  encodeInvite,
  extractInviteTokenFromHash,
  InviteError,
  inviteLink,
  isInviteExpired,
  parseInviteInput,
  type InvitePayload,
} from './lib/invite';
import { makeQrDataUrl } from './lib/qr';
import type { RelayStatus } from './lib/relayPool';
import {
  LabSession,
  SIGNAL_KIND,
  type SessionHandlers,
  type SessionPhase,
  type SessionState,
} from './lib/session';

interface ActiveInvite {
  payload: InvitePayload;
  url: string;
  qr: string | null;
}

type Incoming =
  | { kind: 'invite'; payload: InvitePayload }
  | { kind: 'error'; message: string }
  | null;

const IDLE_SESSION: SessionState = {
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

const PHASE_LABEL: Record<SessionPhase, string> = {
  idle: 'Idle',
  listening: 'Listening',
  waiting: 'Waiting for inviter',
  connecting: 'Connecting',
  connected: 'Connected',
  disconnected: 'Disconnected',
  error: 'Error',
  expired: 'Expired',
  closed: 'Closed',
};

function relayLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname === '/' ? parsed.host : `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function timeLabel(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(timestamp);
}

function remainingLabel(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export default function App() {
  const appBaseUrl = useMemo(() => new URL(import.meta.env.BASE_URL, window.location.origin).href, []);

  const [config, setConfig] = useState<LabConfig>(() => loadConfig());
  const configRef = useRef(config);
  configRef.current = config;

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);

  const [db, setDb] = useState<LabDatabase | null>(null);
  const [identity, setIdentity] = useState<IdentityDoc | null>(null);
  const [notes, setNotes] = useState<NoteDoc[]>([]);
  const [dbError, setDbError] = useState<string | null>(null);
  const [persisted, setPersisted] = useState<boolean | null | undefined>(undefined);

  const dbRef = useRef<LabDatabase | null>(null);
  const identityRef = useRef<IdentityDoc | null>(null);
  dbRef.current = db;
  identityRef.current = identity;

  const [noteText, setNoteText] = useState('');
  const [addingNote, setAddingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);

  const [incoming, setIncoming] = useState<Incoming>(null);
  const [invite, setInvite] = useState<ActiveInvite | null>(null);
  const [sessionState, setSessionState] = useState<SessionState>(IDLE_SESSION);
  const [notice, setNotice] = useState<string | null>(null);
  const [copyLabel, setCopyLabel] = useState('Copy link');
  const [online, setOnline] = useState(() => navigator.onLine);
  const [now, setNow] = useState(() => Date.now());

  const sessionRef = useRef<LabSession | null>(null);
  const unbindRef = useRef<() => void>(() => {});
  const linkInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handlers = useMemo<SessionHandlers>(
    () => ({
      getNotes: async () => {
        const database = dbRef.current;
        return database ? listWireNotes(database) : [];
      },
      onNotes: async (incomingNotes) => {
        const database = dbRef.current;
        if (database) await saveRemoteNotes(database, incomingNotes);
      },
    }),
    [],
  );

  useEffect(() => {
    let alive = true;
    let unsubscribe = () => {};
    (async () => {
      try {
        const database = await getDb();
        const localIdentity = await getOrCreateIdentity(database);
        if (!alive) return;
        dbRef.current = database;
        identityRef.current = localIdentity;
        setDb(database);
        setIdentity(localIdentity);
        unsubscribe = subscribeToNotes(database, (nextNotes) => {
          if (alive) setNotes(nextNotes);
        });
        void requestPersistentStorage().then((result) => {
          if (alive) setPersisted(result);
        });
      } catch (error) {
        if (alive) setDbError(errorMessage(error, 'The local RxDB database could not be opened.'));
      }
    })();
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const consumeInviteFromHash = () => {
      const token = extractInviteTokenFromHash(window.location.hash);
      if (!token) return;
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/lab`);
      try {
        const payload = parseInviteInput(`#/invite/${token}`);
        if (isInviteExpired(payload)) {
          setIncoming({ kind: 'error', message: 'This invite has expired. Ask for a fresh QR code or link.' });
        } else {
          setIncoming({ kind: 'invite', payload });
        }
      } catch (error) {
        setIncoming({ kind: 'error', message: errorMessage(error, 'This invite link is invalid.') });
      }
    };
    consumeInviteFromHash();
    window.addEventListener('hashchange', consumeInviteFromHash);
    return () => window.removeEventListener('hashchange', consumeInviteFromHash);
  }, []);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  useEffect(() => {
    if (sessionState.phase === 'idle') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [sessionState.phase]);

  useEffect(
    () => () => {
      unbindRef.current();
      sessionRef.current?.stop();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const bindSession = (session: LabSession) => {
    unbindRef.current();
    sessionRef.current = session;
    unbindRef.current = session.subscribe(setSessionState);
  };

  const stopCurrentSession = () => {
    unbindRef.current();
    unbindRef.current = () => {};
    const current = sessionRef.current;
    sessionRef.current = null;
    current?.stop();
    setSessionState(IDLE_SESSION);
  };

  const handleCreateInvite = async () => {
    const database = dbRef.current;
    const localIdentity = identityRef.current;
    if (!database || !localIdentity) return;
    stopCurrentSession();
    setInvite(null);
    setIncoming(null);
    setNotice(null);

    const session = new LabSession();
    try {
      const payload = session.beginHost({
        relays: configRef.current.relays,
        iceServers: buildIceServers(configRef.current),
        forceRelay: configRef.current.forceRelay,
        profile: toLabProfile(localIdentity),
        handlers,
      });
      const url = inviteLink(payload, appBaseUrl);
      bindSession(session);
      setInvite({ payload, url, qr: null });
      try {
        const qr = await makeQrDataUrl(url);
        setInvite((current) => (current && current.payload.id === payload.id ? { ...current, qr } : current));
      } catch {
        setNotice('The QR image could not be rendered. You can still share the invite link.');
      }
    } catch (error) {
      session.stop();
      setNotice(errorMessage(error, 'The invite could not be created.'));
    }
  };

  const handleJoinInvite = async (payload: InvitePayload) => {
    const database = dbRef.current;
    const localIdentity = identityRef.current;
    if (!database || !localIdentity) return;
    if (isInviteExpired(payload)) {
      stopCurrentSession();
      setInvite(null);
      setIncoming({ kind: 'error', message: 'This invite has expired. Ask for a fresh QR code or link.' });
      return;
    }

    stopCurrentSession();
    setInvite(null);
    setIncoming(null);
    setNotice(null);

    const session = new LabSession();
    bindSession(session);
    try {
      await session.join(payload, {
        iceServers: buildIceServers(configRef.current),
        forceRelay: configRef.current.forceRelay,
        profile: toLabProfile(localIdentity),
        handlers,
      });
    } catch (error) {
      unbindRef.current();
      unbindRef.current = () => {};
      sessionRef.current = null;
      session.stop();
      setSessionState(IDLE_SESSION);
      const message = error instanceof InviteError ? error.message : errorMessage(error, 'The invite could not be joined.');
      setIncoming({ kind: 'error', message });
    }
  };

  const handleStartOver = () => {
    stopCurrentSession();
    setInvite(null);
    setNotice(null);
  };

  const handleScanResult = (raw: string): string | null => {
    try {
      const payload = parseInviteInput(raw);
      if (isInviteExpired(payload)) {
        return 'This invite has expired. Ask the owner for a fresh QR code or link.';
      }
      setIncoming({ kind: 'invite', payload });
      setScannerOpen(false);
      setNotice(null);
      return null;
    } catch (error) {
      return error instanceof InviteError ? error.message : 'This QR code is not a Shopping Assistant invite.';
    }
  };

  const handleCopyLink = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setCopyLabel('Copied');
      setNotice(null);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopyLabel('Copy link'), 1800);
    } catch {
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
      setNotice('Clipboard access was blocked. The link is selected — copy it manually.');
    }
  };

  const handleShareLink = async () => {
    if (!invite) return;
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'Shopping Assistant risk lab',
          text: 'Join my peer-connection test.',
          url: invite.url,
        });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
      }
    }
    await handleCopyLink();
  };

  const handleAddNote = async (event: FormEvent) => {
    event.preventDefault();
    const database = dbRef.current;
    const localIdentity = identityRef.current;
    if (!database || !localIdentity) return;
    if (!noteText.trim()) {
      setNoteError('Write something to save first.');
      return;
    }
    setAddingNote(true);
    setNoteError(null);
    try {
      const note = await addLocalNote(database, noteText, localIdentity);
      setNoteText('');
      sessionRef.current?.sendNote(toWireNote(note));
    } catch (error) {
      setNoteError(errorMessage(error, 'The note could not be saved.'));
    } finally {
      setAddingNote(false);
    }
  };

  const handleSaveSettings = (next: LabConfig) => {
    saveConfig(next);
    setConfig(next);
  };

  const phase = sessionState.phase;
  const activeRelays: RelayStatus[] =
    sessionState.relayStates.length > 0
      ? sessionState.relayStates
      : config.relays.map((url) => ({ url, state: 'closed' as const }));
  const openRelayCount = activeRelays.filter((relay) => relay.state === 'open').length;
  const inviteExpiry = invite?.payload.exp ?? sessionState.expiresAt;
  const showCountdown = Boolean(inviteExpiry) && ['listening', 'waiting', 'connecting'].includes(phase);
  const connected = phase === 'connected';
  const ended = ['error', 'expired', 'disconnected'].includes(phase);
  const showHostInvite = Boolean(invite) && (phase === 'listening' || phase === 'connecting');
  const showGuestProgress = phase === 'waiting' || (phase === 'connecting' && !invite);
  const localNoteCount = notes.filter((note) => !note.received).length;
  const receivedNoteCount = notes.length - localNoteCount;
  const turnConfigured = hasTurn(config);

  const initials = identity
    ? identity.name
        .split(' ')
        .map((part) => part[0])
        .join('')
        .slice(0, 2)
        .toUpperCase()
    : '…';

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href={appBaseUrl} aria-label="Shopping Assistant Risk Lab home">
          <BrandMark />
          <span className="brand-text">
            <span className="eyebrow">Shopping Assistant</span>
            <strong>Risk Lab</strong>
          </span>
        </a>
        <div className="topbar-actions">
          <span className={`net-pill ${online ? 'is-online' : 'is-offline'}`} data-testid="network-status" data-online={online}>
            <span className="status-dot" aria-hidden="true" />
            {online ? 'Online' : 'Offline'}
          </span>
          <button type="button" className="icon-btn icon-btn-bordered" onClick={() => setSettingsOpen(true)} aria-label="Open relay and ICE settings" data-testid="open-settings">
            <Icon name="settings" size={19} />
          </button>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <span className="kicker">
              <Icon name="spark" size={15} />
              Phase 0 · feasibility spike
            </span>
            <h1>Can two browsers sync without a server?</h1>
            <p>
              This lab tests the riskiest pieces of the shopping assistant before building the real thing: local-first
              storage, QR and link invites, and a direct WebRTC channel found through Nostr relays.
            </p>
            <div className="chip-row" aria-label="Technologies tested">
              <span className="chip">RxDB + IndexedDB</span>
              <span className="chip">Nostr signaling</span>
              <span className="chip">WebRTC data channel</span>
              <span className="chip">QR + links</span>
            </div>
          </div>

          <aside className="identity-card" aria-label="Local lab profile">
            <div className="identity-head">
              <span className="avatar" aria-hidden="true">
                {initials}
              </span>
              <div className="identity-text">
                <span className="eyebrow">This device · stored locally</span>
                <strong data-testid="identity-name">{identity ? identity.name : 'Opening local database…'}</strong>
                <span className="mono identity-ids">
                  {identity ? `device ${identity.deviceId.slice(0, 8)} · account ${identity.accountId.slice(0, 8)}` : '—'}
                </span>
              </div>
            </div>
            <div className="identity-stats">
              <div className="mini-stat">
                <span className="mini-label">Local store</span>
                <span className={`db-badge ${db ? 'is-ready' : dbError ? 'is-error' : ''}`} data-testid="db-status" data-ready={Boolean(db)}>
                  <span className="status-dot" aria-hidden="true" />
                  {db ? 'IndexedDB ready' : dbError ? 'Database error' : 'Opening…'}
                </span>
              </div>
              <div className="mini-stat">
                <span className="mini-label">Persistence</span>
                <span className="mini-value" data-testid="persist-status">
                  {persisted === true ? 'Granted' : persisted === false ? 'Best effort' : persisted === null ? 'Unsupported' : 'Checking…'}
                </span>
              </div>
            </div>
            {dbError && (
              <p className="form-error" role="alert">
                {dbError}
              </p>
            )}
          </aside>
        </section>

        <div className="lab-grid">
          <section className="card connect-card" aria-labelledby="connect-title">
            <div className="card-head">
              <div>
                <span className="step-badge">01</span>
                <h2 id="connect-title">Connect a peer</h2>
              </div>
              {showCountdown && inviteExpiry && (
                <span className={`countdown ${inviteExpiry - now < 60_000 ? 'is-urgent' : ''}`} data-testid="invite-countdown">
                  {remainingLabel(inviteExpiry - now)} left
                </span>
              )}
            </div>

            {notice && (
              <p className="inline-notice" role="status" data-testid="notice">
                {notice}
              </p>
            )}

            {incoming && (
              <div className="incoming-preview" data-testid="join-preview">
                {incoming.kind === 'invite' ? (
                  <>
                    <div className="preview-icon" aria-hidden="true">
                      <Icon name="link" size={20} />
                    </div>
                    <div className="preview-copy">
                      <strong>You have been invited to test a peer connection</strong>
                      <span className="mono">
                        session {incoming.payload.id.slice(0, 8)}… · relay{incoming.payload.relays.length === 1 ? '' : 's'}{' '}
                        {incoming.payload.relays.length} · expires {timeLabel(incoming.payload.exp)}
                      </span>
                      <span className="field-help">
                        Joining announces this device through the invite&apos;s relays. No list key or data is shared until a
                        direct channel opens.
                      </span>
                    </div>
                    <div className="button-row preview-actions">
                      <button type="button" className="btn btn-primary" data-testid="join-invite" disabled={!db || !identity} onClick={() => void handleJoinInvite(incoming.payload)}>
                        Join invite
                      </button>
                      <button type="button" className="btn btn-ghost" onClick={() => setIncoming(null)}>
                        Dismiss
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="preview-icon is-error" aria-hidden="true">
                      !
                    </div>
                    <div className="preview-copy">
                      <strong>Invite cannot be used</strong>
                      <span className="field-help" data-testid="incoming-error">
                        {incoming.message}
                      </span>
                    </div>
                    <div className="button-row preview-actions">
                      <button type="button" className="btn btn-ghost" onClick={() => setIncoming(null)}>
                        Dismiss
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {connected && (
              <div className="connected-banner" data-testid="connected-banner">
                <div className="success-mark" aria-hidden="true">
                  <Icon name="check" size={24} />
                </div>
                <div className="connected-copy">
                  <span className="eyebrow">Direct channel open</span>
                  <strong>{sessionState.peer ? `Connected to ${sessionState.peer.name}` : 'Peer connected'}</strong>
                  <span>
                    {sessionState.latencyMs !== null ? `${sessionState.latencyMs} ms round trip` : 'Measuring round trip…'} · lab notes exchange
                    automatically.
                  </span>
                </div>
                <button type="button" className="btn btn-ghost" data-testid="disconnect-session" onClick={handleStartOver}>
                  Disconnect
                </button>
              </div>
            )}

            {showHostInvite && invite && (
              <div className="invite-layout" data-testid="invite-panel">
                <div className="qr-frame">
                  {invite.qr ? (
                    <img src={invite.qr} alt="Invite QR code" data-testid="invite-qr" width={280} height={280} />
                  ) : (
                    <div className="qr-placeholder" aria-label="Generating QR code">
                      <span className="spinner" aria-hidden="true" />
                      Rendering QR…
                    </div>
                  )}
                  <span className="qr-caption">Scan with the other device</span>
                </div>

                <div className="invite-details">
                  <div className="invite-heading">
                    <span className="pulse-dot" aria-hidden="true" />
                    <strong>
                      {phase === 'listening' ? 'Waiting for someone to join' : 'Guest found — finishing handshake'}
                    </strong>
                  </div>
                  <p className="muted">
                    Keep this screen open. The other device can scan the code or open the link while you are online.
                  </p>

                  <label className="field">
                    <span className="field-label">Invite link</span>
                    <div className="link-row">
                      <input
                        ref={linkInputRef}
                        data-testid="invite-link"
                        className="mono"
                        type="text"
                        readOnly
                        value={invite.url}
                        onFocus={(event) => event.currentTarget.select()}
                        aria-label="Invite link"
                      />
                      <button type="button" className="btn btn-primary btn-compact" data-testid="copy-link" onClick={() => void handleCopyLink()}>
                        <Icon name={copyLabel === 'Copied' ? 'check' : 'copy'} size={16} />
                        <span>{copyLabel}</span>
                      </button>
                    </div>
                  </label>

                  <div className="button-row">
                    <button type="button" className="btn btn-ghost" data-testid="share-link" onClick={() => void handleShareLink()}>
                      <Icon name="share" size={16} />
                      Share
                      <span className="android-tag">Android</span>
                    </button>
                    <button type="button" className="btn btn-ghost btn-danger" data-testid="cancel-invite" onClick={handleStartOver}>
                      Cancel invite
                    </button>
                  </div>

                  <dl className="invite-meta">
                    <div>
                      <dt>Session</dt>
                      <dd className="mono">{invite.payload.id.slice(0, 8)}…</dd>
                    </div>
                    <div>
                      <dt>Relays</dt>
                      <dd>{invite.payload.relays.length} hinted</dd>
                    </div>
                    <div>
                      <dt>Route</dt>
                      <dd>{config.forceRelay ? 'TURN only (forced)' : turnConfigured ? 'STUN + TURN' : 'STUN / direct'}</dd>
                    </div>
                  </dl>
                  <p className="fine-print">
                    <Icon name="lock" size={13} /> The token contains no list key. This spike does not implement account approval
                    yet; the real flow adds it before any data is sent.
                  </p>
                </div>
              </div>
            )}

            {showGuestProgress && (
              <div className="waiting-panel" data-testid="guest-waiting">
                <div className="waiting-visual" aria-hidden="true">
                  <span className="radar-ring" />
                  <span className="radar-ring delay-1" />
                  <span className="radar-ring delay-2" />
                  <span className="waiting-icon">
                    <Icon name="wifi" size={28} />
                  </span>
                </div>
                <div className="waiting-copy">
                  <span className="eyebrow">Invite accepted on this device</span>
                  <strong>{phase === 'connecting' ? 'Inviter found — building the direct channel' : 'Waiting for the inviter to come online'}</strong>
                  <p className="muted">{sessionState.detail ?? 'Keep this screen open. This device keeps announcing through the invite relays.'}</p>
                  <button type="button" className="btn btn-ghost btn-danger" data-testid="cancel-join" onClick={handleStartOver}>
                    Leave invite
                  </button>
                </div>
              </div>
            )}

            {ended && (
              <div className="ended-panel" data-testid="session-ended">
                <div className="preview-icon is-error" aria-hidden="true">
                  !
                </div>
                <div className="preview-copy">
                  <strong>{phase === 'expired' ? 'Invite expired' : phase === 'disconnected' ? 'Connection closed' : 'Connection failed'}</strong>
                  <span className="field-help">{sessionState.error ?? sessionState.detail ?? 'Start a new invite to try again.'}</span>
                </div>
                <div className="button-row preview-actions">
                  <button type="button" className="btn btn-primary" data-testid="start-over" onClick={handleStartOver}>
                    Start over
                  </button>
                </div>
              </div>
            )}

            {phase === 'idle' && (
              <div className="connect-actions">
                <p className="muted">
                  Start on one device and show its QR or link. On the other device, scan the code or open the link. Both apps must
                  stay open while they connect.
                </p>
                <div className="button-row action-row">
                  <button type="button" className="btn btn-primary btn-large" data-testid="create-invite" disabled={!db || !identity} onClick={() => void handleCreateInvite()}>
                    <Icon name="qr" size={18} />
                    Create invite
                  </button>
                  <button type="button" className="btn btn-secondary btn-large" data-testid="scan-qr" disabled={!db || !identity} onClick={() => setScannerOpen(true)}>
                    <Icon name="qr" size={18} />
                    Scan QR
                  </button>
                </div>
                <div className="relay-summary">
                  <span className="relay-summary-title">
                    <Icon name="signal" size={15} /> Signaling route
                  </span>
                  <div className="relay-chips">
                    {config.relays.map((relay) => (
                      <span className="relay-chip" key={relay}>
                        {relayLabel(relay)}
                      </span>
                    ))}
                  </div>
                  <button type="button" className="text-btn" onClick={() => setSettingsOpen(true)}>
                    Change relays or TURN
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="card notes-card" aria-labelledby="notes-title">
            <div className="card-head">
              <div>
                <span className="step-badge">02</span>
                <h2 id="notes-title">Lab notes</h2>
              </div>
              <span className="count-badge" data-testid="notes-count">
                {notes.length} note{notes.length === 1 ? '' : 's'}
              </span>
            </div>
            <p className="muted notes-intro">
              Add notes with no connection. When a peer connects, both devices exchange their lab notes through the WebRTC data
              channel and store them in RxDB. Reload to see local persistence.
            </p>

            <form className="note-form" onSubmit={(event) => void handleAddNote(event)}>
              <label className="sr-only" htmlFor="note-input">
                New lab note
              </label>
              <input
                id="note-input"
                data-testid="note-input"
                type="text"
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
                placeholder="e.g. Oat milk, 2 cartons"
                maxLength={500}
                autoComplete="off"
                disabled={!db}
              />
              <button type="submit" className="btn btn-primary" data-testid="add-note" disabled={!db || addingNote}>
                <Icon name="plus" size={17} />
                {addingNote ? 'Saving…' : 'Add'}
              </button>
            </form>
            {noteError && (
              <p className="form-error" role="alert">
                {noteError}
              </p>
            )}

            <div className="notes-legend">
              <span>
                <span className="legend-dot local" aria-hidden="true" /> {localNoteCount} local
              </span>
              <span>
                <span className="legend-dot received" aria-hidden="true" /> {receivedNoteCount} received
              </span>
            </div>

            {notes.length === 0 ? (
              <div className="empty-notes" data-testid="notes-empty">
                <div className="empty-icon" aria-hidden="true">
                  <Icon name="notes" size={26} />
                </div>
                <strong>No lab notes yet</strong>
                <p>Add one while offline, then connect a second browser to send it across.</p>
              </div>
            ) : (
              <ul className="notes-list" data-testid="notes-list" aria-live="polite">
                {notes.map((note) => (
                  <li className={`note-item ${note.received ? 'is-received' : ''}`} key={note.id} data-testid="note-item" data-received={note.received}>
                    <span className="note-marker" aria-hidden="true" />
                    <div className="note-body">
                      <p>{note.text}</p>
                      <span className="note-meta">
                        {note.received ? `Received from ${note.authorName}` : 'Local'} · {timeLabel(note.createdAt)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card status-card" aria-labelledby="status-title">
            <div className="card-head">
              <div>
                <span className="step-badge">03</span>
                <h2 id="status-title">Connection status</h2>
              </div>
              <span className={`phase-pill phase-${phase}`} data-testid="session-phase" data-phase={phase}>
                <span className="status-dot" aria-hidden="true" />
                {PHASE_LABEL[phase]}
              </span>
            </div>

            <div className="status-top">
              <div className="relay-list" aria-label="Nostr relay states">
                {activeRelays.map((relay) => (
                  <div className="relay-state" key={relay.url} title={relay.detail ?? relay.url}>
                    <span className={`relay-dot state-${relay.state}`} aria-hidden="true" />
                    <span className="relay-name">{relayLabel(relay.url)}</span>
                    <span className="relay-word">{relay.state === 'open' ? 'open' : relay.state === 'connecting' ? 'connecting' : 'idle'}</span>
                  </div>
                ))}
              </div>
              <span className="relay-count" data-testid="relay-count">
                {openRelayCount}/{activeRelays.length} relays
              </span>
            </div>

            <dl className="metrics-grid">
              <div>
                <dt>Role</dt>
                <dd>{sessionState.role ?? '—'}</dd>
              </div>
              <div>
                <dt>Peer</dt>
                <dd data-testid="peer-name">
                  {sessionState.peer ? sessionState.peer.name : '—'}
                  {sessionState.peer && <span className="mono metric-sub">acct {sessionState.peer.accountId.slice(0, 8)}</span>}
                </dd>
              </div>
              <div>
                <dt>Round trip</dt>
                <dd data-testid="latency">{sessionState.latencyMs !== null ? `${sessionState.latencyMs} ms` : '—'}</dd>
              </div>
              <div>
                <dt>Data channel</dt>
                <dd>{sessionState.channelState ?? '—'}</dd>
              </div>
              <div>
                <dt>Peer connection</dt>
                <dd>{sessionState.pcState ?? '—'}</dd>
              </div>
              <div>
                <dt>Route</dt>
                <dd data-testid="route">
                  {sessionState.route ??
                    (config.forceRelay
                      ? 'TURN only (forced)'
                      : turnConfigured
                        ? 'STUN + TURN configured'
                        : 'STUN / direct only')}
                </dd>
              </div>
            </dl>

            <div className="signal-log-wrap">
              <div className="signal-log-head">
                <span className="eyebrow">Signal log</span>
                <span className="signal-kind mono">kind {SIGNAL_KIND} · ephemeral</span>
              </div>
              {sessionState.logs.length === 0 ? (
                <p className="log-empty">Session events will appear here.</p>
              ) : (
                <ol className="log-list" data-testid="session-logs">
                  {sessionState.logs.map((entry) => (
                    <li className={`log-entry tone-${entry.tone}`} key={entry.id}>
                      <span className="log-time mono">{timeLabel(entry.at)}</span>
                      <span className="log-text">{entry.text}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </section>
        </div>

        <section className="scope-strip" aria-label="Spike scope">
          <div>
            <Icon name="check" size={16} />
            <span>
              <strong>In this spike:</strong> local RxDB persistence, encrypted Nostr signaling, WebRTC channel, QR and link entry,
              optional TURN fields.
            </span>
          </div>
          <div>
            <Icon name="lock" size={16} />
            <span>
              <strong>Not built yet:</strong> account authentication, owner approval, membership, key rotation, deletion or
              multi-list sync. Lab notes are exchanged with any connected browser.
            </span>
          </div>
        </section>
      </main>

      <footer className="footer">
        <span>Shopping Assistant · Risk Lab</span>
        <span>Static PWA · no application server</span>
      </footer>

      {settingsOpen && (
        <SettingsModal config={config} onSave={handleSaveSettings} onClose={() => setSettingsOpen(false)} />
      )}
      {scannerOpen && <ScannerModal onClose={() => setScannerOpen(false)} onResult={handleScanResult} />}
    </div>
  );
}
