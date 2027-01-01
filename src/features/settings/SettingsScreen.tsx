import { useState } from 'react';
import { PairHostPanel } from '../pairing/PairHostPanel';
import { CleanupPanel } from './CleanupPanel';
import { SyncPanel } from '../sync/SyncPanel';
import { deviceSummaries, exportAccountState, importAccountState, removeDevice, renameThisDevice, type StoredAccount } from '../../lib/accountStore';
import { exportBackup, getProfile, importBackup, saveProfile, type AppDatabase, type ProfileDoc } from '../../lib/appDb';
import type { LabConfig } from '../../lib/config';
import { decryptBackup, downloadJson, encryptBackup, normalizeRecoveryPhrase, readJsonFile, sha256Hex, type EncryptedBackup } from '../../lib/recovery';
import { fmtTime } from '../../app/routes';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  account: StoredAccount | null;
  config: LabConfig;
  onConfigChange: (c: LabConfig) => void;
  onAccountChange: (a: StoredAccount | null) => void;
  onProfileChange: (p: ProfileDoc) => void;
  onNotice: (m: string) => void;
  onError: (m: string) => void;
  onBack: () => void;
  onChanged?: () => void;
}

export function SettingsScreen({ db, profile, account, config, onAccountChange, onProfileChange, onNotice, onError, onBack, onChanged }: Props) {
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
      (payload as any).accountState = exportAccountState();
      const encrypted = await encryptBackup(p, payload);
      downloadJson(`shopping-backup-${new Date().toISOString().slice(0, 10)}.json`, encrypted);
      onNotice('Encrypted backup downloaded.');
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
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
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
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
        <button className="btn btn-ghost" onClick={() => void saveName()} data-testid="save-device-name">Save name</button>
        <p className="muted small">Device ID: <code>{profile.deviceId}</code></p>
        <p className="muted small">Account ID: <code>{profile.accountId}</code></p>
      </section>

      <section className="settings-section" data-testid="devices-section">
        <h3>Devices</h3>
        <p className="muted small">Devices on this account. Last sync is self-reported by each device. You can remove a lost device from any active device on this account.</p>
        {account && <PairHostPanel db={db} profile={profile} account={account} config={config} onAccountChange={(a) => onAccountChange(a)} onNotice={onNotice} onError={onError} />}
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
                      <ul className="per-list-sync">{Object.entries(d.perList).map(([listId, ts]) => <li key={listId}><code>{listId.slice(0, 8)}</code> — {fmtTime(ts as number)}</li>)}</ul>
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
          <button className="btn btn-primary" onClick={() => void doExport()} disabled={busy} data-testid="export-backup">Export encrypted backup</button>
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
        {account && <SyncPanel db={db} profile={profile} account={account} config={config} onAccountChange={(a) => onAccountChange(a)} onNotice={onNotice} onError={onError} />}
      </section>

      <section className="settings-section">
        <h3>Cleanup</h3>
        <p className="muted small">Deleted items are kept as tombstones for 30 days, then compacted automatically on startup. Items deleted less than 30 days ago are retained.</p>
        <CleanupPanel db={db} account={account} onChanged={onChanged} />
      </section>

      <section className="settings-section">
        <h3>About sync/sharing status</h3>
        <p className="muted small">Same-account sync is active (manual, while both devices are open). Sharing with other accounts, owner approval, key rotation, and stability-aware cleanup are next phases. The risk lab remains available from the footer.</p>
      </section>
    </main>
  );
}
