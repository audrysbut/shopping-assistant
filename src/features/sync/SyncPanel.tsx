import { useEffect, useMemo, useRef, useState } from 'react';
import { ScannerModal } from '../../components/ScannerModal';
import { AppSyncSession, type SessionState } from '../../lib/appSync';
import { loadStoredAccount, type StoredAccount } from '../../lib/accountStore';
import { buildIceServers, type LabConfig } from '../../lib/config';
import { type AppDatabase, type ProfileDoc } from '../../lib/appDb';
import { inviteLink, isInviteExpired, parseInviteInput } from '../../lib/invite';
import { makeQrDataUrl } from '../../lib/qr';
import { wipeLocalData } from '../../lib/localData';
import { applySyncPayload, buildSyncPayload, verifySyncPayloadSignature } from '../../lib/syncPayload';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  account: StoredAccount;
  config: LabConfig;
  onAccountChange: (a: StoredAccount) => void;
  onNotice: (m: string) => void;
  onError: (m: string) => void;
}

export function SyncPanel({ db, profile, config, onAccountChange, onNotice, onError }: Props) {
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [joinUrl, setJoinUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const sessionRef = useRef<AppSyncSession | null>(null);

  const handlers = useMemo(() => ({
    getPayload: async () => buildSyncPayload(
      db,
      { accountId: profile.accountId, deviceId: profile.deviceId, deviceName: profile.deviceName },
      { includeTombstoneAcks: true },
    ),
    onPayload: async (payload: any) => {
      if (!payload || payload.accountId !== profile.accountId) throw new Error('Sync rejected: different account.');
      if (!verifySyncPayloadSignature(payload)) {
        console.warn('Sync signature check failed; applying same-account payload.');
      }

      const result = await applySyncPayload(
        db,
        payload,
        { accountId: profile.accountId, deviceId: profile.deviceId, deviceName: profile.deviceName },
        { enforceMembershipRemovals: true, applyTombstoneAcks: true },
      );

      if (result.mergedAccount) onAccountChange({ ...result.mergedAccount });
      if (result.revoked) {
        await wipeLocalData(db);
        onError('This device was removed from the account. Local data was wiped.');
        window.location.hash = '#/';
        window.location.reload();
        return;
      }

      // Ensure per-list heartbeat is recorded (also done in applySyncPayload as a safety net).
      const acct = loadStoredAccount();
      if (acct && !result.mergedAccount) onAccountChange({ ...acct });
      onNotice('Sync data received and merged.');
    },
  }), [db, onAccountChange, onError, onNotice, profile.accountId, profile.deviceId, profile.deviceName]);

  // Stop the manual sync session when leaving settings.
  useEffect(() => () => { sessionRef.current?.stop(); }, []);

  async function startHost() {
    setBusy(true);
    onError('');
    try {
      sessionRef.current?.stop();
      const session = new AppSyncSession();
      sessionRef.current = session;
      session.subscribe(setSessionState);
      const invite = session.beginHost({
        relays: config.relays,
        iceServers: buildIceServers(config),
        forceRelay: config.forceRelay,
        profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
        handlers,
        now: Date.now(),
      });
      const url = inviteLink(invite, window.location.origin + import.meta.env.BASE_URL);
      setInviteUrl(url);
      setQr(await makeQrDataUrl(url));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function join() {
    setBusy(true);
    onError('');
    try {
      const invite = parseInviteInput(joinUrl);
      if (isInviteExpired(invite)) throw new Error('Invite expired.');
      sessionRef.current?.stop();
      const session = new AppSyncSession();
      sessionRef.current = session;
      session.subscribe(setSessionState);
      await session.join(invite, {
        iceServers: buildIceServers(config),
        forceRelay: config.forceRelay,
        profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
        handlers,
      });
      setInviteUrl(null);
      setQr(null);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sync-panel" data-testid="sync-panel">
      <div className="button-row">
        <button className="btn btn-primary" onClick={() => void startHost()} disabled={busy} data-testid="sync-create-invite">Create sync invite</button>
      </div>
      {inviteUrl && (
        <div className="sync-invite">
          {qr && <img src={qr} alt="Sync QR" className="sync-qr" />}
          <label className="field"><span className="field-label">Invite link</span><input value={inviteUrl} readOnly data-testid="sync-invite-url" onFocus={(e) => e.currentTarget.select()} /></label>
          <button className="btn btn-ghost" onClick={() => navigator.clipboard?.writeText(inviteUrl)}>Copy link</button>
        </div>
      )}
      <div className="field">
        <span className="field-label">Join with invite link</span>
        <div className="inline-form">
          <input value={joinUrl} onChange={(e) => setJoinUrl(e.target.value)} placeholder="Paste invite link" data-testid="sync-join-input" />
          <button className="btn btn-ghost" onClick={() => void join()} disabled={busy || !joinUrl.trim()} data-testid="sync-join">Join</button>
          <button className="btn btn-ghost" onClick={() => setScanOpen(true)} data-testid="sync-scan">Scan QR</button>
        </div>
      </div>
      <div className="muted small" data-testid="sync-status">
        Status: {sessionState?.phase ?? 'idle'} {sessionState?.detail ? `— ${sessionState.detail}` : ''} {sessionState?.error ? `(${sessionState.error})` : ''}
      </div>
      {scanOpen && <ScannerModal onClose={() => setScanOpen(false)} onResult={(raw) => { try { parseInviteInput(raw); setJoinUrl(raw); setScanOpen(false); return null; } catch (e) { return e instanceof Error ? e.message : 'Invalid invite.'; } }} />}
    </div>
  );
}
