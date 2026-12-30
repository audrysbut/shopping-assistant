import { generateEncryptionKeyPair, generateSigningKeyPair, randomId, sha256HexOf, signText, verifyText } from './crypto';

const DEVICE_OP_DOMAIN = 'shopping-lab/device-op/v1';
const HEARTBEAT_DOMAIN = 'shopping-lab/heartbeat/v1';
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export interface DeviceCert {
  deviceId: string;
  accountId: string;
  signPublicKey: string;
  wrapPublicKey: string;
  name: string;
  platform: string;
  addedAt: number;
}
export type DeviceOpKind = 'add' | 'rename' | 'revoke';
export interface DeviceOpFields {
  accountId: string;
  kind: DeviceOpKind;
  actorType: 'root' | 'device';
  actorId: string;
  subjectDeviceId: string;
  cert?: DeviceCert;
  name?: string;
  createdAt: number;
  nonce: string;
  basedOn: string[];
}
export interface DeviceOp extends DeviceOpFields { signature: string; id: string; }
export interface DeviceHandle { accountId: string; deviceId: string; cert: DeviceCert; signPrivateKey: Uint8Array; wrapPrivateKey: Uint8Array; }
export interface AccountRecord { accountId: string; rootPublicKey: string; rootPrivateKey?: Uint8Array; ops: DeviceOp[]; }
export interface RosterState { accountId: string; rootPublicKey: string; active: Map<string, DeviceCert>; all: Map<string, DeviceCert>; revoked: Set<string>; }

export function deviceIdFromSignKey(signPublicKey: string): string {
  return sha256HexOf(`shopping-lab/device-id/v1|${signPublicKey}`, 24);
}
function signDeviceOp(fields: DeviceOpFields, privateKey: Uint8Array): DeviceOp {
  const signature = signText(JSON.stringify({ domain: DEVICE_OP_DOMAIN, ...fields }), privateKey);
  return { ...fields, signature, id: sha256HexOf(signature, 32) };
}
function verifyDeviceOpSignature(op: DeviceOp, actorSignPublicKey: string): boolean {
  const { signature, id: _id, ...fields } = op;
  if (op.id !== sha256HexOf(op.signature, 32)) return false;
  return verifyText(JSON.stringify({ domain: DEVICE_OP_DOMAIN, ...fields }), actorSignPublicKey, signature);
}

export function applyDeviceOps(accountId: string, rootPublicKey: string, ops: DeviceOp[]): RosterState {
  const state: RosterState = { accountId, rootPublicKey, active: new Map(), all: new Map(), revoked: new Set() };
  const unique = new Map<string, DeviceOp>();
  for (const op of ops) if (op.accountId === accountId) unique.set(op.id, op);
  const pending = new Map(unique);
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const op of pending.values()) {
    const deps = (op.basedOn ?? []).filter((id) => pending.has(id));
    indegree.set(op.id, deps.length);
    for (const dep of deps) dependents.set(dep, [...(dependents.get(dep) ?? []), op.id]);
  }
  const actorSignKeyFor = (op: DeviceOp): string | null => {
    if (op.actorType === 'root') return op.actorId === rootPublicKey ? rootPublicKey : null;
    return state.active.get(op.actorId)?.signPublicKey ?? null;
  };

  while (pending.size > 0) {
    const pendingRevokes = [...pending.values()].filter((c) => c.kind === 'revoke');
    let dropped = false;
    for (const op of [...pending.values()]) {
      if (op.kind === 'revoke' || op.actorType !== 'device') continue;
      const concurrent = pendingRevokes.some((r) => r.subjectDeviceId === op.actorId && !r.basedOn.includes(op.id) && !op.basedOn.includes(r.id));
      if (!concurrent) continue;
      pending.delete(op.id);
      for (const dependent of dependents.get(op.id) ?? []) indegree.set(dependent, Math.max(0, (indegree.get(dependent) ?? 1) - 1));
      dropped = true;
    }
    if (dropped) continue;

    const ready = [...pending.values()].filter((op) => (indegree.get(op.id) ?? 0) === 0).sort((a, b) => a.id.localeCompare(b.id));
    if (ready.length === 0) break;
    const op = ready[0];
    pending.delete(op.id);
    for (const dependent of dependents.get(op.id) ?? []) indegree.set(dependent, Math.max(0, (indegree.get(dependent) ?? 1) - 1));

    const actorKey = actorSignKeyFor(op);
    if (!actorKey || !verifyDeviceOpSignature(op, actorKey)) continue;

    if (op.kind === 'add') {
      const cert = op.cert;
      if (!cert || cert.accountId !== accountId) continue;
      if (cert.deviceId !== deviceIdFromSignKey(cert.signPublicKey)) continue;
      if (!cert.name.trim() || cert.name.length > 60) continue;
      if (state.all.has(cert.deviceId)) continue;
      const normalized = { ...cert, name: cert.name.trim() };
      state.active.set(cert.deviceId, normalized); state.all.set(cert.deviceId, normalized);
    } else if (op.kind === 'rename') {
      const target = state.active.get(op.subjectDeviceId); if (!target) continue;
      const name = (op.name ?? '').trim(); if (!name || name.length > 60) continue;
      const renamed = { ...target, name };
      state.active.set(target.deviceId, renamed); state.all.set(target.deviceId, renamed);
    } else if (op.kind === 'revoke') {
      const target = state.active.get(op.subjectDeviceId); if (!target) continue;
      if (op.actorType === 'device' && op.actorId === op.subjectDeviceId) continue;
      if (state.active.size <= 1) continue;
      state.active.delete(target.deviceId); state.all.set(target.deviceId, target); state.revoked.add(target.deviceId);
    }
  }
  return state;
}

export function createAccountRoot(now: number, initialName: string, platform: string): { account: AccountRecord; device: DeviceHandle } {
  const root = generateSigningKeyPair();
  const accountId = sha256HexOf(`shopping-lab/account/v1|${root.publicKey}`, 24);
  const sign = generateSigningKeyPair();
  const wrap = generateEncryptionKeyPair();
  const deviceId = deviceIdFromSignKey(sign.publicKey);
  const cert: DeviceCert = { deviceId, accountId, signPublicKey: sign.publicKey, wrapPublicKey: wrap.publicKey, name: initialName, platform, addedAt: now };
  const op = signDeviceOp({ accountId, kind: 'add', actorType: 'root', actorId: root.publicKey, subjectDeviceId: deviceId, cert, createdAt: now, nonce: randomId(12), basedOn: [] }, root.privateKey);
  return {
    account: { accountId, rootPublicKey: root.publicKey, rootPrivateKey: root.privateKey, ops: [op] },
    device: { accountId, deviceId, cert, signPrivateKey: sign.privateKey, wrapPrivateKey: wrap.privateKey },
  };
}

export function rosterOf(account: AccountRecord): RosterState {
  return applyDeviceOps(account.accountId, account.rootPublicKey, account.ops);
}

export function buildRenameOp(account: AccountRecord, actor: DeviceHandle, targetDeviceId: string, name: string, now: number): DeviceOp {
  const roster = rosterOf(account);
  if (!roster.active.has(actor.deviceId)) throw new Error('Only an active device can rename a device.');
  if (!roster.active.has(targetDeviceId)) throw new Error('Target device is not active.');
  const clean = name.trim(); if (!clean || clean.length > 60) throw new Error('Device name must be 1–60 characters.');
  return signDeviceOp({ accountId: account.accountId, kind: 'rename', actorType: 'device', actorId: actor.deviceId, subjectDeviceId: targetDeviceId, name: clean, createdAt: now, nonce: randomId(12), basedOn: account.ops.map((o) => o.id).sort() }, actor.signPrivateKey);
}

export function buildAddDeviceOp(account: AccountRecord, actor: DeviceHandle, cert: DeviceCert, now: number): DeviceOp {
  const roster = rosterOf(account);
  if (!roster.active.has(actor.deviceId)) throw new Error('Only an active device can add a new device.');
  if (cert.accountId !== account.accountId) throw new Error('Device certificate account mismatch.');
  if (cert.deviceId !== deviceIdFromSignKey(cert.signPublicKey)) throw new Error('Device certificate id mismatch.');
  if (!cert.name.trim() || cert.name.length > 60) throw new Error('Device name must be 1–60 characters.');
  return signDeviceOp({ accountId: account.accountId, kind: 'add', actorType: 'device', actorId: actor.deviceId, subjectDeviceId: cert.deviceId, cert: { ...cert, name: cert.name.trim() }, createdAt: now, nonce: randomId(12), basedOn: account.ops.map((o) => o.id).sort() }, actor.signPrivateKey);
}

export function buildRevokeOp(account: AccountRecord, actor: DeviceHandle, targetDeviceId: string, now: number): DeviceOp {
  const roster = rosterOf(account);
  if (!roster.active.has(actor.deviceId)) throw new Error('Only an active device can revoke another device.');
  if (!roster.active.has(targetDeviceId)) throw new Error('Target device is not active.');
  if (targetDeviceId === actor.deviceId) throw new Error('Use local sign-out instead of revoking your own device.');
  return signDeviceOp({ accountId: account.accountId, kind: 'revoke', actorType: 'device', actorId: actor.deviceId, subjectDeviceId: targetDeviceId, createdAt: now, nonce: randomId(12), basedOn: account.ops.map((o) => o.id).sort() }, actor.signPrivateKey);
}

export function mergeDeviceOps(...sets: DeviceOp[][]): DeviceOp[] {
  const unique = new Map<string, DeviceOp>();
  for (const set of sets) for (const op of set) unique.set(op.id, op);
  return [...unique.values()];
}

export function applyAndStore(account: AccountRecord, ops: DeviceOp[]): RosterState {
  account.ops = mergeDeviceOps(account.ops, ops);
  return rosterOf(account);
}

// Heartbeats
export interface Heartbeat { accountId: string; deviceId: string; lastSyncAt: number; perList: Record<string, number>; signedAt: number; signature: string; }

export function signHeartbeat(device: DeviceHandle, sync: { lastSyncAt: number; perList?: Record<string, number> }, now: number): Heartbeat {
  const fields = { accountId: device.accountId, deviceId: device.deviceId, lastSyncAt: sync.lastSyncAt, perList: sync.perList ?? {}, signedAt: now };
  return { ...fields, signature: signText(JSON.stringify({ domain: HEARTBEAT_DOMAIN, ...fields }), device.signPrivateKey) };
}
export function verifyHeartbeat(roster: RosterState, heartbeat: Heartbeat, now: number): boolean {
  const cert = roster.active.get(heartbeat.deviceId);
  if (!cert || heartbeat.accountId !== roster.accountId) return false;
  const { signature, ...fields } = heartbeat;
  if (!verifyText(JSON.stringify({ domain: HEARTBEAT_DOMAIN, ...fields }), cert.signPublicKey, signature)) return false;
  const times = [heartbeat.lastSyncAt, heartbeat.signedAt, ...Object.values(heartbeat.perList)];
  if (times.some((t) => !Number.isFinite(t) || t < 0 || t > now + MAX_FUTURE_SKEW_MS)) return false;
  if (heartbeat.lastSyncAt > heartbeat.signedAt + 1000) return false;
  return true;
}
export interface DeviceSummary { deviceId: string; name: string; platform: string; fingerprint: string; status: 'active' | 'removed'; lastSyncAt: number | null; perList: Record<string, number>; lastSyncSource: 'self-reported' | 'none'; addedAt: number; }
export function summarizeDevices(roster: RosterState, heartbeats: Heartbeat[], now: number): DeviceSummary[] {
  const best = new Map<string, Heartbeat>();
  for (const hb of heartbeats) {
    if (!verifyHeartbeat(roster, hb, now)) continue;
    const prev = best.get(hb.deviceId);
    if (!prev || hb.signedAt > prev.signedAt) best.set(hb.deviceId, hb);
  }
  const rows: DeviceSummary[] = [];
  for (const cert of roster.all.values()) {
    const active = roster.active.has(cert.deviceId);
    const hb = active ? best.get(cert.deviceId) : undefined;
    rows.push({ deviceId: cert.deviceId, name: cert.name, platform: cert.platform, fingerprint: cert.deviceId.slice(0, 12), status: active ? 'active' : 'removed', lastSyncAt: hb?.lastSyncAt ?? null, perList: hb?.perList ?? {}, lastSyncSource: hb ? 'self-reported' : 'none', addedAt: cert.addedAt });
  }
  return rows.sort((a, b) => (a.status !== b.status ? (a.status === 'active' ? -1 : 1) : a.name.localeCompare(b.name)));
}
