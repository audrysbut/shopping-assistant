import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../../components/Icons';
import { ItemRow } from './ItemRow';
import { useListShare } from './useListShare';
import type { LabConfig } from '../../lib/config';
import { archiveList, createItem, renameList, type AppDatabase, type ItemDoc, type ListDoc, type ProfileDoc } from '../../lib/appDb';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  config: LabConfig;
  list: ListDoc | null;
  listId: string;
  items: ItemDoc[];
  onBack: () => void;
  onNotice: (m: string) => void;
  onChanged?: () => void;
}

export function ListScreen({ db, profile, config, list, listId, items, onBack, onNotice, onChanged }: Props) {
  const [name, setName] = useState('');
  const [qty, setQty] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [listName, setListName] = useState('');

  const share = useListShare({ db, profile, config, listId, onNotice });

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
            <button className="btn btn-ghost" data-testid="share-list" onClick={() => void share.startShare()}>Share</button>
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

        {share.shareUrl && (
          <div className="sync-invite" data-testid="share-panel">
            <p className="muted small">Owner must stay online to approve. Joiner gets access only after approval.</p>
            {share.shareQr && <img src={share.shareQr} alt="Share QR" className="sync-qr" />}
            <input value={share.shareUrl} readOnly onFocus={(e) => e.currentTarget.select()} />
            <div className="button-row">
              <button className="btn btn-ghost" onClick={() => navigator.clipboard?.writeText(share.shareUrl!)}>Copy link</button>
              <button className="btn btn-ghost" onClick={share.closeShare}>Close</button>
            </div>
            <p className="muted small">Status: {share.shareStatus || 'waiting'}</p>
            {share.members.length > 0 && <div className="muted small">Members: {share.members.map((m) => `${m.accountId.slice(0, 8)} (${m.role}${m.status === 'removed' ? ', removed' : ''})`).join(', ')}</div>}
            {share.members.filter((m) => m.role !== 'owner' && m.status === 'active').map((m) => (
              <button key={m.id} className="btn btn-danger btn-small" onClick={() => void share.removeActiveMember(m)}>Remove {m.accountId.slice(0, 8)}</button>
            ))}
            {share.pendingJoin && (
              <div className="card" data-testid="join-request">
                <strong>Join request</strong>
                <p className="muted small">{share.pendingJoin.name} ({share.pendingJoin.accountId?.slice(0, 8)} / {share.pendingJoin.deviceId?.slice(0, 8)})</p>
                <div className="button-row">
                  <button className="btn btn-primary" data-testid="approve-join" onClick={() => void share.approveJoin()}>Approve</button>
                  <button className="btn btn-ghost" data-testid="deny-join" onClick={() => void share.denyJoin()}>Deny</button>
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
