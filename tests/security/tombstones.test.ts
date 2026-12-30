import { describe, expect, it } from 'vitest';
import {
  createAccount,
  pairDevice,
  reconcileDeviceVault,
  revokeDevice,
  rosterOf,
  type Account,
  type DeviceHandle,
} from '../../scripts/security/deviceRoster';
import {
  activeMemberAccounts,
  applyMembershipOps,
  createEpoch,
  createMembershipOp,
  epochCoversActiveDevices,
  unwrapEpochKey,
  type AccountDirectory,
  type MembershipState,
} from '../../scripts/security/lists';
import {
  evaluateTombstoneGc,
  signTombstoneAck,
  TOMBSTONE_RETENTION_MS,
  verifyTombstoneAck,
  type Tombstone,
  type TombstoneAck,
} from '../../scripts/security/tombstones';

const DAY = 24 * 60 * 60 * 1000;
const DELETED_AT = 1_800_000_000_000;
const LIST_ID = 'list-household';

interface World {
  ownerAccount: Account;
  owner1: DeviceHandle;
  owner2: DeviceHandle;
  owner3: DeviceHandle;
  memberAccount: Account;
  member1: DeviceHandle;
  member2: DeviceHandle;
  guestAccount: Account;
  guest1: DeviceHandle;
  directory: AccountDirectory;
}

function makeWorld(): World {
  const owner = createAccount(DELETED_AT - 100 * DAY, 'Owner laptop', 'Desktop');
  const owner2 = pairDevice(owner.account, owner.device, 'Owner phone', 'Android', DELETED_AT - 90 * DAY);
  const owner3 = pairDevice(owner.account, owner.device, 'Old owner tablet', 'Android', DELETED_AT - 80 * DAY);
  const member = createAccount(DELETED_AT - 70 * DAY, 'Member laptop', 'Desktop');
  const member2 = pairDevice(member.account, member.device, 'Member phone', 'Android', DELETED_AT - 65 * DAY);
  const guest = createAccount(DELETED_AT + DAY, 'Guest phone', 'Android');
  const directory: AccountDirectory = {
    [owner.account.accountId]: owner.account,
    [member.account.accountId]: member.account,
    [guest.account.accountId]: guest.account,
  };
  return {
    ownerAccount: owner.account,
    owner1: owner.device,
    owner2,
    owner3,
    memberAccount: member.account,
    member1: member.device,
    member2,
    guestAccount: guest.account,
    guest1: guest.device,
    directory,
  };
}

function emptyState(world: World): MembershipState {
  return applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [],
  });
}

function stateWithMembers(world: World, base: MembershipState, now: number, includeGuest = false): MembershipState {
  let state = base;
  const addMember = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state,
    subjectAccountId: world.memberAccount.accountId,
    action: 'add',
    now,
  });
  state = applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops: [...state.acceptedOps, addMember],
  });
  if (includeGuest) {
    const addGuest = createMembershipOp({
      actor: world.owner2,
      ownerAccount: world.ownerAccount,
      listId: LIST_ID,
      state,
      subjectAccountId: world.guestAccount.accountId,
      action: 'add',
      now: now + 1_000,
    });
    state = applyMembershipOps({
      listId: LIST_ID,
      ownerAccountId: world.ownerAccount.accountId,
      directory: world.directory,
      ops: [...state.acceptedOps, addGuest],
    });
  }
  return state;
}

function ackFor(device: DeviceHandle, tombstoneId: string, at: number): TombstoneAck {
  return signTombstoneAck(device, tombstoneId, at);
}

describe('30-day tombstone cleanup', () => {
  it('requires both minimum age and valid acknowledgements from every active member device present at deletion', () => {
    const world = makeWorld();
    const state = stateWithMembers(world, emptyState(world), DELETED_AT - 10 * DAY);
    const tombstone: Tombstone = { id: 't1', listId: LIST_ID, deletedAt: DELETED_AT, deletedByDeviceId: world.owner1.deviceId };
    const cleanupAfterAll = (now: number, acks: TombstoneAck[]) =>
      evaluateTombstoneGc({ tombstones: [tombstone], now, directory: world.directory, state, acks });

    // One millisecond before one month: still retained purely for age, even with all acknowledgements.
    const validAcks = [
      ackFor(world.owner1, 't1', DELETED_AT + 100),
      ackFor(world.owner2, 't1', DELETED_AT + 100),
      ackFor(world.owner3, 't1', DELETED_AT + 100),
      ackFor(world.member1, 't1', DELETED_AT + 100),
      ackFor(world.member2, 't1', DELETED_AT + 100),
    ];
    const beforeMonth = cleanupAfterAll(DELETED_AT + TOMBSTONE_RETENTION_MS - 1, validAcks);
    expect(beforeMonth.purge).toEqual([]);
    expect(beforeMonth.retain.t1).toEqual({ reason: 'minimum-age', blockers: [] });
    expect(beforeMonth.remaining.map((t) => t.id)).toEqual(['t1']);

    // At exactly 30 days, one missing active-device acknowledgement blocks cleanup.
    const missingMemberPhone = [
      ackFor(world.owner1, 't1', DELETED_AT + 100),
      ackFor(world.owner2, 't1', DELETED_AT + 100),
      ackFor(world.owner3, 't1', DELETED_AT + 100),
      ackFor(world.member1, 't1', DELETED_AT + 100),
    ];
    const blocked = cleanupAfterAll(DELETED_AT + TOMBSTONE_RETENTION_MS, missingMemberPhone);
    expect(blocked.purge).toEqual([]);
    expect(blocked.retain.t1.reason).toBe('unacknowledged');
    expect(blocked.retain.t1.blockers).toEqual([world.member2.deviceId]);

    // A forged acknowledgement (fields claim another device, signed by member1) is ignored.
    const forged: TombstoneAck = { ...ackFor(world.member1, 't1', DELETED_AT + 200), deviceId: world.member2.deviceId };
    expect(verifyTombstoneAck(forged, world.directory)).toBe(false);
    const stillBlocked = cleanupAfterAll(DELETED_AT + TOMBSTONE_RETENTION_MS, [...missingMemberPhone, forged]);
    expect(stillBlocked.purge).toEqual([]);
    expect(stillBlocked.retain.t1.blockers).toEqual([world.member2.deviceId]);

    // The real member phone acknowledges; the tombstone is physically removed.
    const purged = cleanupAfterAll(DELETED_AT + TOMBSTONE_RETENTION_MS, [
      ...missingMemberPhone,
      ackFor(world.member2, 't1', DELETED_AT + 300),
    ]);
    expect(purged.purge).toEqual(['t1']);
    expect(purged.remaining).toEqual([]);
    expect(purged.retain).toEqual({});
  });

  it('does not wait for revoked devices, removed accounts or devices added after the deletion, while retaining revocation records', () => {
    const world = makeWorld();
    let state = stateWithMembers(world, emptyState(world), DELETED_AT - 10 * DAY, true);
    // Guest account device was created after deletion. Add a fresh owner device and a new guest device too.
    const owner4 = pairDevice(world.ownerAccount, world.owner1, 'New owner phone', 'Android', DELETED_AT + 5 * DAY);
    const member2Before = world.member2;

    // A stale owner tablet is revoked and the member account is removed from the list.
    revokeDevice(world.ownerAccount, world.owner1, world.owner3.deviceId, DELETED_AT + 2 * DAY);
    const removeMember = createMembershipOp({
      actor: world.owner1,
      ownerAccount: world.ownerAccount,
      listId: LIST_ID,
      state,
      subjectAccountId: world.memberAccount.accountId,
      action: 'remove',
      now: DELETED_AT + 3 * DAY,
    });
    state = applyMembershipOps({
      listId: LIST_ID,
      ownerAccountId: world.ownerAccount.accountId,
      directory: world.directory,
      ops: [...state.acceptedOps, removeMember],
    });

    const tombstone: Tombstone = { id: 't2', listId: LIST_ID, deletedAt: DELETED_AT, deletedByDeviceId: world.owner1.deviceId };
    const now = DELETED_AT + TOMBSTONE_RETENTION_MS;
    // Only owner1 and owner2 were active member devices present at deletion.
    const acks = [ackFor(world.owner1, 't2', now - 10), ackFor(world.owner2, 't2', now - 10)];
    const result = evaluateTombstoneGc({ tombstones: [tombstone], now, directory: world.directory, state, acks });
    expect(result.purge).toEqual(['t2']);
    expect(result.remaining).toEqual([]);

    // No acknowledgements from revoked owner3, removed member devices, or post-deletion owner4/guest1 are needed.
    expect(acks.some((ack) => ack.deviceId === world.owner3.deviceId)).toBe(false);
    expect(acks.some((ack) => ack.accountId === world.memberAccount.accountId)).toBe(false);
    expect(acks.some((ack) => ack.deviceId === owner4.deviceId || ack.deviceId === world.guest1.deviceId)).toBe(false);

    // Revocation state is security metadata and survives tombstone cleanup and new epochs.
    const ownerRoster = rosterOf(world.ownerAccount);
    expect(ownerRoster.revoked.has(world.owner3.deviceId)).toBe(true);
    expect(ownerRoster.all.has(world.owner3.deviceId)).toBe(true);
    const oldVault = {
      deviceId: world.owner3.deviceId,
      signPrivateKey: world.owner3.signPrivateKey,
      wrapPrivateKey: world.owner3.wrapPrivateKey,
      listKeys: new Map([['list-household', Buffer.from('old epoch key')]]),
      notes: ['Old note'],
    };
    expect(reconcileDeviceVault(oldVault, ownerRoster).wiped).toBe(true);
    expect(oldVault.listKeys.size).toBe(0);
    expect(oldVault.notes).toEqual([]);

    // A fresh epoch after cleanup is wrapped only for current active devices of current members.
    const epoch = createEpoch({
      listId: LIST_ID,
      epoch: 7,
      state,
      actor: world.owner1,
      directory: world.directory,
      now,
    });
    expect(epoch.record.wraps.map((wrap) => wrap.recipientDeviceId).sort()).toEqual(
      [world.owner1.deviceId, world.owner2.deviceId, owner4.deviceId, world.guest1.deviceId].sort(),
    );
    expect(epochCoversActiveDevices({ record: epoch.record, state, directory: world.directory })).toBe(true);
    for (const revokedOrRemoved of [world.owner3, world.member1, world.member2]) {
      expect(() =>
        unwrapEpochKey({
          record: epoch.record,
          records: [epoch.record],
          state,
          directory: world.directory,
          device: {
            accountId: revokedOrRemoved.accountId,
            deviceId: revokedOrRemoved.deviceId,
            wrapPrivateKey: revokedOrRemoved.wrapPrivateKey,
          },
        }),
      ).toThrow(/not an active list member|revoked or unknown/i);
    }

    // The removed member account remains removed and its former devices cannot change list membership.
    expect(state.entries[world.memberAccount.accountId].status).toBe('removed');
    expect(activeMemberAccounts(state)).not.toContain(world.memberAccount.accountId);
    // Member2 was not revoked in its own account, but it is no longer a member of this list.
    expect(rosterOf(world.memberAccount).active.has(member2Before.deviceId)).toBe(true);
    expect(() =>
      createMembershipOp({
        actor: world.member1,
        ownerAccount: world.ownerAccount,
        listId: LIST_ID,
        state,
        subjectAccountId: world.guestAccount.accountId,
        action: 'add',
        now,
      }),
    ).toThrow(/owner device/i);
  });

  it('purges eligible tombstones independently and keeps younger ones', () => {
    const world = makeWorld();
    const state = stateWithMembers(world, emptyState(world), DELETED_AT - 10 * DAY);
    const older: Tombstone = { id: 'older', listId: LIST_ID, deletedAt: DELETED_AT, deletedByDeviceId: world.owner1.deviceId };
    const younger: Tombstone = { id: 'younger', listId: LIST_ID, deletedAt: DELETED_AT + 10 * DAY, deletedByDeviceId: world.member1.deviceId };
    const now = DELETED_AT + TOMBSTONE_RETENTION_MS;
    const acksFor = (id: string) => [
      ackFor(world.owner1, id, now - 5),
      ackFor(world.owner2, id, now - 5),
      ackFor(world.owner3, id, now - 5),
      ackFor(world.member1, id, now - 5),
      ackFor(world.member2, id, now - 5),
    ];

    const firstPass = evaluateTombstoneGc({
      tombstones: [older, younger],
      now,
      directory: world.directory,
      state,
      acks: acksFor('older'),
    });
    expect(firstPass.purge).toEqual(['older']);
    expect(firstPass.retain.younger).toEqual({ reason: 'minimum-age', blockers: [] });
    expect(firstPass.remaining.map((tombstone) => tombstone.id)).toEqual(['younger']);

    const secondPass = evaluateTombstoneGc({
      tombstones: firstPass.remaining,
      now: DELETED_AT + 40 * DAY,
      directory: world.directory,
      state,
      acks: acksFor('younger'),
    });
    expect(secondPass.purge).toEqual(['younger']);
    expect(secondPass.remaining).toEqual([]);

    // A different list's tombstone is never purged by this list's evaluator.
    const foreign: Tombstone = { id: 'foreign', listId: 'another-list', deletedAt: DELETED_AT, deletedByDeviceId: world.owner1.deviceId };
    const guarded = evaluateTombstoneGc({
      tombstones: [foreign],
      now,
      directory: world.directory,
      state,
      acks: acksFor('foreign'),
    });
    expect(guarded.purge).toEqual([]);
    expect(guarded.retain.foreign).toEqual({ reason: 'unacknowledged', blockers: ['different-list'] });
  });
});
