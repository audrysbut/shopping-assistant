import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../../components/Icons';
import { ItemRow } from './ItemRow';
import { AppSyncSession } from '../../lib/appSync';
import { loadHeartbeats, loadStoredAccount, mergeIncomingAccountState, type StoredAccount } from '../../lib/accountStore';
import { buildIceServers, type LabConfig } from '../../lib/config';
import {
  archiveList,
  createItem,
  ensureListMeta,
  ensureOwnerMembership,
  getSyncPayload,
  listMemberships,
  mergeSyncPayload,
  removeMember,
  renameList,
  upsertMembership,
  type AppDatabase,
  type ItemDoc,
  type ListDoc,
  type MembershipDoc,
  type ProfileDoc,
} from '../../lib/appDb';
import { inviteLink } from '../../lib/invite';
import { hexToBytes, sha256HexOf, signText } from '../../lib/protocol/crypto';
import { rosterOf } from '../../lib/protocol/roster';
import { makeQrDataUrl } from '../../lib/qr';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  account: StoredAccount | null;
  config: LabConfig;
  list: ListDoc | null;
  listId: string;
  items: ItemDoc[];
  onBack: () => void;
  onNotice: (m: string) => void;
  onError: (m: string) => void;
  onChanged?: () => void;
}

export function ListScreen({ db, profile, config, list, listId, items, onBack, onNotice, onError, onChanged }: Props) {
  const [name, setName] = useState('');
  const [qty, setQty] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [listName, setListName] = useState('');
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareQr, setShareQr] = useState<string | null>(null);
  const [pendingJoin, setPendingJoin] = useState<any | null>(null);
  const [shareStatus, setShareStatus] = useState('');
  const [members, setMembers] = useState<MembershipDoc[]>([]);
  const shareSessionRef = useRef<AppSyncSession | null>(null);
  const approvedAccountIdRef = useRef<string | null>(null);

  // Stop any active share session when leaving the list screen.
  useEffect(() => () => { shareSessionRef.current?.stop(); }, []);

  // Refresh members when the list, share state, or pending join changes.
  useEffect(() => {
    listMemberships(db, listId).then(setMembers).catch(() => {});
  }, [db, listId, pendingJoin, shareUrl]);

  // Keep the editable list name in sync with external updates.
  useEffect(() => { setListName(list?.name ?? ''); }, [list?.name]);

  if (!list) {
    return <main className="card"><p>List not found.</p><button className="btn btn-ghost" onClick={onBack}>Back</button></main>;
  }

  async function addItem(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    await createItem(db, { listId, name, quantity: qty, deviceId: profile.deviceId });
    setName('');
    setQty('');
    onChanged?.();
  }

  async function startShare() {
    await ensureListMeta(db, listId, profile.accountId);
    await ensureOwnerMembership(db, listId, profile.accountId);
    shareSessionRef.current?.stop();
    approvedAccountIdRef.current = null;

    const session = new AppSyncSession();
    shareSessionRef.current = session;
    session.subscribe((s) => setShareStatus(`${s.phase}${s.detail ? ` — ${s.detail}` : ''}${s.error ? ` (${s.error})` : ''}`));

    const invite = session.beginHost({
      relays: config.relays,
      iceServers: buildIceServers(config),
      forceRelay: config.forceRelay,
      profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
      handlers: {
        getPayload: async () => {
          const acct = loadStoredAccount();
          const approved = approvedAccountIdRef.current;
          const memberships = await listMemberships(db, listId);
          const approvedMembership = approved ? memberships.find((m) => m.accountId === approved && m.status === 'active') : null;
          if (!approvedMembership) {
            return { kind: 'waiting-approval', listId, sentAt: Date.now(), deviceId: profile.deviceId, accountId: profile.accountId } as any;
          }
          const payload = await getSyncPayload(db);
          const metaDoc = await db.list_meta.findOne(listId).exec();
          return {
            kind: 'sync',
            listId,
            lists: payload.lists.filter((l: any) => l.id === listId),
            items: payload.items.filter((i: any) => i.listId === listId),
            accountOps: acct?.account.ops ?? [],
            heartbeats: loadHeartbeats(),
            memberships,
            listMeta: metaDoc ? [metaDoc.toJSON()] : [],
            sentAt: Date.now(),
            deviceId: profile.deviceId,
            accountId: profile.accountId,
          } as any;
        },
        onPayload: async (payload: any) => {
          if (payload?.kind === 'join-request' && payload.listId === listId) {
            setPendingJoin(payload.request);
            onNotice(`Join request from ${payload.request?.name ?? 'unknown device'}`);
            return;
          }
          if (payload?.kind === 'sync') {
            const approved = approvedAccountIdRef.current;
            if (!approved || payload.accountId !== approved) return;
            await mergeSyncPayload(db, { lists: payload.lists ?? [], items: payload.items ?? [] }, { accountId: profile.accountId, deviceId: profile.deviceId });
            mergeIncomingAccountState({ ops: payload.accountOps ?? [], heartbeats: payload.heartbeats ?? [] });
            onNotice('Sync data received.');
          }
        },
      },
      now: Date.now(),
    });

    const base = window.location.origin + import.meta.env.BASE_URL;
    const token = inviteLink(invite, base).split('#/invite/')[1] || '';
    const url = `${base}#/join-list/${encodeURIComponent(listId)}/${encodeURIComponent(token)}`;
    setShareUrl(url);
    setShareQr(await makeQrDataUrl(url));
  }

  async function approveJoin() {
    if (!pendingJoin) return;
    const meta = await ensureListMeta(db, listId, profile.accountId);
    await ensureOwnerMembership(db, listId, profile.accountId);
    await upsertMembership(db, { id: `${listId}:${pendingJoin.accountId}`, listId, accountId: pendingJoin.accountId, status: 'active', role: 'member', updatedAt: Date.now() });
    const metaDoc = await db.list_meta.findOne(listId).exec();
    if (metaDoc) await metaDoc.patch({ currentEpoch: (meta.currentEpoch || 1) + 1, updatedAt: Date.now(), pendingRotation: false });

    const payload = await getSyncPayload(db);
    const memberships = await listMemberships(db, listId);
    const metaDoc2 = await db.list_meta.findOne(listId).exec();
    const acct = loadStoredAccount();
    approvedAccountIdRef.current = pendingJoin.accountId;

    try {
      const session: any = shareSessionRef.current;
      const approval: any = {
        kind: 'approval',
        listId,
        lists: payload.lists.filter((l: any) => l.id === listId),
        items: payload.items.filter((i: any) => i.listId === listId),
        accountOps: acct?.account.ops ?? [],
        heartbeats: loadHeartbeats(),
        memberships,
        listMeta: metaDoc2 ? [metaDoc2.toJSON()] : [],
        sentAt: Date.now(),
        deviceId: profile.deviceId,
        accountId: profile.accountId,
      };
      approval.signPublicKey = acct ? rosterOf(acct.account).active.get(acct.device.deviceId)?.signPublicKey ?? '' : '';
      approval.signature = acct ? signText(sha256HexOf(JSON.stringify(approval)), hexToBytes(acct.device.signPrivateKey)) : '';
      if (session?.channel && session.channel.readyState === 'open') session.channel.send(JSON.stringify({ t: 'sync', payload: approval }));
      else await session?.sendPayloadNow?.();
    } catch {}

    setPendingJoin(null);
    setMembers(await listMemberships(db, listId));
    onNotice('Member approved and list shared.');
  }

  async function denyJoin() {
    try {
      const session: any = shareSessionRef.current;
      const denied = { kind: 'denied', listId, sentAt: Date.now(), deviceId: profile.deviceId, accountId: profile.accountId };
      if (session?.channel && session.channel.readyState === 'open') session.channel.send(JSON.stringify({ t: 'sync', payload: denied }));
    } catch {}
    setPendingJoin(null);
    onNotice('Join request denied.');
  }

  async function removeActiveMember(member: MembershipDoc) {
    await removeMember(db, listId, member.accountId);
    await upsertMembership(db, { ...member, status: 'removed', updatedAt: Date.now() });
    const metaDoc = await db.list_meta.findOne(listId).exec();
    if (metaDoc) {
      const meta = metaDoc.toJSON() as any;
      await metaDoc.patch({ currentEpoch: (meta.currentEpoch || 1) + 1, updatedAt: Date.now(), pendingRotation: false });
    }
    setMembers(await listMemberships(db, listId));
    onNotice('Member removed. New list epoch created; removed member will not receive future sync updates.');
  }

  const remaining = items.filter((i) => !i.checked);
  const done = items.filter((i) => i.checked);

  return (
    <main>
      <section className="card">
        <div className="card-head list-head">
          <button className="btn btn-ghost" onClick={onBack} data-testid="back-to-lists">← Lists</button>
          <div className="list-title-block">
            {editingName ? (
              <form className="inline-form" onSubmit={async (e) => { e.preventDefault(); await renameList(db, listId, listName, profile.deviceId); setEditingName(false); onChanged?.(); }}>
                <input value={listName} onChange={(e) => setListName(e.target.value)} maxLength={120} data-testid="rename-list-input" autoFocus />
                <button className="btn btn-primary" type="submit">Save</button>
              </form>
            ) : (
              <h2 className="list-title" onClick={() => setEditingName(true)} data-testid="list-title">{list.name}</h2>
            )}
            <span className="muted small">{remaining.length} to buy · {done.length} done</span>
          </div>
          <div className="button-row">
            <button className="btn btn-ghost" data-testid="share-list" onClick={() => void startShare()}>Share</button>
            <button
              className="btn btn-danger btn-ghost"
              data-testid="archive-list"
              onClick={async () => {
                if (confirm(`Delete list "${list.name}"?`)) {
                  await archiveList(db, listId, profile.deviceId);
                  onChanged?.();
                  onBack();
                }
              }}
            >
              Delete list
            </button>
          </div>
        </div>

        {shareUrl && (
          <div className="sync-invite" data-testid="share-panel">
            <p className="muted small">Owner must stay online to approve. Joiner gets access only after approval.</p>
            {shareQr && <img src={shareQr} alt="Share QR" className="sync-qr" />}
            <input value={shareUrl} readOnly onFocus={(e) => e.currentTarget.select()} />
            <div className="button-row">
              <button className="btn btn-ghost" onClick={() => navigator.clipboard?.writeText(shareUrl)}>Copy link</button>
              <button className="btn btn-ghost" onClick={() => { setShareUrl(null); setShareQr(null); shareSessionRef.current?.stop(); }}>Close</button>
            </div>
            <p className="muted small">Status: {shareStatus || 'waiting'}</p>
            {members.length > 0 && <div className="muted small">Members: {members.map((m) => `${m.accountId.slice(0, 8)} (${m.role}${m.status === 'removed' ? ', removed' : ''})`).join(', ')}</div>}
            {members.filter((m) => m.role !== 'owner' && m.status === 'active').map((m) => (
              <button key={m.id} className="btn btn-danger btn-small" onClick={() => void removeActiveMember(m)}>Remove {m.accountId.slice(0, 8)}</button>
            ))}
            {pendingJoin && (
              <div className="card" data-testid="join-request">
                <strong>Join request</strong>
                <p className="muted small">{pendingJoin.name} ({pendingJoin.accountId?.slice(0, 8)} / {pendingJoin.deviceId?.slice(0, 8)})</p>
                <div className="button-row">
                  <button className="btn btn-primary" data-testid="approve-join" onClick={() => void approveJoin()}>Approve</button>
                  <button className="btn btn-ghost" data-testid="deny-join" onClick={() => void denyJoin()}>Deny</button>
                </div>
              </div>
            )}
          </div>
        )}

        <form className="add-item-form" onSubmit={addItem}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Item name" maxLength={200} data-testid="item-name-input" />
          <input value={qty} onChange={(e) => setQty(e.target.value)} placeholder="Qty" maxLength={40} className="qty-input" data-testid="item-qty-input" />
          <button className="btn btn-primary" disabled={!name.trim()} data-testid="add-item"><Icon name="plus" size={16} /> Add</button>
        </form>
      </section>

      <section className="card">
        {items.length === 0 && <p className="muted" data-testid="items-empty">No items yet. Add your first item above.</p>}
        <ul className="items-list" data-testid="items-list">
          {remaining.map((item) => <ItemRow key={item.id} item={item} db={db} deviceId={profile.deviceId} accountId={profile.accountId} onChanged={onChanged} />)}
          {done.length > 0 && <li className="items-divider"><span>Done</span></li>}
          {done.map((item) => <ItemRow key={item.id} item={item} db={db} deviceId={profile.deviceId} accountId={profile.accountId} onChanged={onChanged} />)}
        </ul>
      </section>
    </main>
  );
}
