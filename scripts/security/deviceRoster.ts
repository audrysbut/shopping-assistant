/**
 * Executable account/device roster protocol.
 *
 * Rules verified here:
 *  - The account recovery root bootstraps the first device; devices otherwise
 *    pair new devices and manage the roster.
 *  - Every operation is signed. Replicas apply the same operation set in a
 *    canonical (id-sorted) order, so they converge.
 *  - A device operation is valid only if its signer is active when the
 *    operation is applied. Concurrent mutual revocations therefore cannot
 *    remove every device: the first valid revocation disables the second
 *    signer. The last active device can never be revoked.
 *  - Revoked device keys cannot be re-added. A revoked device wipes its local
 *    vault when it reconciles the roster.
 *  - Friendly names are cosmetic signed data; device IDs are key fingerprints.
 *  - Sync heartbeats are signed by their device and carry self-reported times.
 */
import type { KeyObject } from 'node:crypto';
import {
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  newNonce,
  sha256Hex,
  signText,
  verifyText,
} from './crypto';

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
  /** Ids of every account operation the signer had seen; establishes causal order. */
  basedOn: string[];
}

export interface DeviceOp extends DeviceOpFields {
  signature: string;
  id: string;
}

export interface DeviceHandle {
  accountId: string;
  deviceId: string;
  cert: DeviceCert;
  signPrivateKey: KeyObject;
  wrapPrivateKey: KeyObject;
}

export interface Account {
  accountId: string;
  rootPublicKey: string;
  /** Recovery root: kept outside normal device handles. */
  rootPrivateKey: KeyObject;
  ops: DeviceOp[];
}

export interface RosterState {
  accountId: string;
  rootPublicKey: string;
  /** Devices currently authorized to act for the account. */
  active: Map<string, DeviceCert>;
  /** Every certificate ever accepted, including revoked devices. */
  all: Map<string, DeviceCert>;
  revoked: Set<string>;
}

export function deviceIdFromSignKey(signPublicKey: string): string {
  return sha256Hex(`shopping-lab/device-id/v1|${signPublicKey}`, 24);
}

function signDeviceOp(fields: DeviceOpFields, privateKey: KeyObject): DeviceOp {
  const signature = signText(JSON.stringify({ domain: DEVICE_OP_DOMAIN, ...fields }), privateKey);
  return { ...fields, signature, id: sha256Hex(signature, 32) };
}

function verifyDeviceOpSignature(op: DeviceOp, actorSignPublicKey: string): boolean {
  const { signature, id: _id, ...fields } = op;
  if (op.id !== sha256Hex(op.signature, 32)) return false;
  return verifyText(JSON.stringify({ domain: DEVICE_OP_DOMAIN, ...fields }), actorSignPublicKey, signature);
}

/**
 * Applies a union of device operations in a deterministic order. Invalid
 * operations (bad signature, inactive signer, self-revoke, removing the last
 * active device, re-adding a revoked id) are ignored.
 */
export function applyDeviceOps(accountId: string, rootPublicKey: string, ops: DeviceOp[]): RosterState {
  const state: RosterState = {
    accountId,
    rootPublicKey,
    active: new Map(),
    all: new Map(),
    revoked: new Set(),
  };
  const unique = new Map<string, DeviceOp>();
  for (const op of ops) {
    if (op.accountId === accountId) unique.set(op.id, op);
  }
  const pending = new Map(unique);
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const op of pending.values()) {
    const deps = op.basedOn.filter((id) => pending.has(id));
    indegree.set(op.id, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(op.id);
      dependents.set(dep, list);
    }
  }

  const actorSignKeyFor = (op: DeviceOp): string | null => {
    if (op.actorType === 'root') return op.actorId === rootPublicKey ? rootPublicKey : null;
    return state.active.get(op.actorId)?.signPublicKey ?? null;
  };

  // Apply in causal topological order. Concurrent operations (same causal
  // past) are ordered by operation id. An operation whose dependencies have
  // not arrived yet simply stays pending until the sync layer delivers them.
  while (pending.size > 0) {
    const pendingRevokes = [...pending.values()].filter((candidate) => candidate.kind === 'revoke');

    // Revocation dominates: drop non-revoke ops authored by a device that are
    // concurrent with a pending revoke of that same device (neither saw the other).
    let dropped = false;
    for (const op of [...pending.values()]) {
      if (op.kind === 'revoke' || op.actorType !== 'device') continue;
      const concurrentWithRevoke = pendingRevokes.some(
        (revoke) =>
          revoke.subjectDeviceId === op.actorId &&
          !revoke.basedOn.includes(op.id) &&
          !op.basedOn.includes(revoke.id),
      );
      if (!concurrentWithRevoke) continue;
      pending.delete(op.id);
      for (const dependent of dependents.get(op.id) ?? []) {
        indegree.set(dependent, Math.max(0, (indegree.get(dependent) ?? 1) - 1));
      }
      dropped = true;
    }
    if (dropped) continue;

    const ready = [...pending.values()]
      .filter((op) => (indegree.get(op.id) ?? 0) === 0)
      .sort((a, b) => a.id.localeCompare(b.id));
    if (ready.length === 0) break;
    const op = ready[0];
    pending.delete(op.id);
    for (const dependent of dependents.get(op.id) ?? []) {
      indegree.set(dependent, Math.max(0, (indegree.get(dependent) ?? 1) - 1));
    }

    const actorKey = actorSignKeyFor(op);
    if (!actorKey || !verifyDeviceOpSignature(op, actorKey)) continue;

    if (op.kind === 'add') {
      const cert = op.cert;
      if (!cert || cert.accountId !== accountId) continue;
      if (cert.deviceId !== deviceIdFromSignKey(cert.signPublicKey)) continue;
      if (!cert.name.trim() || cert.name.length > 60) continue;
      // A revoked device id stays revoked forever; a returning device must pair fresh keys.
      if (state.all.has(cert.deviceId)) continue;
      const normalized = { ...cert, name: cert.name.trim() };
      state.active.set(cert.deviceId, normalized);
      state.all.set(cert.deviceId, normalized);
    } else if (op.kind === 'rename') {
      const target = state.active.get(op.subjectDeviceId);
      if (!target) continue;
      const name = (op.name ?? '').trim();
      if (!name || name.length > 60) continue;
      const renamed = { ...target, name };
      state.active.set(target.deviceId, renamed);
      state.all.set(target.deviceId, renamed);
    } else if (op.kind === 'revoke') {
      const target = state.active.get(op.subjectDeviceId);
      if (!target) continue;
      if (op.actorType === 'device' && op.actorId === op.subjectDeviceId) continue;
      if (state.active.size <= 1) continue;
      state.active.delete(target.deviceId);
      state.all.set(target.deviceId, target);
      state.revoked.add(target.deviceId);
    }
  }
  return state;
}

export function rosterOf(account: Account): RosterState {
  return applyDeviceOps(account.accountId, account.rootPublicKey, account.ops);
}

export function buildAddDeviceOp(
  account: Account,
  actor: DeviceHandle,
  newCert: DeviceCert,
  now: number,
): DeviceOp {
  const roster = rosterOf(account);
  const actorCert = roster.active.get(actor.deviceId);
  if (!actorCert || actorCert.accountId !== account.accountId) {
    throw new Error('Only an active device can add a new device.');
  }
  return signDeviceOp(
    {
      accountId: account.accountId,
      kind: 'add',
      actorType: 'device',
      actorId: actor.deviceId,
      subjectDeviceId: newCert.deviceId,
      cert: newCert,
      createdAt: now,
      nonce: newNonce(),
      basedOn: account.ops.map((op) => op.id).sort(),
    },
    actor.signPrivateKey,
  );
}

export function buildRevokeDeviceOp(
  account: Account,
  actor: DeviceHandle,
  targetDeviceId: string,
  now: number,
): DeviceOp {
  const roster = rosterOf(account);
  if (!roster.active.has(actor.deviceId)) throw new Error('Only an active device can revoke another device.');
  if (!roster.active.has(targetDeviceId)) throw new Error('Target device is not active.');
  if (targetDeviceId === actor.deviceId) throw new Error('Use local sign-out instead of revoking your own device.');
  return signDeviceOp(
    {
      accountId: account.accountId,
      kind: 'revoke',
      actorType: 'device',
      actorId: actor.deviceId,
      subjectDeviceId: targetDeviceId,
      createdAt: now,
      nonce: newNonce(),
      basedOn: account.ops.map((op) => op.id).sort(),
    },
    actor.signPrivateKey,
  );
}

export function buildRenameDeviceOp(
  account: Account,
  actor: DeviceHandle,
  targetDeviceId: string,
  name: string,
  now: number,
): DeviceOp {
  const roster = rosterOf(account);
  if (!roster.active.has(actor.deviceId)) throw new Error('Only an active device can rename a device.');
  const target = roster.active.get(targetDeviceId);
  if (!target) throw new Error('Target device is not active.');
  const clean = name.trim();
  if (!clean || clean.length > 60) throw new Error('Device name must be 1–60 characters.');
  return signDeviceOp(
    {
      accountId: account.accountId,
      kind: 'rename',
      actorType: 'device',
      actorId: actor.deviceId,
      subjectDeviceId: targetDeviceId,
      name: clean,
      createdAt: now,
      nonce: newNonce(),
      basedOn: account.ops.map((op) => op.id).sort(),
    },
    actor.signPrivateKey,
  );
}

export function mergeDeviceOps(...opSets: DeviceOp[][]): DeviceOp[] {
  const unique = new Map<string, DeviceOp>();
  for (const ops of opSets) for (const op of ops) unique.set(op.id, op);
  return [...unique.values()];
}

export function applyAndStore(account: Account, newOps: DeviceOp[]): RosterState {
  account.ops = mergeDeviceOps(account.ops, newOps);
  return rosterOf(account);
}

export function createAccount(now: number, initialName = 'Primary device', platform = 'Desktop'): {
  account: Account;
  device: DeviceHandle;
} {
  const root = generateSigningKeyPair();
  const accountId = sha256Hex(`shopping-lab/account/v1|${root.publicKey}`, 24);
  const sign = generateSigningKeyPair();
  const wrap = generateEncryptionKeyPair();
  const deviceId = deviceIdFromSignKey(sign.publicKey);
  const cert: DeviceCert = {
    deviceId,
    accountId,
    signPublicKey: sign.publicKey,
    wrapPublicKey: wrap.publicKey,
    name: initialName,
    platform,
    addedAt: now,
  };
  const fields: DeviceOpFields = {
    accountId,
    kind: 'add',
    actorType: 'root',
    actorId: root.publicKey,
    subjectDeviceId: deviceId,
    cert,
    createdAt: now,
    nonce: newNonce(),
    basedOn: [],
  };
  const op = signDeviceOp(fields, root.privateKey);
  const account: Account = {
    accountId,
    rootPublicKey: root.publicKey,
    rootPrivateKey: root.privateKey,
    ops: [op],
  };
  const device: DeviceHandle = {
    accountId,
    deviceId,
    cert,
    signPrivateKey: sign.privateKey,
    wrapPrivateKey: wrap.privateKey,
  };
  return { account, device };
}

/**
 * Pairs a new device using the existing active device (the QR pairing flow in
 * the architecture). The new device gets fresh keys; the account root is not copied.
 */
export function pairDevice(
  account: Account,
  inviter: DeviceHandle,
  name: string,
  platform: string,
  now: number,
): DeviceHandle {
  const clean = name.trim();
  if (!clean || clean.length > 60) throw new Error('Device name must be 1–60 characters.');
  const sign = generateSigningKeyPair();
  const wrap = generateEncryptionKeyPair();
  const deviceId = deviceIdFromSignKey(sign.publicKey);
  const cert: DeviceCert = {
    deviceId,
    accountId: account.accountId,
    signPublicKey: sign.publicKey,
    wrapPublicKey: wrap.publicKey,
    name: clean,
    platform,
    addedAt: now,
  };
  const op = buildAddDeviceOp(account, inviter, cert, now);
  const next = applyDeviceOps(account.accountId, account.rootPublicKey, [...account.ops, op]);
  if (!next.active.has(deviceId)) throw new Error('The pairing operation was not accepted.');
  account.ops.push(op);
  return {
    accountId: account.accountId,
    deviceId,
    cert,
    signPrivateKey: sign.privateKey,
    wrapPrivateKey: wrap.privateKey,
  };
}

export function revokeDevice(
  account: Account,
  actor: DeviceHandle,
  targetDeviceId: string,
  now: number,
): DeviceOp {
  const op = buildRevokeDeviceOp(account, actor, targetDeviceId, now);
  const next = applyDeviceOps(account.accountId, account.rootPublicKey, [...account.ops, op]);
  if (next.active.has(targetDeviceId) || next.active.size === 0) {
    throw new Error('The revocation was not accepted (self-revoke or last active device).');
  }
  account.ops.push(op);
  return op;
}

export function renameDevice(
  account: Account,
  actor: DeviceHandle,
  targetDeviceId: string,
  name: string,
  now: number,
): DeviceOp {
  const op = buildRenameDeviceOp(account, actor, targetDeviceId, name, now);
  const next = applyDeviceOps(account.accountId, account.rootPublicKey, [...account.ops, op]);
  if (next.active.get(targetDeviceId)?.name !== name.trim()) throw new Error('Rename was not accepted.');
  account.ops.push(op);
  return op;
}

// ---------------------------------------------------------------------------
// Last-sync heartbeats and device monitoring
// ---------------------------------------------------------------------------

export interface HeartbeatFields {
  accountId: string;
  deviceId: string;
  lastSyncAt: number;
  perList: Record<string, number>;
  signedAt: number;
}

export interface Heartbeat extends HeartbeatFields {
  signature: string;
}

export interface DeviceSummary {
  deviceId: string;
  name: string;
  platform: string;
  /** Stable key fingerprint shown next to the editable name. */
  fingerprint: string;
  status: 'active' | 'removed';
  lastSyncAt: number | null;
  perList: Record<string, number>;
  lastSyncSource: 'self-reported' | 'none';
}

export function signHeartbeat(
  device: DeviceHandle,
  sync: { lastSyncAt: number; perList?: Record<string, number> },
  now: number,
): Heartbeat {
  const fields: HeartbeatFields = {
    accountId: device.accountId,
    deviceId: device.deviceId,
    lastSyncAt: sync.lastSyncAt,
    perList: sync.perList ?? {},
    signedAt: now,
  };
  return {
    ...fields,
    signature: signText(JSON.stringify({ domain: HEARTBEAT_DOMAIN, ...fields }), device.signPrivateKey),
  };
}

function heartbeatSignatureValid(heartbeat: Heartbeat, signPublicKey: string): boolean {
  const { signature, ...fields } = heartbeat;
  return verifyText(JSON.stringify({ domain: HEARTBEAT_DOMAIN, ...fields }), signPublicKey, signature);
}

export function verifyHeartbeat(roster: RosterState, heartbeat: Heartbeat, now: number): boolean {
  const cert = roster.active.get(heartbeat.deviceId);
  if (!cert || heartbeat.accountId !== roster.accountId) return false;
  if (!heartbeatSignatureValid(heartbeat, cert.signPublicKey)) return false;
  const times = [heartbeat.lastSyncAt, heartbeat.signedAt, ...Object.values(heartbeat.perList)];
  if (times.some((time) => !Number.isFinite(time) || time < 0 || time > now + MAX_FUTURE_SKEW_MS)) return false;
  if (heartbeat.lastSyncAt > heartbeat.signedAt + 1000) return false;
  return true;
}

/**
 * Builds the Devices screen view. Heartbeats are self-reported by each active
 * device; a heartbeat signed by a different device, or one that is unverifiable,
 * is ignored. A newly paired device with no heartbeat shows "Never synced".
 */
export function summarizeDevices(roster: RosterState, heartbeats: Heartbeat[], now: number): DeviceSummary[] {
  const best = new Map<string, Heartbeat>();
  for (const heartbeat of heartbeats) {
    if (!verifyHeartbeat(roster, heartbeat, now)) continue;
    const previous = best.get(heartbeat.deviceId);
    if (!previous || heartbeat.signedAt > previous.signedAt) best.set(heartbeat.deviceId, heartbeat);
  }
  const rows: DeviceSummary[] = [];
  for (const cert of roster.all.values()) {
    const active = roster.active.has(cert.deviceId);
    const heartbeat = active ? best.get(cert.deviceId) : undefined;
    rows.push({
      deviceId: cert.deviceId,
      name: cert.name,
      platform: cert.platform,
      fingerprint: cert.deviceId.slice(0, 12),
      status: active ? 'active' : 'removed',
      lastSyncAt: heartbeat?.lastSyncAt ?? null,
      perList: heartbeat?.perList ?? {},
      lastSyncSource: heartbeat ? 'self-reported' : 'none',
    });
  }
  return rows.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

// ---------------------------------------------------------------------------
// Revoked-device local wipe
// ---------------------------------------------------------------------------

export interface LocalDeviceVault {
  deviceId: string;
  signPrivateKey: KeyObject | null;
  wrapPrivateKey: KeyObject | null;
  listKeys: Map<string, Buffer>;
  notes: string[];
}

export function reconcileDeviceVault(
  vault: LocalDeviceVault,
  roster: RosterState,
): { wiped: boolean; reason: string } {
  if (roster.active.has(vault.deviceId)) return { wiped: false, reason: 'device is still active' };
  vault.signPrivateKey = null;
  vault.wrapPrivateKey = null;
  vault.listKeys.clear();
  vault.notes.length = 0;
  return { wiped: true, reason: 'device id is revoked in the signed roster' };
}
