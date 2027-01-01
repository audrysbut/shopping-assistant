import { getAppDb, getProfile, saveProfile, type ProfileDoc } from './appDb';
import { bytesToHex, hexToBytes } from './protocol/crypto';
import { buildAddDeviceOp, buildRenameOp, buildRevokeOp, createAccountRoot, mergeDeviceOps, rosterOf, signHeartbeat, summarizeDevices, type AccountRecord, type DeviceHandle, type DeviceOp, type DeviceSummary, type Heartbeat } from './protocol/roster';

const ACCOUNT_KEY = 'shopping-account-v1';
const HEARTBEATS_KEY = 'shopping-heartbeats-v1';

export interface StoredAccount {
  account: AccountRecord;
  device: { accountId: string; deviceId: string; signPrivateKey: string; wrapPrivateKey: string };
}

function loadStored(): StoredAccount | null {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StoredAccount;
  } catch { return null; }
}
function saveStored(value: StoredAccount) { localStorage.setItem(ACCOUNT_KEY, JSON.stringify(value)); }

export function loadStoredAccount(): StoredAccount | null {
  return loadStored();
}

export function saveStoredAccount(value: StoredAccount): void {
  saveStored(value);
}

export function clearStoredAccount(): void {
  localStorage.removeItem(ACCOUNT_KEY);
  localStorage.removeItem(HEARTBEATS_KEY);
}

export function loadHeartbeats(): Heartbeat[] {
  try { return JSON.parse(localStorage.getItem(HEARTBEATS_KEY) || '[]') as Heartbeat[]; } catch { return []; }
}
export function saveHeartbeats(hbs: Heartbeat[]) { localStorage.setItem(HEARTBEATS_KEY, JSON.stringify(hbs.slice(-500))); }

export function toHandle(stored: StoredAccount): DeviceHandle {
  const roster = rosterOf(stored.account);
  const cert = roster.all.get(stored.device.deviceId);
  if (!cert) throw new Error('Local device certificate not found in roster.');
  return {
    accountId: stored.device.accountId,
    deviceId: stored.device.deviceId,
    cert,
    signPrivateKey: hexToBytes(stored.device.signPrivateKey),
    wrapPrivateKey: hexToBytes(stored.device.wrapPrivateKey),
  };
}

export interface AccountBackupState {
  storedAccount: StoredAccount | null;
  heartbeats: Heartbeat[];
}

export function exportAccountState(): AccountBackupState {
  return { storedAccount: loadStored(), heartbeats: loadHeartbeats() };
}

export function importAccountState(state: AccountBackupState) {
  if (state.storedAccount) saveStored(state.storedAccount);
  else localStorage.removeItem(ACCOUNT_KEY);
  saveHeartbeats(state.heartbeats ?? []);
}

export function getOrCreateAccountForProfile(profile: ProfileDoc): StoredAccount {
  const existing = loadStored();
  if (existing) return existing;
  const platform = /Android/i.test(navigator.userAgent) ? 'Android' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iOS' : 'Desktop';
  const fresh = createAccountRoot(profile.createdAt || Date.now(), profile.deviceName, platform);
  const stored: StoredAccount = {
    account: fresh.account,
    device: { accountId: fresh.device.accountId, deviceId: fresh.device.deviceId, signPrivateKey: bytesToHex(fresh.device.signPrivateKey), wrapPrivateKey: bytesToHex(fresh.device.wrapPrivateKey) },
  };
  saveStored(stored);
  return stored;
}

export function syncProfileIds(profile: ProfileDoc, stored: StoredAccount): ProfileDoc {
  if (profile.accountId === stored.account.accountId && profile.deviceId === stored.device.deviceId) return profile;
  return { ...profile, accountId: stored.account.accountId, deviceId: stored.device.deviceId };
}

export function renameThisDevice(stored: StoredAccount, name: string): StoredAccount {
  const handle = toHandle(stored);
  const op = buildRenameOp(stored.account, handle, handle.deviceId, name, Date.now());
  stored.account.ops = [...stored.account.ops, op];
  saveStored(stored);
  return stored;
}

export function removeDevice(stored: StoredAccount, targetDeviceId: string): StoredAccount {
  const handle = toHandle(stored);
  const op = buildRevokeOp(stored.account, handle, targetDeviceId, Date.now());
  stored.account.ops = [...stored.account.ops, op];
  saveStored(stored);
  return stored;
}

export function recordLocalSync(stored: StoredAccount, perList: Record<string, number> = {}): Heartbeat[] {
  const handle = toHandle(stored);
  const hb = signHeartbeat(handle, { lastSyncAt: Date.now(), perList }, Date.now());
  const all = loadHeartbeats().filter((h) => !(h.deviceId === hb.deviceId && h.accountId === hb.accountId));
  all.push(hb);
  saveHeartbeats(all);
  return all;
}

export function deviceSummaries(stored: StoredAccount): DeviceSummary[] {
  return summarizeDevices(rosterOf(stored.account), loadHeartbeats(), Date.now());
}

export function isThisDeviceRevoked(stored: StoredAccount): boolean {
  const roster = rosterOf(stored.account);
  return !roster.active.has(stored.device.deviceId);
}

export function createPairingJoiner(name: string): StoredAccount {
  const platform = /Android/i.test(navigator.userAgent) ? 'Android' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iOS' : 'Desktop';
  const fresh = createAccountRoot(Date.now(), name || 'New device', platform);
  return { account: fresh.account, device: { accountId: fresh.device.accountId, deviceId: fresh.device.deviceId, signPrivateKey: bytesToHex(fresh.device.signPrivateKey), wrapPrivateKey: bytesToHex(fresh.device.wrapPrivateKey) } };
}

export function approvePairing(host: StoredAccount, joinerCert: any): StoredAccount {
  const handle = toHandle(host);
  const op = buildAddDeviceOp(host.account, handle, { ...joinerCert, accountId: host.account.accountId }, Date.now());
  host.account.ops = [...host.account.ops, op];
  saveStored(host);
  return host;
}


export function mergeIncomingAccountState(incoming: { ops?: DeviceOp[]; heartbeats?: Heartbeat[] }): StoredAccount | null {
  const stored = loadStored();
  if (!stored) return null;
  if (incoming.ops?.length) {
    stored.account.ops = mergeDeviceOps(stored.account.ops, incoming.ops);
  }
  if (incoming.heartbeats?.length) {
    const all = loadHeartbeats();
    for (const hb of incoming.heartbeats) {
      if (!all.some(x => x.deviceId === hb.deviceId && x.signedAt === hb.signedAt)) all.push(hb);
    }
    saveHeartbeats(all);
  }
  saveStored(stored);
  return stored;
}
