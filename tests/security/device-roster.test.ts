import { describe, expect, it } from 'vitest';
import {
  applyAndStore,
  applyDeviceOps,
  buildAddDeviceOp,
  buildRenameDeviceOp,
  buildRevokeDeviceOp,
  createAccount,
  mergeDeviceOps,
  pairDevice,
  reconcileDeviceVault,
  renameDevice,
  revokeDevice,
  rosterOf,
  signHeartbeat,
  summarizeDevices,
  verifyHeartbeat,
  type Account,
  type DeviceHandle,
  type Heartbeat,
} from '../../scripts/security/deviceRoster';

const T0 = 1_800_000_000_000;

function setupOwner(): { account: Account; laptop: DeviceHandle; phone: DeviceHandle } {
  const { account, device: laptop } = createAccount(T0, 'Owner laptop', 'Desktop');
  const phone = pairDevice(account, laptop, 'Owner phone', 'Android', T0 + 100);
  return { account, laptop, phone };
}

function replica(account: Account, ops = account.ops): Account {
  return { ...account, ops: [...ops] };
}

describe('device roster security', () => {
  it('bootstraps from the account root and pairs devices without copying the root key', () => {
    const { account, laptop, phone } = setupOwner();
    const roster = rosterOf(account);
    expect(roster.active.size).toBe(2);
    expect(roster.active.get(laptop.deviceId)?.name).toBe('Owner laptop');
    expect(roster.active.get(phone.deviceId)?.name).toBe('Owner phone');
    expect(phone.deviceId).not.toBe(laptop.deviceId);
    // The handle has device keys only; it is not the root private key object.
    expect(phone.signPrivateKey).not.toBe(account.rootPrivateKey);
    expect(phone.wrapPrivateKey).not.toBe(account.rootPrivateKey);
  });

  it('lets any active device rename another device without changing its fingerprint', () => {
    const { account, laptop, phone } = setupOwner();
    const before = rosterOf(account).active.get(phone.deviceId)!;
    renameDevice(account, laptop, phone.deviceId, '  Lost phone  ', T0 + 200);
    const after = rosterOf(account).active.get(phone.deviceId)!;
    expect(after.name).toBe('Lost phone');
    expect(after.deviceId).toBe(before.deviceId);
    expect(after.signPublicKey).toBe(before.signPublicKey);
    // The other device can also rename (e.g. label its own entry).
    renameDevice(account, phone, laptop.deviceId, 'Work laptop', T0 + 300);
    expect(rosterOf(account).active.get(laptop.deviceId)?.name).toBe('Work laptop');
    expect(() => renameDevice(account, laptop, phone.deviceId, '   ', T0 + 400)).toThrow(/1–60/);
  });

  it('allows any active device to revoke any other active device, but not the last one', () => {
    const { account, laptop, phone } = setupOwner();
    const tablet = pairDevice(account, phone, 'Owner tablet', 'Android', T0 + 200);
    expect(rosterOf(account).active.size).toBe(3);

    revokeDevice(account, phone, tablet.deviceId, T0 + 300);
    let roster = rosterOf(account);
    expect(roster.active.has(tablet.deviceId)).toBe(false);
    expect(roster.revoked.has(tablet.deviceId)).toBe(true);

    // The revoked tablet cannot rename or revoke anyone.
    expect(() => buildRenameDeviceOp(account, tablet, laptop.deviceId, 'Hijacked', T0 + 400)).toThrow(
      /active device/i,
    );
    expect(() => buildRevokeDeviceOp(account, tablet, laptop.deviceId, T0 + 400)).toThrow(/active device/i);

    // Any remaining active device can remove the other; the last device cannot remove itself.
    revokeDevice(account, laptop, phone.deviceId, T0 + 500);
    roster = rosterOf(account);
    expect([...roster.active.keys()]).toEqual([laptop.deviceId]);
    expect(() => revokeDevice(account, laptop, laptop.deviceId, T0 + 600)).toThrow(/own device/i);

    // Even a stale/injected operation from a revoked device is ignored on recomputation.
    const staleOp = buildRenameDeviceOp(replica(account, account.ops.slice(0, 2)), phone, laptop.deviceId, 'Nope', T0 + 700);
    const injected = applyDeviceOps(account.accountId, account.rootPublicKey, [...account.ops, staleOp]);
    expect([...injected.active.keys()]).toEqual([laptop.deviceId]);
    expect(injected.active.get(laptop.deviceId)?.name).toBe('Owner laptop');
  });

  it('refuses to re-add a revoked device id and requires fresh keys', () => {
    const { account, laptop, phone } = setupOwner();
    const oldCert = phone.cert;
    revokeDevice(account, laptop, phone.deviceId, T0 + 300);

    // An active device may sign an add operation containing the old certificate,
    // but applying the log must not resurrect the revoked device id.
    const op = buildAddDeviceOp(account, laptop, oldCert, T0 + 400);
    const roster = applyDeviceOps(account.accountId, account.rootPublicKey, [...account.ops, op]);
    expect(roster.active.has(phone.deviceId)).toBe(false);
    expect(roster.revoked.has(phone.deviceId)).toBe(true);

    const fresh = pairDevice(account, laptop, 'Replacement phone', 'Android', T0 + 500);
    expect(fresh.deviceId).not.toBe(phone.deviceId);
    expect(rosterOf(account).active.has(fresh.deviceId)).toBe(true);
  });

  it('resolves concurrent mutual revocations deterministically with one active device left', () => {
    const { account, laptop, phone } = setupOwner();
    const opsA = buildRevokeDeviceOp(replica(account), laptop, phone.deviceId, T0 + 500); // laptop revokes phone
    const opsB = buildRevokeDeviceOp(replica(account), phone, laptop.deviceId, T0 + 500); // phone revokes laptop
    const mergedOps = mergeDeviceOps(account.ops, [opsA], [opsB]);

    const state1 = applyDeviceOps(account.accountId, account.rootPublicKey, mergedOps);
    const state2 = applyDeviceOps(account.accountId, account.rootPublicKey, [...mergedOps].reverse());
    const active1 = [...state1.active.keys()].sort();
    const active2 = [...state2.active.keys()].sort();
    expect(active1).toHaveLength(1);
    expect(active1).toEqual(active2);
    expect(state1.revoked.size).toBe(1);
    expect(state1.revoked.has(active1[0])).toBe(false);

    // Both replicas converge to identical rosters and state logs.
    const mergedAccount = replica(account, mergedOps);
    applyAndStore(mergedAccount, mergedOps);
    const winner = state1.active.has(laptop.deviceId) ? laptop : phone;
    const loser = winner === laptop ? phone : laptop;
    expect(rosterOf(mergedAccount).active.has(winner.deviceId)).toBe(true);
    expect(rosterOf(mergedAccount).active.has(loser.deviceId)).toBe(false);
    // The loser cannot act even if it keeps trying.
    expect(() => buildRevokeDeviceOp(mergedAccount, loser, winner.deviceId, T0 + 600)).toThrow(/active device/i);
    // The survivor can still manage the roster, e.g. rename itself/the removed entry.
    renameDevice(mergedAccount, winner, winner.deviceId, 'Survivor', T0 + 700);
    expect(rosterOf(mergedAccount).active.get(winner.deviceId)?.name).toBe('Survivor');
  });

  it('wipes local keys and data when a revoked device reconciles the roster', () => {
    const { account, laptop, phone } = setupOwner();
    const vault = {
      deviceId: phone.deviceId,
      signPrivateKey: phone.signPrivateKey,
      wrapPrivateKey: phone.wrapPrivateKey,
      listKeys: new Map([['list-1', Buffer.from('old key material')]]),
      notes: ['Milk', 'Bread'],
    };
    const cleanVault = {
      deviceId: laptop.deviceId,
      signPrivateKey: laptop.signPrivateKey,
      wrapPrivateKey: laptop.wrapPrivateKey,
      listKeys: new Map([['list-1', Buffer.from('old key material')]]),
      notes: ['Milk'],
    };

    revokeDevice(account, laptop, phone.deviceId, T0 + 500);
    const roster = rosterOf(account);
    expect(reconcileDeviceVault(cleanVault, roster)).toEqual({ wiped: false, reason: 'device is still active' });
    expect(reconcileDeviceVault(vault, roster).wiped).toBe(true);
    expect(vault.signPrivateKey).toBeNull();
    expect(vault.wrapPrivateKey).toBeNull();
    expect(vault.listKeys.size).toBe(0);
    expect(vault.notes).toEqual([]);
    // The still-active device keeps its data.
    expect(cleanVault.signPrivateKey).not.toBeNull();
    expect(cleanVault.listKeys.size).toBe(1);
  });

  it('shows last sync from signed self-reported heartbeats and rejects forged ones', () => {
    const { account, laptop, phone } = setupOwner();
    const tablet = pairDevice(account, laptop, 'Owner tablet', 'Android', T0 + 200);
    const roster = rosterOf(account);
    const now = T0 + 10_000;

    const laptopHb = signHeartbeat(laptop, { lastSyncAt: now - 1_000, perList: { 'list-1': now - 1_500 } }, now - 500);
    const phoneHb = signHeartbeat(phone, { lastSyncAt: now - 5_000, perList: { 'list-1': now - 6_000 } }, now - 4_500);
    const olderLaptopHb = signHeartbeat(laptop, { lastSyncAt: now - 9_000 }, now - 9_000);

    expect(verifyHeartbeat(roster, laptopHb, now)).toBe(true);
    expect(verifyHeartbeat(roster, olderLaptopHb, now)).toBe(true);

    // A heartbeat claiming to be from the laptop but signed by the phone is rejected.
    const forged: Heartbeat = { ...laptopHb, deviceId: laptop.deviceId, signature: phoneHb.signature };
    expect(verifyHeartbeat(roster, forged, now)).toBe(false);
    // Future-dated timestamps beyond the allowed skew are rejected.
    const futureHb = signHeartbeat(laptop, { lastSyncAt: now + 6 * 60 * 1000 }, now);
    expect(verifyHeartbeat(roster, futureHb, now)).toBe(false);
    // Tampered payload is rejected.
    const tampered = { ...phoneHb, lastSyncAt: now };
    expect(verifyHeartbeat(roster, tampered, now)).toBe(false);

    const summary = summarizeDevices(roster, [laptopHb, phoneHb, olderLaptopHb, forged, tampered], now);
    const byId = new Map(summary.map((row) => [row.deviceId, row]));
    expect(byId.get(tablet.deviceId)).toMatchObject({ status: 'active', lastSyncAt: null, lastSyncSource: 'none' });
    expect(byId.get(laptop.deviceId)).toMatchObject({
      status: 'active',
      lastSyncAt: now - 1_000,
      perList: { 'list-1': now - 1_500 },
      lastSyncSource: 'self-reported',
    });
    expect(byId.get(phone.deviceId)).toMatchObject({ status: 'active', lastSyncAt: now - 5_000 });
    expect(byId.get(laptop.deviceId)?.fingerprint).toBe(laptop.deviceId.slice(0, 12));

    // Once revoked, a device moves to removed and no longer contributes heartbeats.
    revokeDevice(account, laptop, phone.deviceId, now + 1_000);
    const after = summarizeDevices(rosterOf(account), [laptopHb, phoneHb], now + 1_000);
    expect(after.find((row) => row.deviceId === phone.deviceId)).toMatchObject({
      status: 'removed',
      lastSyncAt: null,
      lastSyncSource: 'none',
    });
  });
});
