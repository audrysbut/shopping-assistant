import { useEffect, useMemo, useRef, useState } from 'react';
import LabApp from './LabApp';
import { BrandMark, Icon } from './components/Icons';
import { ScannerModal } from './components/ScannerModal';
import {
  archiveList,
  createItem,
  createList,
  deleteItem,
  exportBackup,
  getAppDb,
  getProfile,
  getSyncPayload,
  importBackup,
  listItems,
  mergeSyncPayload,
  newId,
  patchItem,
  renameList,
  saveProfile,
  subscribeItems,
  subscribeLists,
  type AppDatabase,
  type ItemDoc,
  type ListDoc,
  type ProfileDoc,
} from './lib/appDb';
import {
  deviceSummaries,
  exportAccountState,
  getOrCreateAccountForProfile,
  importAccountState,
  isThisDeviceRevoked,
  loadHeartbeats,
  mergeIncomingAccountState,
  recordLocalSync,
  removeDevice,
  renameThisDevice,
  syncProfileIds,
  type StoredAccount,
} from './lib/accountStore';
import { buildIceServers, defaultConfig, loadConfig, saveConfig, type LabConfig } from './lib/config';
import { createInvitePayload, inviteLink, isInviteExpired, parseInviteInput, type InvitePayload } from './lib/invite';
import { hexToBytes, sha256HexOf, signText, verifyText } from './lib/protocol/crypto';
import { rosterOf } from './lib/protocol/roster';
import { makeQrDataUrl } from './lib/qr';
import { AppSyncSession, type SessionState } from './lib/appSync';
import {
  decryptBackup,
  downloadJson,
  encryptBackup,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  readJsonFile,
  sha256Hex,
  type EncryptedBackup,
} from './lib/recovery';

type Route =
  | { name: 'lists' }
  | { name: 'list'; listId: string }
  | { name: 'settings' }
  | { name: 'lab' };

function parseRoute(hash: string): Route {
  if (hash.startsWith('#/lab') || hash.startsWith('#/invite/')) return { name: 'lab' };
  if (hash.startsWith('#/settings')) return { name: 'settings' };
  const match = hash.match(/^#\/list\/([^/]+)/);
  if (match) return { name: 'list', listId: decodeURIComponent(match[1]) };
  return { name: 'lists' };
}

function nav(hash: string) {
  window.location.hash = hash;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export default function App() {
  const [hash, setHash] = useState(window.location.hash || '#/');
  useEffect(() => {
    const onHash = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const route = useMemo(() => parseRoute(hash), [hash]);

  const [db, setDb] = useState<AppDatabase | null>(null);
  const [profile, setProfile] = useState<ProfileDoc | null>(null);
  const [account, setAccount] = useState<StoredAccount | null>(null);
  const [lists, setLists] = useState<ListDoc[]>([]);
  const [items, setItems] = useState<ItemDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [config, setConfig] = useState<LabConfig>(() => { try { return loadConfig(); } catch { return defaultConfig(); } });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const database = await getAppDb();
        let p = await getProfile(database);
        let acct: StoredAccount | null = null;
        if (p) {
          acct = getOrCreateAccountForProfile(p);
          const synced = syncProfileIds(p, acct);
          if (synced !== p) { await saveProfile(database, synced); p = synced; }
          if (isThisDeviceRevoked(acct)) {
            // Revoked device: wipe local data/keys.
            localStorage.removeItem('shopping-account-v1');
            localStorage.removeItem('shopping-heartbeats-v1');
            await importBackup(database, { format: 'shopping-assistant-backup', version: 1, exportedAt: new Date().toISOString(), profile: null, lists: [], items: [] });
            p = null;
            acct = null;
            setNotice('This device was removed from the account. Local data was wiped.');
          } else {
            recordLocalSync(acct);
          }
        }
        if (cancelled) return;
        setDb(database);
        setProfile(p);
        setAccount(acct);
        setLoading(false);
      } catch (e) {
        if (!cancelled) { setError(e instanceof Error ? e.message : String(e)); setLoading(false); }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!db) return;
    return subscribeLists(db, setLists);
  }, [db]);

  useEffect(() => {
    if (!db || route.name !== 'list') { setItems([]); return; }
    return subscribeItems(db, route.listId, setItems);
  }, [db, route]);

  const activeList = route.name === 'list' ? lists.find((l) => l.id === route.listId) ?? null : null;

  async function refreshProfile(database: AppDatabase) {
    setProfile(await getProfile(database));
  }

  if (route.name === 'lab') return <LabApp />;

  return (
    <div className="app-shell real-app">
      <header className="topbar">
        <button className="brand" onClick={() => nav('#/')} aria-label="Home">
          <BrandMark />
          <div className="brand-text">
            <span className="eyebrow">Offline-first</span>
            <strong>Shopping Assistant</strong>
          </div>
        </button>
        <div className="topbar-actions">
          {profile && (
            <button className="icon-btn icon-btn-bordered" aria-label="Settings" onClick={() => nav('#/settings')} data-testid="open-settings">
              <Icon name="settings" size={18} />
            </button>
          )}
        </div>
      </header>

      {error && <div className="banner error" role="alert">{error}</div>}
      {notice && <div className="banner notice" role="status">{notice}<button className="link-btn" onClick={() => setNotice(null)}>Dismiss</button></div>}

      {loading && <div className="card"><p>Loading local database…</p></div>}

      {!loading && db && !profile && (
        <Onboarding db={db} onDone={async (p, acct) => { setProfile(p); setAccount(acct); setNotice('Account created locally. Save your recovery phrase from Settings.'); nav('#/settings'); }} />
      )}

      {!loading && db && profile && route.name === 'lists' && (
        <ListsScreen
          db={db}
          profile={profile}
          lists={lists}
          onOpen={(id) => nav(`#/list/${encodeURIComponent(id)}`)}
        />
      )}

      {!loading && db && profile && route.name === 'list' && (
        <ListScreen
          db={db}
          profile={profile}
          list={activeList}
          listId={route.listId}
          items={items}
          onBack={() => nav('#/')}
          onMissing={() => nav('#/')}
        />
      )}

      {!loading && db && profile && route.name === 'settings' && (
        <SettingsScreen
          db={db}
          profile={profile}
          account={account}
          config={config}
          onConfigChange={(c) => { saveConfig(c); setConfig(c); }}
          onAccountChange={setAccount}
          onProfileChange={setProfile}
          onNotice={setNotice}
          onError={setError}
          onBack={() => nav('#/')}
        />
      )}

      <footer className="footer">
        <span>Local-only data · no server</span>
        <button className="link-btn" onClick={() => nav('#/lab')}>Open risk lab</button>
      </footer>
    </div>
  );
}

function Onboarding({ db, onDone }: { db: AppDatabase; onDone: (profile: ProfileDoc, account: StoredAccount) => Promise<void> }) {
  const [deviceName, setDeviceName] = useState(() => {
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'My Android phone';
    if (/iPhone|iPad/i.test(ua)) return 'My iPhone';
    return 'My device';
  });
  const [phrase] = useState(() => generateRecoveryPhrase());
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function create() {
    setBusy(true); setErr(null);
    try {
      const now = Date.now();
      const platform = /Android/i.test(navigator.userAgent) ? 'Android' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iOS' : 'Desktop';
      const { createAccountRoot } = await import('./lib/protocol/roster');
      const { bytesToHex } = await import('./lib/protocol/crypto');
      const fresh = createAccountRoot(now, deviceName.trim() || 'My device', platform);
      const acct: StoredAccount = {
        account: fresh.account,
        device: { accountId: fresh.device.accountId, deviceId: fresh.device.deviceId, signPrivateKey: bytesToHex(fresh.device.signPrivateKey), wrapPrivateKey: bytesToHex(fresh.device.wrapPrivateKey) },
      };
      localStorage.setItem('shopping-account-v1', JSON.stringify(acct));
      const profile: ProfileDoc = {
        id: 'local',
        accountId: fresh.account.accountId,
        deviceId: fresh.device.deviceId,
        deviceName: deviceName.trim() || 'My device',
        createdAt: now,
        recoveryPhraseHash: await sha256Hex(normalizeRecoveryPhrase(phrase)),
      };
      await saveProfile(db, profile);
      await onDone(profile, acct);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  return (
    <main className="card onboarding" data-testid="onboarding">
      <span className="eyebrow">Welcome</span>
      <h1>Set up this device</h1>
      <p className="muted">Your shopping lists live only on this device. No server, no account password. You’ll get a recovery phrase for backup restore.</p>
      <label className="field">
        <span className="field-label">Device name</span>
        <input value={deviceName} onChange={(e) => setDeviceName(e.target.value)} maxLength={60} data-testid="device-name-input" />
      </label>
      <div className="recovery-box" data-testid="recovery-phrase-box">
        <div className="field-label">Recovery phrase (save this now)</div>
        <p className="recovery-phrase" data-testid="recovery-phrase">{phrase}</p>
        <p className="muted small">Keep it private. You’ll need it with a backup file to restore on a new device. Phrase alone cannot recover lost data.</p>
      </div>
      <label className="check-row">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="confirm-phrase" />
        <span>I saved my recovery phrase</span>
      </label>
      {err && <div className="banner error">{err}</div>}
      <button className="btn btn-primary" disabled={!confirmed || busy || !deviceName.trim()} onClick={create} data-testid="create-account">
        {busy ? 'Creating…' : 'Create local account'}
      </button>
    </main>
  );
}

function ListsScreen({ db, profile, lists, onOpen }: { db: AppDatabase; profile: ProfileDoc; lists: ListDoc[]; onOpen: (id: string) => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try { const list = await createList(db, name, profile.deviceId); setName(''); onOpen(list.id); }
    finally { setBusy(false); }
  }
  return (
    <main>
      <section className="card">
        <div className="card-head">
          <div>
            <span className="eyebrow">Your lists</span>
            <h2>Shopping lists</h2>
          </div>
        </div>
        <form className="inline-form" onSubmit={add}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New list name" maxLength={120} data-testid="new-list-name" />
          <button className="btn btn-primary" disabled={busy || !name.trim()} data-testid="create-list"><Icon name="plus" size={16} /> Create</button>
        </form>
      </section>
      <section className="list-grid" aria-label="Lists">
        {lists.length === 0 && <div className="card empty-state" data-testid="lists-empty"><p>No lists yet. Create one for your next shop.</p></div>}
        {lists.map((list) => (
          <button key={list.id} className="card list-card" onClick={() => onOpen(list.id)} data-testid="list-card" data-list-id={list.id}>
            <div className="list-card-top">
              <strong>{list.name}</strong>
              <span className="muted small">Updated {fmtTime(list.updatedAt)}</span>
            </div>
          </button>
        ))}
      </section>
    </main>
  );
}

function ListScreen({ db, profile, list, listId, items, onBack }: { db: AppDatabase; profile: ProfileDoc; list: ListDoc | null; listId: string; items: ItemDoc[]; onBack: () => void; onMissing: () => void }) {
  const [name, setName] = useState('');
  const [qty, setQty] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [listName, setListName] = useState('');
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareQr, setShareQr] = useState<string | null>(null);

  useEffect(() => { setListName(list?.name ?? ''); }, [list?.name]);

  if (!list) {
    return <main className="card"><p>List not found.</p><button className="btn btn-ghost" onClick={onBack}>Back</button></main>;
  }

  async function addItem(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    await createItem(db, { listId, name, quantity: qty, deviceId: profile.deviceId });
    setName(''); setQty('');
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
              <form className="inline-form" onSubmit={async (e) => { e.preventDefault(); await renameList(db, listId, listName, profile.deviceId); setEditingName(false); }}>
                <input value={listName} onChange={(e) => setListName(e.target.value)} maxLength={120} data-testid="rename-list-input" autoFocus />
                <button className="btn btn-primary" type="submit">Save</button>
              </form>
            ) : (
              <h2 className="list-title" onClick={() => setEditingName(true)} data-testid="list-title">{list.name}</h2>
            )}
            <span className="muted small">{remaining.length} to buy · {done.length} done</span>
          </div>
          <div className="button-row">
            <button className="btn btn-ghost" data-testid="share-list" onClick={async () => {
              const invite = createInvitePayload({ publicKey: profile.accountId.padEnd(64,'0').slice(0,64), relays: defaultConfig().relays, ttlMs: 15*60*1000, now: Date.now() });
              const url = inviteLink(invite, window.location.origin + import.meta.env.BASE_URL);
              setShareUrl(url); setShareQr(await makeQrDataUrl(url));
            }}>Share</button>
            <button className="btn btn-danger btn-ghost" data-testid="archive-list" onClick={async () => { if (confirm(`Delete list "${list.name}"?`)) { await archiveList(db, listId, profile.deviceId); onBack(); } }}>Delete list</button>
          </div>
        </div>
        {shareUrl && (
          <div className="sync-invite" data-testid="share-panel">
            <p className="muted small">Share invite (foundation). Full owner-approval/key-rotation flow is next.</p>
            {shareQr && <img src={shareQr} alt="Share QR" className="sync-qr" />}
            <input value={shareUrl} readOnly onFocus={(e)=>e.currentTarget.select()} />
            <div className="button-row"><button className="btn btn-ghost" onClick={()=>navigator.clipboard?.writeText(shareUrl)}>Copy link</button><button className="btn btn-ghost" onClick={()=>{setShareUrl(null); setShareQr(null);}}>Close</button></div>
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
          {remaining.map((item) => <ItemRow key={item.id} item={item} db={db} deviceId={profile.deviceId} />)}
          {done.length > 0 && <li className="items-divider"><span>Done</span></li>}
          {done.map((item) => <ItemRow key={item.id} item={item} db={db} deviceId={profile.deviceId} />)}
        </ul>
      </section>
    </main>
  );
}

function ItemRow({ item, db, deviceId }: { item: ItemDoc; db: AppDatabase; deviceId: string }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(item.name);
  const [qty, setQty] = useState(item.quantity);
  const [note, setNote] = useState(item.note);
  useEffect(() => { setName(item.name); setQty(item.quantity); setNote(item.note); }, [item.name, item.quantity, item.note]);

  if (editing) {
    return (
      <li className="item-row editing" data-testid="item-row" data-item-id={item.id}>
        <form className="item-edit-form" onSubmit={async (e) => { e.preventDefault(); await patchItem(db, item.id, { name, quantity: qty, note }, deviceId); setEditing(false); }}>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} data-testid="edit-item-name" />
          <input value={qty} onChange={(e) => setQty(e.target.value)} maxLength={40} placeholder="Qty" className="qty-input" />
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={400} placeholder="Note" />
          <div className="item-actions">
            <button className="btn btn-primary btn-small" type="submit">Save</button>
            <button className="btn btn-ghost btn-small" type="button" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={`item-row ${item.checked ? 'checked' : ''}`} data-testid="item-row" data-item-id={item.id}>
      <label className="item-check">
        <input type="checkbox" checked={item.checked} onChange={(e) => patchItem(db, item.id, { checked: e.target.checked }, deviceId)} data-testid="item-checkbox" />
        <span className="item-name">{item.name}</span>
      </label>
      {item.quantity && <span className="item-qty" data-testid="item-qty">{item.quantity}</span>}
      {item.note && <span className="item-note muted small">{item.note}</span>}
      <div className="item-actions">
        <button className="icon-btn" aria-label="Edit" onClick={() => setEditing(true)} data-testid="edit-item"><Icon name="settings" size={15} /></button>
        <button className="icon-btn danger" aria-label="Delete" onClick={() => deleteItem(db, item.id, deviceId)} data-testid="delete-item">×</button>
      </div>
    </li>
  );
}

function SettingsScreen({ db, profile, account, config, onConfigChange, onAccountChange, onProfileChange, onNotice, onError, onBack }: { db: AppDatabase; profile: ProfileDoc; account: StoredAccount | null; config: LabConfig; onConfigChange: (c: LabConfig) => void; onAccountChange: (a: StoredAccount | null) => void; onProfileChange: (p: ProfileDoc) => void; onNotice: (m: string) => void; onError: (m: string) => void; onBack: () => void }) {
  const [deviceName, setDeviceName] = useState(profile.deviceName);
  const [reveal, setReveal] = useState(false);
  const [phrase, setPhrase] = useState('');
  const [importPhrase, setImportPhrase] = useState('');
  const [busy, setBusy] = useState(false);

  async function saveName() {
    const next = { ...profile, deviceName: deviceName.trim() || profile.deviceName };
    await saveProfile(db, next);
    onProfileChange(next);
    if (account) { onAccountChange(renameThisDevice(account, next.deviceName)); }
    onNotice('Device name saved.');
  }

  async function doExport() {
    setBusy(true);
    try {
      const p = normalizeRecoveryPhrase(phrase);
      if (!p) throw new Error('Enter your recovery phrase to encrypt the backup.');
      const hash = await sha256Hex(p);
      if (hash !== profile.recoveryPhraseHash) throw new Error('Recovery phrase does not match this account.');
      const payload = await exportBackup(db);
      payload.accountState = exportAccountState();
      const encrypted = await encryptBackup(p, payload);
      downloadJson(`shopping-backup-${new Date().toISOString().slice(0, 10)}.json`, encrypted);
      onNotice('Encrypted backup downloaded.');
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function doImport(file: File) {
    setBusy(true);
    try {
      const p = normalizeRecoveryPhrase(importPhrase);
      if (!p) throw new Error('Enter the recovery phrase for this backup.');
      const raw = await readJsonFile(file) as EncryptedBackup;
      const payload = await decryptBackup(p, raw) as Awaited<ReturnType<typeof exportBackup>> & { accountState?: any };
      await importBackup(db, payload);
      if (payload.accountState) importAccountState(payload.accountState);
      const next = await getProfile(db);
      if (next) onProfileChange(next);
      onAccountChange(payload.accountState?.storedAccount ?? null);
      onNotice('Backup imported. Local data was replaced by the backup.');
      onBack();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return (
    <main className="card" data-testid="settings-screen">
      <div className="card-head">
        <button className="btn btn-ghost" onClick={onBack}>← Back</button>
        <h2>Settings</h2>
      </div>

      <section className="settings-section">
        <h3>This device</h3>
        <label className="field"><span className="field-label">Device name</span>
          <input value={deviceName} onChange={(e) => setDeviceName(e.target.value)} maxLength={60} data-testid="settings-device-name" />
        </label>
        <button className="btn btn-ghost" onClick={saveName} data-testid="save-device-name">Save name</button>
        <p className="muted small">Device ID: <code>{profile.deviceId}</code></p>
        <p className="muted small">Account ID: <code>{profile.accountId}</code></p>
      </section>

      <section className="settings-section" data-testid="devices-section">
        <h3>Devices</h3>
        <p className="muted small">Devices on this account. Last sync is self-reported by each device. You can remove a lost device from any active device on this account.</p>
        {!account && <p className="muted small">No device identity yet.</p>}
        {account && (
          <ul className="device-list">
            {deviceSummaries(account).map((d) => (
              <li key={d.deviceId} className={`device-row ${d.status}`} data-testid="device-row">
                <div className="device-main">
                  <strong>{d.name}</strong> {d.deviceId === profile.deviceId && <span className="pill">This device</span>}
                  <span className={`pill ${d.status}`}>{d.status}</span>
                  <div className="muted small">Fingerprint: <code>{d.fingerprint}</code> · Added {fmtTime(d.addedAt)}</div>
                  <div className="muted small">Last sync: {d.lastSyncAt ? fmtTime(d.lastSyncAt) : 'Never synced'} {d.lastSyncSource !== 'none' ? '(self-reported)' : ''}</div>
                  {Object.keys(d.perList).length > 0 && (
                    <details className="muted small"><summary>Per-list sync</summary>
                      <ul className="per-list-sync">{Object.entries(d.perList).map(([listId, ts]) => <li key={listId}><code>{listId.slice(0,8)}</code> — {fmtTime(ts)}</li>)}</ul>
                    </details>
                  )}
                </div>
                {d.status === 'active' && d.deviceId !== profile.deviceId && (
                  <button className="btn btn-danger btn-small" data-testid="remove-device" onClick={() => {
                    if (!account) return;
                    if (!confirm(`Remove "${d.name}" (${d.fingerprint})? It will lose access to future updates and will wipe local data when it reconnects.`)) return;
                    try { onAccountChange({ ...removeDevice(account, d.deviceId) }); onNotice(`Device "${d.name}" removed.`); }
                    catch (e) { onError(e instanceof Error ? e.message : String(e)); }
                  }}>Remove</button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-section">
        <h3>Recovery & backup</h3>
        <p className="muted small">Easiest path: keep your recovery phrase safe and export an encrypted backup file manually. Phrase + backup restores data on a new device. Phrase alone cannot recover lost data.</p>
        <label className="field"><span className="field-label">Recovery phrase (for export/import)</span>
          <input type={reveal ? 'text' : 'password'} value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder="Enter 12-word recovery phrase" data-testid="backup-phrase" />
        </label>
        <label className="check-row"><input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} /> <span>Show phrase</span></label>
        <div className="button-row">
          <button className="btn btn-primary" onClick={doExport} disabled={busy} data-testid="export-backup">Export encrypted backup</button>
        </div>
        <div className="danger-zone">
          <label className="field"><span className="field-label">Restore from backup file (replaces local data)</span>
            <input type="password" value={importPhrase} onChange={(e) => setImportPhrase(e.target.value)} placeholder="Recovery phrase for backup" data-testid="import-phrase" />
          </label>
          <input type="file" accept="application/json,.json" data-testid="import-backup-file" onChange={(e) => { const f = e.target.files?.[0]; if (f) void doImport(f); e.currentTarget.value = ''; }} />
        </div>
      </section>

      <section className="settings-section">
        <h3>Sync (same account)</h3>
        <p className="muted small">Sync lists/items and device roster with another device on the same account. Both devices must be online at the same time. Use backup import on a new device first for the easy pairing path, then sync here for updates.</p>
        {account && <SyncPanel db={db} profile={profile} account={account} config={config} onAccountChange={onAccountChange} onNotice={onNotice} onError={onError} />}
      </section>

      <section className="settings-section">
        <h3>About sync/sharing status</h3>
        <p className="muted small">Same-account sync is active (manual, while both devices are open). Sharing with other accounts, owner approval, key rotation, and stability-aware cleanup are next phases. The risk lab remains available from the footer.</p>
      </section>
    </main>
  );
}

function SyncPanel({ db, profile, account, config, onAccountChange, onNotice, onError }: { db: AppDatabase; profile: ProfileDoc; account: StoredAccount; config: LabConfig; onAccountChange: (a: StoredAccount) => void; onNotice: (m: string) => void; onError: (m: string) => void }) {
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [joinUrl, setJoinUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const sessionRef = useRef<AppSyncSession | null>(null);

  const handlers = useMemo(() => ({
    getPayload: async () => {
      const payload = await getSyncPayload(db);
      const acct = JSON.parse(localStorage.getItem('shopping-account-v1') || 'null') as StoredAccount | null;
      const body = { lists: payload.lists, items: payload.items, accountOps: acct?.account.ops ?? [], heartbeats: loadHeartbeats(), sentAt: Date.now(), deviceId: profile.deviceId, accountId: profile.accountId };
      const sig = acct ? signText(sha256HexOf(JSON.stringify(body)), hexToBytes(acct.device.signPrivateKey)) : '';
      return { ...body, signature: sig, signPublicKey: acct ? rosterOf(acct.account).active.get(acct.device.deviceId)?.signPublicKey ?? '' : '' } as any;
    },
    onPayload: async (payload: any) => {
      if (!payload || payload.accountId !== profile.accountId) throw new Error('Sync rejected: different account.');
      if (payload.signature && payload.signPublicKey) {
        const { signature, signPublicKey, ...body } = payload;
        const ok = verifyText(sha256HexOf(JSON.stringify(body)), signPublicKey, signature);
        if (!ok) throw new Error('Sync rejected: invalid device signature.');
      }
      await mergeSyncPayload(db, { lists: payload.lists ?? [], items: payload.items ?? [] });
      const merged = mergeIncomingAccountState({ ops: payload.accountOps ?? [], heartbeats: payload.heartbeats ?? [] });
      if (merged) onAccountChange({ ...merged });
      const acct = JSON.parse(localStorage.getItem('shopping-account-v1') || 'null') as StoredAccount | null;
      if (acct) {
        const listsNow = await getSyncPayload(db);
        const perList: Record<string, number> = {};
        for (const l of listsNow.lists) perList[l.id] = l.updatedAt;
        recordLocalSync(acct, perList);
      }
      onNotice('Sync data received and merged.');
    },
  }), [db, profile.deviceId, profile.accountId, onAccountChange, onNotice]);

  useEffect(() => () => { sessionRef.current?.stop(); }, []);

  async function startHost() {
    setBusy(true); onError('');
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
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function join() {
    setBusy(true); onError('');
    try {
      const invite = parseInviteInput(joinUrl);
      if (isInviteExpired(invite)) throw new Error('Invite expired.');
      sessionRef.current?.stop();
      const session = new AppSyncSession();
      sessionRef.current = session;
      session.subscribe(setSessionState);
      await session.join(invite, { iceServers: buildIceServers(config), forceRelay: config.forceRelay, profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName }, handlers });
      setInviteUrl(null); setQr(null);
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return (
    <div className="sync-panel" data-testid="sync-panel">
      <div className="button-row">
        <button className="btn btn-primary" onClick={startHost} disabled={busy} data-testid="sync-create-invite">Create sync invite</button>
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
          <button className="btn btn-ghost" onClick={join} disabled={busy || !joinUrl.trim()} data-testid="sync-join">Join</button>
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
