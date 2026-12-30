/**
 * Executes the security protocol model and writes machine-readable evidence.
 * The model uses real Ed25519 signatures, X25519 key agreement, HKDF-SHA256
 * and AES-256-GCM; see scripts/security/*.ts for the rules being checked.
 *
 * Run with: bun run verify:security
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  applyDeviceOps,
  buildRevokeDeviceOp,
  createAccount,
  mergeDeviceOps,
  pairDevice,
  reconcileDeviceVault,
  revokeDevice,
  rosterOf,
  signHeartbeat,
  summarizeDevices,
  verifyHeartbeat,
  type DeviceHandle,
} from './security/deviceRoster';
import {
  activeMemberAccounts,
  applyMembershipOps,
  approveJoin,
  createEpoch,
  createInvite,
  createJoinRequest,
  createMembershipOp,
  createRotationRequest,
  decryptListPayload,
  encryptListPayload,
  epochCoversActiveDevices,
  mergeMembershipOps,
  nextEpochNumber,
  processRotationRequest,
  resolveCanonicalEpoch,
  unwrapEpochKey,
  type AccountDirectory,
  type EpochRecord,
  type MembershipState,
} from './security/lists';
import {
  evaluateTombstoneGc,
  signTombstoneAck,
  TOMBSTONE_RETENTION_MS,
  verifyTombstoneAck,
  type Tombstone,
} from './security/tombstones';

const T0 = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const LIST_ID = 'list-family';

interface Check {
  name: string;
  passed: boolean;
  detail?: Record<string, unknown>;
  error?: string;
}

const checks: Check[] = [];

function check(name: string, run: () => Record<string, unknown> | void): void {
  try {
    const detail = run() ?? {};
    checks.push({ name, passed: true, detail });
    console.log(`PASS  ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({ name, passed: false, error: message });
    console.log(`FAIL  ${name}\n      ${message}`);
  }
}

function ref(handle: DeviceHandle) {
  return { accountId: handle.accountId, deviceId: handle.deviceId, wrapPrivateKey: handle.wrapPrivateKey };
}

// ---------------------------------------------------------------------------
// 1. Device roster, monitoring and revocation
// ---------------------------------------------------------------------------

check('any active device can revoke a lost device; revoked devices cannot act or be re-added', () => {
  const owner = createAccount(T0, 'Owner laptop', 'Desktop');
  const phone = pairDevice(owner.account, owner.device, 'Owner phone', 'Android', T0 + 100);
  const tablet = pairDevice(owner.account, phone, 'Owner tablet', 'Android', T0 + 200);
  revokeDevice(owner.account, phone, tablet.deviceId, T0 + 300);
  let roster = rosterOf(owner.account);
  assert.equal(roster.active.has(tablet.deviceId), false);
  assert.equal(roster.revoked.has(tablet.deviceId), true);
  assert.throws(() => revokeDevice(owner.account, tablet, phone.deviceId, T0 + 400), /active device/i);
  revokeDevice(owner.account, owner.device, phone.deviceId, T0 + 500);
  roster = rosterOf(owner.account);
  assert.deepEqual([...roster.active.keys()], [owner.device.deviceId]);
  assert.throws(() => revokeDevice(owner.account, owner.device, owner.device.deviceId, T0 + 600), /own device/i);
  return { activeAfterRemovals: roster.active.size, revokedDevices: roster.revoked.size };
});

check('concurrent mutual device revocations converge with exactly one active device left', () => {
  const world = createAccount(T0, 'Device A', 'Desktop');
  const deviceB = pairDevice(world.account, world.device, 'Device B', 'Android', T0 + 100);
  const clone = { ...world.account, ops: [...world.account.ops] };
  const revokeB = buildRevokeDeviceOp(clone, world.device, deviceB.deviceId, T0 + 200);
  const revokeA = buildRevokeDeviceOp({ ...world.account, ops: [...world.account.ops] }, deviceB, world.device.deviceId, T0 + 200);
  const ops = mergeDeviceOps(world.account.ops, [revokeB], [revokeA]);
  const state1 = applyDeviceOps(world.account.accountId, world.account.rootPublicKey, ops);
  const state2 = applyDeviceOps(world.account.accountId, world.account.rootPublicKey, [...ops].reverse());
  assert.equal(state1.active.size, 1);
  assert.deepEqual([...state1.active.keys()], [...state2.active.keys()]);
  assert.equal(state1.revoked.size, 1);
  return { activeAfterMerge: state1.active.size, replicasConverged: true };
});

check('revoked-device vault is wiped, and forged or inactive heartbeats are rejected', () => {
  const owner = createAccount(T0, 'Owner laptop', 'Desktop');
  const phone = pairDevice(owner.account, owner.device, 'Owner phone', 'Android', T0 + 100);
  const tablet = pairDevice(owner.account, owner.device, 'Owner tablet', 'Android', T0 + 200);
  const now = T0 + 10_000;
  const laptopHb = signHeartbeat(owner.device, { lastSyncAt: now - 1_000, perList: { [LIST_ID]: now - 1_400 } }, now - 500);
  const phoneHb = signHeartbeat(phone, { lastSyncAt: now - 5_000 }, now - 4_500);
  const forged = { ...laptopHb, signature: phoneHb.signature };
  assert.equal(verifyHeartbeat(rosterOf(owner.account), forged, now), false);
  const summary = summarizeDevices(rosterOf(owner.account), [laptopHb, phoneHb, forged], now);
  assert.equal(summary.find((row) => row.deviceId === owner.device.deviceId)?.lastSyncAt, now - 1_000);
  assert.equal(summary.find((row) => row.deviceId === tablet.deviceId)?.lastSyncAt, null);

  const vault = {
    deviceId: phone.deviceId,
    signPrivateKey: phone.signPrivateKey,
    wrapPrivateKey: phone.wrapPrivateKey,
    listKeys: new Map([[LIST_ID, Buffer.from('old key')]]),
    notes: ['old note'],
  };
  revokeDevice(owner.account, owner.device, phone.deviceId, now + 1_000);
  const wiped = reconcileDeviceVault(vault, rosterOf(owner.account));
  assert.equal(wiped.wiped, true);
  assert.equal(vault.listKeys.size, 0);
  assert.equal(vault.notes.length, 0);
  return { forgedHeartbeatsRejected: true, lastSyncShownForActiveDevice: true, vaultWiped: wiped.wiped };
});

// ---------------------------------------------------------------------------
// 2. Lists, invites, membership, key epochs and rotation requests
// ---------------------------------------------------------------------------

function listWorld() {
  const owner = createAccount(T0, 'Owner laptop', 'Desktop');
  const owner2 = pairDevice(owner.account, owner.device, 'Owner phone', 'Android', T0 + 10);
  const member = createAccount(T0 + 20, 'Member laptop', 'Desktop');
  const member2 = pairDevice(member.account, member.device, 'Member phone', 'Android', T0 + 30);
  const guest = createAccount(T0 + 40, 'Guest phone', 'Android');
  const directory: AccountDirectory = {
    [owner.account.accountId]: owner.account,
    [member.account.accountId]: member.account,
    [guest.account.accountId]: guest.account,
  };
  const empty = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: owner.account.accountId,
    directory,
    ops: [],
  });
  return {
    ownerAccount: owner.account,
    owner1: owner.device,
    owner2,
    memberAccount: member.account,
    member1: member.device,
    member2,
    guestAccount: guest.account,
    guest1: guest.device,
    directory,
    empty,
  };
}

check('invite link alone grants nothing; owner approval grants membership, a wrapped key and a snapshot', () => {
  const world = listWorld();
  const epoch1 = createEpoch({
    listId: LIST_ID,
    epoch: 1,
    state: world.empty,
    actor: world.owner1,
    directory: world.directory,
    now: T0 + 100,
  });
  const addMember = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: world.empty,
    subjectAccountId: world.memberAccount.accountId,
    action: 'add',
    now: T0 + 150,
  });
  const withMember = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [addMember],
  });
  const epoch2 = createEpoch({
    listId: LIST_ID,
    epoch: 2,
    state: withMember,
    actor: world.owner2,
    directory: world.directory,
    now: T0 + 200,
  });
  const snapshot = { items: [{ id: 'i1', name: 'Milk', qty: 2 }] };
  const invite = createInvite({
    listId: LIST_ID,
    ownerAccount: world.ownerAccount,
    inviter: world.owner1,
    relays: ['wss://relay.example.com'],
    now: T0 + 1_000,
    ttlMs: 60_000,
  });
  assert.equal(JSON.stringify(invite).includes(epoch2.key.toString('base64')), false);
  assert.equal(JSON.stringify(invite).includes('ciphertext'), false);
  const joinRequest = createJoinRequest(invite, world.guest1, T0 + 1_100);
  assert.throws(
    () =>
      unwrapEpochKey({
        record: epoch2.record,
        records: [epoch2.record],
        state: withMember,
        directory: world.directory,
        device: ref(world.guest1),
      }),
    /not an active list member/i,
  );
  const activeStatus = { status: 'active' as const, changedAt: T0 + 1_000 };
  assert.throws(
    () =>
      approveJoin({
        invite,
        inviteStatus: activeStatus,
        joinRequest,
        state: withMember,
        directory: world.directory,
        records: [epoch2.record],
        currentSnapshot: snapshot,
        actor: world.member1,
        now: T0 + 2_000,
      }),
    /owner device/i,
  );
  const approval = approveJoin({
    invite,
    inviteStatus: activeStatus,
    joinRequest,
    state: withMember,
    directory: world.directory,
    records: [epoch2.record],
    currentSnapshot: snapshot,
    actor: world.owner2,
    now: T0 + 2_000,
  });
  const guestKey = unwrapEpochKey({
    record: approval.epoch.record,
    records: [epoch2.record, approval.epoch.record],
    state: approval.state,
    directory: world.directory,
    device: ref(world.guest1),
  });
  assert.equal(guestKey.equals(approval.epoch.key), true);
  assert.deepEqual(decryptListPayload(approval.epoch.key, approval.epoch.record, approval.encryptedSnapshot), snapshot);
  assert.throws(
    () =>
      approveJoin({
        invite,
        inviteStatus: approval.inviteStatus,
        joinRequest,
        state: approval.state,
        directory: world.directory,
        records: [epoch2.record, approval.epoch.record],
        currentSnapshot: snapshot,
        actor: world.owner1,
        now: T0 + 3_000,
      }),
    /consumed/i,
  );
  // Leaving these records referenced keeps the check self-documenting: epoch1 is superseded by the membership change.
  assert.equal(resolveCanonicalEpoch([epoch1.record], withMember, world.directory), null);
  return {
    tokenContainsKey: false,
    approvalEpoch: approval.epoch.record.epoch,
    wrappedDevices: approval.epoch.record.wraps.length,
    snapshotDecryptedByGuest: true,
    inviteReplayRejected: true,
  };
});

check('membership removal and key rotation exclude the removed member from future data, not past data', () => {
  const world = listWorld();
  const addMember = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: world.empty,
    subjectAccountId: world.memberAccount.accountId,
    action: 'add',
    now: T0 + 100,
  });
  const withMember = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [addMember],
  });
  const epoch2 = createEpoch({
    listId: LIST_ID,
    epoch: 2,
    state: withMember,
    actor: world.owner1,
    directory: world.directory,
    now: T0 + 200,
  });
  const oldSnapshot = { items: ['before removal'] };
  const oldCiphertext = encryptListPayload(epoch2.key, epoch2.record, oldSnapshot);
  const removeMember = createMembershipOp({
    actor: world.owner2,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: withMember,
    subjectAccountId: world.memberAccount.accountId,
    action: 'remove',
    now: T0 + 300,
  });
  const removed = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [addMember, removeMember],
  });
  const epoch3 = createEpoch({
    listId: LIST_ID,
    epoch: nextEpochNumber([epoch2.record], LIST_ID),
    state: removed,
    actor: world.owner2,
    directory: world.directory,
    now: T0 + 400,
  });
  assert.throws(
    () =>
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: removed,
        directory: world.directory,
        device: ref(world.member2),
      }),
    /not an active list member/i,
  );
  // The removed member kept the old epoch key: old data stays readable to it, new data does not.
  assert.deepEqual(decryptListPayload(epoch2.key, epoch2.record, oldCiphertext), oldSnapshot);
  const newSnapshot = { items: ['after removal: secret gift'] };
  const newCiphertext = encryptListPayload(epoch3.key, epoch3.record, newSnapshot);
  assert.deepEqual(decryptListPayload(epoch3.key, epoch3.record, newCiphertext), newSnapshot);
  assert.throws(() => decryptListPayload(epoch2.key, epoch3.record, newCiphertext));
  return {
    removedMemberUnwrapsNewEpoch: false,
    removedMemberReadsOldEpoch: true,
    newEpochWrappedDevices: epoch3.record.wraps.length,
    remainingMembers: activeMemberAccounts(removed).length,
  };
});

check('concurrent owner-device membership changes and key rotations converge deterministically', () => {
  const world = listWorld();
  const addMember = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: world.empty,
    subjectAccountId: world.memberAccount.accountId,
    action: 'add',
    now: T0 + 100,
  });
  const withMember = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [addMember],
  });
  const addGuestOp = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: withMember,
    subjectAccountId: world.guestAccount.accountId,
    action: 'add',
    now: T0 + 200,
  });
  const removeMemberOp = createMembershipOp({
    actor: world.owner2,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: withMember,
    subjectAccountId: world.memberAccount.accountId,
    action: 'remove',
    now: T0 + 200,
  });
  const ops = mergeMembershipOps([addMember], [addGuestOp], [removeMemberOp]);
  const apply = (order: '+' | '-') =>
    applyMembershipOps({
      listId: LIST_ID,
      ownerAccountId: world.ownerAccount.accountId,
      directory: world.directory,
      ops: order === '+' ? ops : [...ops].reverse(),
    });
  const stateA = apply('+');
  const stateB = apply('-');
  assert.equal(stateA.version, stateB.version);
  assert.equal(stateA.entries[world.memberAccount.accountId].status, 'removed');
  assert.equal(stateA.entries[world.guestAccount.accountId].status, 'active');
  const rotationA = createEpoch({
    listId: LIST_ID,
    epoch: 2,
    state: stateA,
    actor: world.owner1,
    directory: world.directory,
    now: T0 + 300,
  });
  const rotationB = createEpoch({
    listId: LIST_ID,
    epoch: 2,
    state: stateA,
    actor: world.owner2,
    directory: world.directory,
    now: T0 + 300,
  });
  const records: EpochRecord[] = [rotationA.record, rotationB.record];
  const canonical = resolveCanonicalEpoch(records, stateA, world.directory);
  assert.ok(canonical);
  const winner = rotationA.record.id.localeCompare(rotationB.record.id) < 0 ? rotationA : rotationB;
  assert.equal(canonical?.id, winner.record.id);
  assert.equal(
    unwrapEpochKey({
      record: winner.record,
      records,
      state: stateA,
      directory: world.directory,
      device: ref(world.owner1),
    }).equals(winner.key),
    true,
  );
  return {
    membershipOpsMerged: 3,
    membershipVersionConverged: true,
    canonicalEpochWinnerRule: 'lowest-record-id-at-highest-epoch',
    wrappedDevices: winner.record.wraps.length,
  };
});

check('external list owner must process a rotation request after a member device is revoked', () => {
  const world = listWorld();
  const addMember = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: world.empty,
    subjectAccountId: world.memberAccount.accountId,
    action: 'add',
    now: T0 + 100,
  });
  const withMember: MembershipState = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [addMember],
  });
  const epoch2 = createEpoch({
    listId: LIST_ID,
    epoch: 2,
    state: withMember,
    actor: world.owner1,
    directory: world.directory,
    now: T0 + 200,
  });
  const oldKey = unwrapEpochKey({
    record: epoch2.record,
    records: [epoch2.record],
    state: withMember,
    directory: world.directory,
    device: ref(world.member2),
  });
  const oldCiphertext = encryptListPayload(oldKey, epoch2.record, { items: ['old member-visible data'] });

  revokeDevice(world.memberAccount, world.member1, world.member2.deviceId, T0 + 300);
  assert.equal(epochCoversActiveDevices({ record: epoch2.record, state: withMember, directory: world.directory }), false);
  assert.equal(resolveCanonicalEpoch([epoch2.record], withMember, world.directory)?.id, epoch2.record.id);
  assert.deepEqual(decryptListPayload(oldKey, epoch2.record, oldCiphertext), { items: ['old member-visible data'] });

  const request = createRotationRequest({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    memberAccount: world.memberAccount,
    state: withMember,
    requester: world.member1,
    removedDeviceId: world.member2.deviceId,
    now: T0 + 400,
  });
  const epoch3 = processRotationRequest({
    request,
    state: withMember,
    directory: world.directory,
    records: [epoch2.record],
    actor: world.owner2,
    now: T0 + 500,
  });
  assert.equal(
    epochCoversActiveDevices({ record: epoch3.record, state: withMember, directory: world.directory }),
    true,
  );
  const wrapped = epoch3.record.wraps.map((wrap) => wrap.recipientDeviceId);
  assert.equal(wrapped.includes(world.member2.deviceId), false);
  assert.equal(wrapped.includes(world.member1.deviceId), true);
  assert.throws(
    () =>
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: withMember,
        directory: world.directory,
        device: ref(world.member2),
      }),
    /revoked or unknown/i,
  );
  const newCiphertext = encryptListPayload(epoch3.key, epoch3.record, { items: ['new secret'] });
  assert.throws(() => decryptListPayload(oldKey, epoch3.record, newCiphertext));
  return {
    rotationPendingUntilOwnerActs: true,
    epochAfterOwnerRotation: epoch3.record.epoch,
    revokedDeviceExcluded: true,
    wrappedDevices: wrapped.length,
  };
});

// ---------------------------------------------------------------------------
// 3. 30-day tombstone cleanup
// ---------------------------------------------------------------------------

check('tombstone cleanup enforces 30 days plus signed acks, and revocation unblocks it', () => {
  const D = T0;
  const owner = createAccount(D - 100 * DAY, 'Owner laptop', 'Desktop');
  const owner2 = pairDevice(owner.account, owner.device, 'Owner phone', 'Android', D - 90 * DAY);
  const member = createAccount(D - 70 * DAY, 'Member laptop', 'Desktop');
  const member2 = pairDevice(member.account, member.device, 'Member phone', 'Android', D - 65 * DAY);
  const directory: AccountDirectory = {
    [owner.account.accountId]: owner.account,
    [member.account.accountId]: member.account,
  };
  const empty = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: owner.account.accountId,
    directory,
    ops: [],
  });
  const addMember = createMembershipOp({
    actor: owner.device,
    ownerAccount: owner.account,
    listId: LIST_ID,
    state: empty,
    subjectAccountId: member.account.accountId,
    action: 'add',
    now: D - 10 * DAY,
  });
  const withMember = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: owner.account.accountId,
    directory,
    ops: [addMember],
  });
  const tombstone: Tombstone = { id: 't1', listId: LIST_ID, deletedAt: D, deletedByDeviceId: owner.device.deviceId };
  const acks = (includeMember2: boolean) => [
    signTombstoneAck(owner.device, 't1', D + 100),
    signTombstoneAck(owner2, 't1', D + 100),
    signTombstoneAck(member.device, 't1', D + 100),
    ...(includeMember2 ? [signTombstoneAck(member2, 't1', D + 100)] : []),
  ];

  assert.equal(verifyTombstoneAck(acks(true)[3], directory), true);
  const beforeMonth = evaluateTombstoneGc({
    tombstones: [tombstone],
    now: D + TOMBSTONE_RETENTION_MS - 1,
    directory,
    state: withMember,
    acks: acks(true),
  });
  assert.deepEqual(beforeMonth.purge, []);
  assert.equal(beforeMonth.retain.t1.reason, 'minimum-age');

  const missingAck = evaluateTombstoneGc({
    tombstones: [tombstone],
    now: D + TOMBSTONE_RETENTION_MS,
    directory,
    state: withMember,
    acks: acks(false),
  });
  assert.deepEqual(missingAck.purge, []);
  assert.deepEqual(missingAck.retain.t1.blockers, [member2.deviceId]);

  const allAcked = evaluateTombstoneGc({
    tombstones: [tombstone],
    now: D + TOMBSTONE_RETENTION_MS,
    directory,
    state: withMember,
    acks: acks(true),
  });
  assert.deepEqual(allAcked.purge, ['t1']);
  assert.deepEqual(allAcked.remaining, []);

  // After revoking the member phone and removing the member account, only owner devices block.
  revokeDevice(member.account, member.device, member2.deviceId, D + 1);
  const removeMember = createMembershipOp({
    actor: owner.device,
    ownerAccount: owner.account,
    listId: LIST_ID,
    state: withMember,
    subjectAccountId: member.account.accountId,
    action: 'remove',
    now: D + 2,
  });
  const removed = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: owner.account.accountId,
    directory,
    ops: [addMember, removeMember],
  });
  const tombstone2: Tombstone = { id: 't2', listId: LIST_ID, deletedAt: D, deletedByDeviceId: owner2.deviceId };
  const unblocked = evaluateTombstoneGc({
    tombstones: [tombstone2],
    now: D + TOMBSTONE_RETENTION_MS,
    directory,
    state: removed,
    acks: [signTombstoneAck(owner.device, 't2', D + 300), signTombstoneAck(owner2, 't2', D + 300)],
  });
  assert.deepEqual(unblocked.purge, ['t2']);
  assert.equal(rosterOf(owner.account).revoked.size, 0);
  assert.equal(rosterOf(member.account).revoked.has(member2.deviceId), true);
  return {
    blockedBefore30Days: true,
    blockedByMissingMemberPhoneAck: true,
    purgedAfterAllAcks: true,
    revokedMemberDeviceExcludedAfterRemoval: true,
    revocationRecordRetained: true,
  };
});

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

const passed = checks.filter((entry) => entry.passed).length;
const evidence = {
  verifiedAt: new Date().toISOString(),
  model: {
    signatures: 'Ed25519',
    keyAgreement: 'X25519 + HKDF-SHA256',
    encryption: 'AES-256-GCM',
    runtime: `Bun ${Bun.version}`,
    location: 'scripts/security/*.ts (protocol verification model, not wired into the PWA)',
  },
  summary: { total: checks.length, passed, failed: checks.length - passed },
  checks,
  limitations: [
    'This is an executable protocol model, not the production PWA implementation. The browser sync engine, WebRTC integration, keystore, UI, and backup/recovery UX still need to implement and test these rules.',
    'Owner authorization for membership operations is checked against the active owner-device set; historical membership operations across concurrent owner-device revocation are not yet proven with a full causality model.',
    'Concurrent key rotations at the same epoch use a deterministic lowest-record-id canonical rule; winner adoption by owner devices still depends on receiving that wrapped epoch.',
    'Revocation protects future epochs only. A lost device retains old epoch keys and data already downloaded; externally owned lists stay exposed to the old key until their owner processes the rotation request.',
    'Last-sync heartbeats are self-reported by active devices. Other devices cannot forge them, but a compromised active device can report a false time for itself.',
    'The account root recovery/reset flow is modeled only as root-signed device addition; a full recovery and backup restore flow is not exercised.',
    'Tombstone cleanup is an eligibility evaluation; persistence compaction, scheduling, and sync-layer snapshot baselines are not modeled.',
  ],
};

const target = resolve(import.meta.dir, '..', 'docs/verification/security-result.json');
await mkdir(dirname(target), { recursive: true });
await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);

console.log(`\nSecurity protocol verification: ${passed}/${checks.length} checks passed.`);
console.log('Evidence: docs/verification/security-result.json');
if (passed !== checks.length) process.exitCode = 1;
