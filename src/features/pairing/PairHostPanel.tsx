import { useEffect, useRef, useState } from 'react';
import { AppSyncSession } from '../../lib/appSync';
import { approvePairing, exportAccountState, loadHeartbeats, loadStoredAccount, type StoredAccount } from '../../lib/accountStore';
import { buildIceServers, type LabConfig } from '../../lib/config';
import { exportBackup, type AppDatabase, type ProfileDoc } from '../../lib/appDb';
import { inviteLink } from '../../lib/invite';
import { makeQrDataUrl } from '../../lib/qr';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  account: StoredAccount;
  config: LabConfig;
  onAccountChange: (a: StoredAccount) => void;
  onNotice: (m: string) => void;
  onError: (m: string) => void;
}

export function PairHostPanel({ db, profile, account, config, onAccountChange, onNotice, onError }: Props) {
  const [status, setStatus] = useState('idle');
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [pending, setPending] = useState<any>(null);
  const ref = useRef<AppSyncSession | null>(null);

  // Stop the pairing host session when the settings screen unmounts.
  useEffect(() => () => { ref.current?.stop(); }, []);

  async function start() {
    try {
      ref.current?.stop();
      const session = new AppSyncSession();
      ref.current = session;
      session.subscribe((s) => setStatus(`${s.phase}${s.detail ? ` — ${s.detail}` : ''}`));

      const invite = session.beginHost({
        relays: config.relays,
        iceServers: buildIceServers(config),
        forceRelay: config.forceRelay,
        profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
        handlers: {
          getPayload: async () => ({ kind: 'waiting-approval', sentAt: Date.now(), deviceId: profile.deviceId, accountId: profile.accountId } as any),
          onPayload: async (payload: any) => {
            if (payload?.kind === 'pair-request') {
              setPending(payload.pair?.cert ?? payload.request);
              onNotice('Pairing request received.');
            }
          },
        },
        now: Date.now(),
      });

      const base = window.location.origin + import.meta.env.BASE_URL;
      const token = inviteLink(invite, base).split('#/invite/')[1] || '';
      const url = `${base}#/pair/${encodeURIComponent(token)}`;
      setInviteUrl(url);
      setQr(await makeQrDataUrl(url));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  }

  async function approve() {
    if (!pending) return;
    try {
      const latest = loadStoredAccount() ?? account;
      const updated = approvePairing(latest, pending);
      const payload = await exportBackup(db);
      (payload as any).accountState = { storedAccount: updated, heartbeats: loadHeartbeats() };

      const session: any = ref.current;
      const msg = {
        kind: 'pair-approval',
        sentAt: Date.now(),
        deviceId: profile.deviceId,
        accountId: profile.accountId,
        pair: {
          account: updated.account,
          profile: payload.profile,
          lists: payload.lists,
          items: payload.items,
          memberships: (payload as any).memberships ?? [],
          listMeta: (payload as any).listMeta ?? [],
          heartbeats: loadHeartbeats(),
        },
      };
      if (session?.channel && session.channel.readyState === 'open') session.channel.send(JSON.stringify({ t: 'sync', payload: msg }));

      onAccountChange({ ...updated });
      setPending(null);
      onNotice('Device paired.');
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="sync-panel" data-testid="pair-host-panel">
      <button className="btn btn-ghost" onClick={() => void start()}>Add device (pairing code)</button>
      {inviteUrl && (
        <div className="sync-invite">
          <p className="muted small">Open this on the new device.</p>
          {qr && <img src={qr} alt="Pair QR" className="sync-qr" />}
          <input value={inviteUrl} readOnly onFocus={(e) => e.currentTarget.select()} />
          <p className="muted small">Status: {status}</p>
        </div>
      )}
      {pending && (
        <div className="card">
          <strong>Pair request</strong>
          <p className="muted small">{pending.name} ({pending.deviceId?.slice(0, 8)})</p>
          <button className="btn btn-primary" onClick={() => void approve()}>Approve pairing</button>
        </div>
      )}
    </div>
  );
}
