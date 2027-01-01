import { useEffect, useRef, useState } from 'react';
import { AppSyncSession } from '../../lib/appSync';
import { createPairingJoiner, importAccountState, type StoredAccount } from '../../lib/accountStore';
import { buildIceServers, type LabConfig } from '../../lib/config';
import { importBackup, type AppDatabase, type ProfileDoc } from '../../lib/appDb';
import { parseInviteInput } from '../../lib/invite';

interface Props {
  db: AppDatabase;
  config: LabConfig;
  token: string;
  onDone: (p: ProfileDoc, a: StoredAccount) => Promise<void>;
  onError: (m: string) => void;
}

export function PairJoinScreen({ db, config, token, onDone, onError }: Props) {
  const [status, setStatus] = useState('Ready to pair');
  const [busy, setBusy] = useState(false);
  const ref = useRef<AppSyncSession | null>(null);

  // Stop the pairing session if the user navigates away.
  useEffect(() => () => { ref.current?.stop(); }, []);

  async function join() {
    setBusy(true);
    try {
      const invite = parseInviteInput(token);
      const temp = createPairingJoiner('New device');
      const session = new AppSyncSession();
      ref.current = session;
      session.subscribe((s) => setStatus(`${s.phase}${s.detail ? ` — ${s.detail}` : ''}`));

      await session.join(invite, {
        iceServers: buildIceServers(config),
        forceRelay: config.forceRelay,
        profile: { accountId: temp.account.accountId, deviceId: temp.device.deviceId, name: 'New device' },
        handlers: {
          getPayload: async () => ({
            kind: 'pair-request',
            sentAt: Date.now(),
            deviceId: temp.device.deviceId,
            accountId: temp.account.accountId,
            pair: { cert: temp.account.ops[0].cert },
          } as any),
          onPayload: async (payload: any) => {
            if (payload?.kind !== 'pair-approval' || !payload.pair?.account) return;
            const stored: StoredAccount = { account: payload.pair.account, device: temp.device };
            importAccountState({ storedAccount: stored, heartbeats: payload.pair.heartbeats ?? [] });
            const profileDoc: ProfileDoc = {
              id: 'local',
              accountId: stored.account.accountId,
              deviceId: stored.device.deviceId,
              deviceName: 'New device',
              createdAt: Date.now(),
              recoveryPhraseHash: '',
            };
            await importBackup(db, {
              format: 'shopping-assistant-backup',
              version: 1,
              exportedAt: new Date().toISOString(),
              profile: profileDoc,
              lists: payload.pair.lists ?? [],
              items: payload.pair.items ?? [],
            });
            await onDone(profileDoc, stored);
          },
        },
      });
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="card">
      <h2>Join existing account</h2>
      <p className="muted">This device will request pairing from the owner device.</p>
      <div className="button-row">
        <button className="btn btn-primary" onClick={() => void join()} disabled={busy}>Request pairing</button>
      </div>
      <p className="muted small">Status: {status}</p>
    </main>
  );
}
