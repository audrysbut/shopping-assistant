import { useState } from 'react';
import { getProfile, importBackup, saveProfile, type AppDatabase, type ProfileDoc } from '../../lib/appDb';
import { importAccountState, saveStoredAccount, type StoredAccount } from '../../lib/accountStore';
import { bytesToHex } from '../../lib/protocol/crypto';
import { createAccountRoot } from '../../lib/protocol/roster';
import { decryptBackup, generateRecoveryPhrase, normalizeRecoveryPhrase, readJsonFile, sha256Hex, type EncryptedBackup } from '../../lib/recovery';

interface Props {
  db: AppDatabase;
  onDone: (profile: ProfileDoc, account: StoredAccount) => Promise<void>;
}

export function OnboardingScreen({ db, onDone }: Props) {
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
  const [importPhrase, setImportPhrase] = useState('');

  async function createAccount() {
    setBusy(true);
    setErr(null);
    try {
      const now = Date.now();
      const platform = /Android/i.test(navigator.userAgent) ? 'Android' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iOS' : 'Desktop';
      const fresh = createAccountRoot(now, deviceName.trim() || 'My device', platform);
      const acct: StoredAccount = {
        account: fresh.account,
        device: {
          accountId: fresh.device.accountId,
          deviceId: fresh.device.deviceId,
          signPrivateKey: bytesToHex(fresh.device.signPrivateKey),
          wrapPrivateKey: bytesToHex(fresh.device.wrapPrivateKey),
        },
      };
      // Persist the freshly created local account before saving the profile.
      saveStoredAccount(acct);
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
    } finally {
      setBusy(false);
    }
  }

  async function restoreFromBackup(file: File) {
    try {
      setBusy(true);
      setErr(null);
      const raw = await readJsonFile(file) as EncryptedBackup;
      const payload = await decryptBackup(normalizeRecoveryPhrase(importPhrase), raw) as any;
      await importBackup(db, payload);
      if (payload.accountState) {
        importAccountState(payload.accountState);
      }
      const next = await getProfile(db);
      if (next) {
        const acct = payload.accountState?.storedAccount ?? null;
        await onDone(next, acct);
      }
    } catch (err) {
      setErr(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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
      <button className="btn btn-primary" disabled={!confirmed || busy || !deviceName.trim()} onClick={() => void createAccount()} data-testid="create-account">
        {busy ? 'Creating…' : 'Create local account'}
      </button>
      <hr />
      <details className="restore-block">
        <summary>Restore from backup (existing account)</summary>
        <p className="muted small">Use your recovery phrase and encrypted backup file. This is the easy pairing/recovery path.</p>
        <label className="field"><span className="field-label">Recovery phrase</span>
          <input type="password" value={importPhrase} onChange={(e) => setImportPhrase(e.target.value)} placeholder="12-word recovery phrase" data-testid="onboarding-import-phrase" />
        </label>
        <input
          type="file"
          accept="application/json,.json"
          data-testid="onboarding-import-file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            void restoreFromBackup(f);
            e.currentTarget.value = '';
          }}
        />
      </details>
    </main>
  );
}
