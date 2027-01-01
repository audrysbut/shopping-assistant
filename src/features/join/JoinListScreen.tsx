import { useEffect, useRef, useState } from 'react';
import { AppSyncSession } from '../../lib/appSync';
import { loadHeartbeats, loadStoredAccount, mergeIncomingAccountState, type StoredAccount } from '../../lib/accountStore';
import { buildIceServers, type LabConfig } from '../../lib/config';
import { mergeSyncPayload, upsertMembership, type AppDatabase, type ProfileDoc } from '../../lib/appDb';
import { isInviteExpired, parseInviteInput } from '../../lib/invite';
import { hexToBytes, sha256HexOf, signText } from '../../lib/protocol/crypto';
import { rosterOf } from '../../lib/protocol/roster';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  account: StoredAccount | null;
  config: LabConfig;
  listId: string;
  token: string;
  onDone: () => void;
  onNotice: (m: string) => void;
  onError: (m: string) => void;
}

export function JoinListScreen({ db, profile, config, listId, token, onDone, onNotice, onError }: Props) {
  const [status, setStatus] = useState('Connecting…');
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef<AppSyncSession | null>(null);

  // Stop the join session if the user navigates away.
  useEffect(() => () => { sessionRef.current?.stop(); }, []);

  async function join() {
    setBusy(true);
    try {
      const invite = parseInviteInput(token);
      if (isInviteExpired(invite)) throw new Error('Invite expired.');

      const session = new AppSyncSession();
      sessionRef.current = session;
      session.subscribe((s) => setStatus(`${s.phase}${s.detail ? ` — ${s.detail}` : ''}${s.error ? ` (${s.error})` : ''}`));

      const handlers = {
        getPayload: async () => {
          const acct = loadStoredAccount();
          const body: any = {
            kind: 'join-request',
            listId,
            lists: [],
            items: [],
            accountOps: acct?.account.ops ?? [],
            heartbeats: loadHeartbeats(),
            sentAt: Date.now(),
            deviceId: profile.deviceId,
            accountId: profile.accountId,
            request: {
              accountId: profile.accountId,
              deviceId: profile.deviceId,
              name: profile.deviceName,
              signPublicKey: acct ? rosterOf(acct.account).active.get(acct.device.deviceId)?.signPublicKey ?? '' : '',
              signature: '',
            },
          };
          body.request.signature = acct
            ? signText(sha256HexOf(JSON.stringify(body.request)), hexToBytes(acct.device.signPrivateKey))
            : '';
          return body;
        },
        onPayload: async (payload: any) => {
          if (payload?.kind === 'approval' && payload.listId === listId) {
            const myMembership = (payload.memberships ?? []).find((m: any) => m.listId === listId && m.accountId === profile.accountId);
            if (myMembership && myMembership.status === 'removed') throw new Error('Access denied: membership was removed.');

            await mergeSyncPayload(db, { lists: payload.lists ?? [], items: payload.items ?? [] }, { accountId: profile.accountId, deviceId: profile.deviceId });
            for (const m of (payload.memberships ?? [])) await upsertMembership(db, m);
            if (payload.listMeta) {
              for (const meta of payload.listMeta) {
                const existing = await db.list_meta.findOne(meta.id).exec();
                if (existing) await existing.patch(meta);
                else await db.list_meta.insert(meta).catch(() => {});
              }
            }
            mergeIncomingAccountState({ ops: payload.accountOps ?? [], heartbeats: payload.heartbeats ?? [] });
            onNotice('List shared with you. Data imported.');
            onDone();
          } else if (payload?.kind === 'denied') {
            onError('Join request was denied.');
          }
        },
      };

      await session.join(invite, {
        iceServers: buildIceServers(config),
        forceRelay: config.forceRelay,
        profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
        handlers,
      });
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="card" data-testid="join-list-screen">
      <span className="eyebrow">List invite</span>
      <h2>Join shared list</h2>
      <p className="muted">You’re requesting access to a shared list. The owner must be online to approve.</p>
      <div className="button-row">
        <button className="btn btn-primary" onClick={() => void join()} disabled={busy} data-testid="join-list-request">Request access</button>
        <button className="btn btn-ghost" onClick={onDone}>Cancel</button>
      </div>
      <p className="muted small">Status: {status}</p>
    </main>
  );
}
