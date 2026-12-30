import { describe, expect, it } from 'vitest';
import {
  activeMemberAccounts,
  applyMembershipOps,
  approveJoin,
  cancelInvite,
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
  rosterFor,
  unwrapEpochKey,
  verifyRotationRequest,
  type AccountDirectory,
  type EpochRecord,
  type MembershipState,
} from '../../scripts/security/lists';
import {
  createAccount,
  pairDevice,
  revokeDevice,
  type Account,
  type DeviceHandle,
} from '../../scripts/security/deviceRoster';

const T0 = 1_800_000_000_000;
const LIST_ID = 'list-family';

interface World {
  ownerAccount: Account;
  owner1: DeviceHandle;
  owner2: DeviceHandle;
  memberAccount: Account;
  member1: DeviceHandle;
  member2: DeviceHandle;
  guestAccount: Account;
  guest1: DeviceHandle;
  directory: AccountDirectory;
}

function makeWorld(): World {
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
  };
}

function applyOps(world: World, ops: Parameters<typeof applyMembershipOps>[0]['ops']): MembershipState {
  return applyMembershipOps({
    listId: LIST_ID,
    ownerAccountId: world.ownerAccount.accountId,
    directory: world.directory,
    ops,
  });
}

function addMember(world: World, base: MembershipState, now = T0 + 200): MembershipState {
  const op = createMembershipOp({
    actor: world.owner1,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: base,
    subjectAccountId: world.memberAccount.accountId,
    action: 'add',
    now,
  });
  return applyOps(world, [op]);
}

function addGuest(world: World, base: MembershipState, now = T0 + 300): MembershipState {
  const op = createMembershipOp({
    actor: world.owner2,
    ownerAccount: world.ownerAccount,
    listId: LIST_ID,
    state: base,
    subjectAccountId: world.guestAccount.accountId,
    action: 'add',
    now,
  });
  return applyOps(world, [op]);
}

function deviceRef(handle: DeviceHandle) {
  return { accountId: handle.accountId, deviceId: handle.deviceId, wrapPrivateKey: handle.wrapPrivateKey };
}

describe('list membership and key-epoch access control', () => {
  it('restricts membership and key rotation to active owner devices and wraps one epoch key for every active member device', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    expect(activeMemberAccounts(empty)).toEqual([world.ownerAccount.accountId]);

    const epoch1 = createEpoch({
      listId: LIST_ID,
      epoch: 1,
      state: empty,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 100,
    });
    // Owner devices share the epoch key; a non-member device cannot unwrap it.
    const owner1Key = unwrapEpochKey({
      record: epoch1.record,
      records: [epoch1.record],
      state: empty,
      directory: world.directory,
      device: deviceRef(world.owner1),
    });
    const owner2Key = unwrapEpochKey({
      record: epoch1.record,
      records: [epoch1.record],
      state: empty,
      directory: world.directory,
      device: deviceRef(world.owner2),
    });
    expect(owner1Key.equals(epoch1.key)).toBe(true);
    expect(owner2Key.equals(epoch1.key)).toBe(true);
    expect(() =>
      unwrapEpochKey({
        record: epoch1.record,
        records: [epoch1.record],
        state: empty,
        directory: world.directory,
        device: deviceRef(world.member1),
      }),
    ).toThrow(/not an active list member/i);

    // Non-owner devices cannot add members or create epochs.
    expect(() =>
      createMembershipOp({
        actor: world.member1,
        ownerAccount: world.ownerAccount,
        listId: LIST_ID,
        state: empty,
        subjectAccountId: world.guestAccount.accountId,
        action: 'add',
        now: T0 + 150,
      }),
    ).toThrow(/owner device/i);
    expect(() =>
      createEpoch({
        listId: LIST_ID,
        epoch: 2,
        state: empty,
        actor: world.member1,
        directory: world.directory,
        now: T0 + 150,
      }),
    ).toThrow(/owner/i);

    const withMember = addMember(world, empty);
    expect(activeMemberAccounts(withMember)).toEqual([world.ownerAccount.accountId, world.memberAccount.accountId]);

    // Changing membership changes the canonical version, so the old epoch is no longer current.
    expect(resolveCanonicalEpoch([epoch1.record], withMember, world.directory)).toBeNull();
    expect(() =>
      unwrapEpochKey({
        record: epoch1.record,
        records: [epoch1.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.owner1),
      }),
    ).toThrow(/not the canonical current epoch/i);

    const epoch2 = createEpoch({
      listId: LIST_ID,
      epoch: nextEpochNumber([epoch1.record], LIST_ID),
      state: withMember,
      actor: world.owner2,
      directory: world.directory,
      now: T0 + 250,
    });
    expect(epoch2.record.epoch).toBe(2);
    expect(epoch2.record.membershipVersion).toBe(withMember.version);
    expect(epoch2.record.wraps).toHaveLength(4);
    expect(new Set(epoch2.record.wraps.map((wrap) => wrap.recipientDeviceId))).toEqual(
      new Set([world.owner1.deviceId, world.owner2.deviceId, world.member1.deviceId, world.member2.deviceId]),
    );
    for (const device of [world.owner1, world.owner2, world.member1, world.member2]) {
      const key = unwrapEpochKey({
        record: epoch2.record,
        records: [epoch2.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(device),
      });
      expect(key.equals(epoch2.key)).toBe(true);
    }
    expect(epochCoversActiveDevices({ record: epoch2.record, state: withMember, directory: world.directory })).toBe(
      true,
    );

    // A wrap belongs to exactly one recipient key: using the right device id with the wrong private key fails.
    expect(() =>
      unwrapEpochKey({
        record: epoch2.record,
        records: [epoch2.record],
        state: withMember,
        directory: world.directory,
        device: {
          accountId: world.owner1.accountId,
          deviceId: world.owner1.deviceId,
          wrapPrivateKey: world.owner2.wrapPrivateKey,
        },
      }),
    ).toThrow();
  });

  it('removing a member invalidates the old epoch and excludes them from the rotated key, without erasing old data they already hold', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const epoch2 = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 300,
    });
    const oldSnapshot = { items: [{ id: 'i1', name: 'Milk' }] };
    const oldCiphertext = encryptListPayload(epoch2.key, epoch2.record, oldSnapshot);
    const member2OldKey = unwrapEpochKey({
      record: epoch2.record,
      records: [epoch2.record],
      state: withMember,
      directory: world.directory,
      device: deviceRef(world.member2),
    });

    const removeOp = createMembershipOp({
      actor: world.owner2,
      ownerAccount: world.ownerAccount,
      listId: LIST_ID,
      state: withMember,
      subjectAccountId: world.memberAccount.accountId,
      action: 'remove',
      now: T0 + 400,
    });
    const removed = applyOps(world, [...withMember.acceptedOps, removeOp]);
    expect(activeMemberAccounts(removed)).toEqual([world.ownerAccount.accountId]);
    expect(resolveCanonicalEpoch([epoch2.record], removed, world.directory)).toBeNull();

    const epoch3 = createEpoch({
      listId: LIST_ID,
      epoch: 3,
      state: removed,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 500,
    });
    expect(epoch3.record.wraps.map((wrap) => wrap.recipientDeviceId).sort()).toEqual(
      [world.owner1.deviceId, world.owner2.deviceId].sort(),
    );
    for (const removedDevice of [world.member1, world.member2]) {
      expect(() =>
        unwrapEpochKey({
          record: epoch3.record,
          records: [epoch2.record, epoch3.record],
          state: removed,
          directory: world.directory,
          device: deviceRef(removedDevice),
        }),
      ).toThrow(/not an active list member/i);
      expect(() =>
        createMembershipOp({
          actor: removedDevice,
          ownerAccount: world.ownerAccount,
          listId: LIST_ID,
          state: removed,
          subjectAccountId: world.guestAccount.accountId,
          action: 'add',
          now: T0 + 510,
        }),
      ).toThrow(/owner device/i);
    }

    // The removed device still holds the old epoch key and can read what it already had.
    expect(decryptListPayload(member2OldKey, epoch2.record, oldCiphertext)).toEqual(oldSnapshot);
    // It cannot read the new epoch, and the old key fails against the new epoch's AAD/key.
    const newSnapshot = { items: [{ id: 'i2', name: 'Secret surprise gift' }] };
    const newCiphertext = encryptListPayload(epoch3.key, epoch3.record, newSnapshot);
    expect(decryptListPayload(epoch3.key, epoch3.record, newCiphertext)).toEqual(newSnapshot);
    expect(() => decryptListPayload(epoch2.key, epoch3.record, newCiphertext)).toThrow();
    expect(() =>
      decryptListPayload(epoch2.key, epoch2.record, newCiphertext),
    ).toThrow();
  });

  it('merges concurrent membership changes from two owner devices deterministically and requires one fresh epoch', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const epoch2 = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 300,
    });

    // Owner laptop adds guest; owner phone concurrently removes member. Both act from the same state.
    const addGuestOp = createMembershipOp({
      actor: world.owner1,
      ownerAccount: world.ownerAccount,
      listId: LIST_ID,
      state: withMember,
      subjectAccountId: world.guestAccount.accountId,
      action: 'add',
      now: T0 + 350,
    });
    const removeMemberOp = createMembershipOp({
      actor: world.owner2,
      ownerAccount: world.ownerAccount,
      listId: LIST_ID,
      state: withMember,
      subjectAccountId: world.memberAccount.accountId,
      action: 'remove',
      now: T0 + 350,
    });
    expect(addGuestOp.lamport).toBe(removeMemberOp.lamport);

    const merged = mergeMembershipOps(withMember.acceptedOps, [addGuestOp], [removeMemberOp]);
    const replicaA = applyOps(world, merged);
    const replicaB = applyOps(world, [...merged].reverse());
    expect(replicaA.version).toBe(replicaB.version);
    expect(activeMemberAccounts(replicaA)).toEqual([world.ownerAccount.accountId, world.guestAccount.accountId]);
    expect(replicaA.entries[world.memberAccount.accountId].status).toBe('removed');
    expect(replicaA.entries[world.guestAccount.accountId].status).toBe('active');

    // The epoch created before the concurrent changes no longer matches the canonical membership version.
    expect(resolveCanonicalEpoch([epoch2.record], replicaA, world.directory)).toBeNull();
    const epoch3 = createEpoch({
      listId: LIST_ID,
      epoch: 3,
      state: replicaA,
      actor: world.owner2,
      directory: world.directory,
      now: T0 + 400,
    });
    expect(epoch3.record.wraps.map((wrap) => wrap.recipientDeviceId).sort()).toEqual(
      [world.owner1.deviceId, world.owner2.deviceId, world.guest1.deviceId].sort(),
    );
    expect(
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: replicaA,
        directory: world.directory,
        device: deviceRef(world.guest1),
      }).equals(epoch3.key),
    ).toBe(true);
    expect(() =>
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: replicaA,
        directory: world.directory,
        device: deviceRef(world.member1),
      }),
    ).toThrow(/not an active list member/i);
  });

  it('converges concurrent list-key rotations at the same epoch onto one canonical key', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const rotationA = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 300,
    });
    const rotationB = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner2,
      directory: world.directory,
      now: T0 + 300,
    });
    const records = [rotationA.record, rotationB.record];
    const canonical = resolveCanonicalEpoch(records, withMember, world.directory);
    expect(canonical).not.toBeNull();
    const expectedWinner = [rotationA, rotationB].sort((a, b) => a.record.id.localeCompare(b.record.id))[0];
    expect(canonical!.id).toBe(expectedWinner.record.id);
    const loser = expectedWinner === rotationA ? rotationB : rotationA;

    for (const device of [world.owner1, world.owner2, world.member1]) {
      const key = unwrapEpochKey({
        record: expectedWinner.record,
        records,
        state: withMember,
        directory: world.directory,
        device: deviceRef(device),
      });
      expect(key.equals(expectedWinner.key)).toBe(true);
    }
    expect(() =>
      unwrapEpochKey({
        record: loser.record,
        records,
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.owner1),
      }),
    ).toThrow(/not the canonical current epoch/i);
    const snapshot = { items: ['winner payload'] };
    const ciphertext = encryptListPayload(expectedWinner.key, expectedWinner.record, snapshot);
    expect(decryptListPayload(expectedWinner.key, expectedWinner.record, ciphertext)).toEqual(snapshot);
    expect(() => decryptListPayload(loser.key, expectedWinner.record, ciphertext)).toThrow();
  });
});

describe('invitations and owner approval', () => {
  it('grants nothing from the link alone and only creates membership, a wrapped key and a snapshot after owner approval', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const epoch2 = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 300,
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

    // The signed token has no list key or wrapped key material.
    expect(JSON.stringify(invite)).not.toContain(epoch2.key.toString('base64'));
    expect(JSON.stringify(invite)).not.toContain('ciphertext');
    expect(invite.ephemeralPublicKey).toBeTruthy();

    const joinRequest = createJoinRequest(invite, world.guest1, T0 + 1_500);
    // Before approval: guest is not a member, cannot unwrap the current epoch or read the snapshot.
    expect(activeMemberAccounts(withMember)).not.toContain(world.guestAccount.accountId);
    expect(() =>
      unwrapEpochKey({
        record: epoch2.record,
        records: [epoch2.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.guest1),
      }),
    ).toThrow(/not an active list member/i);
    expect(JSON.stringify(joinRequest)).not.toContain(epoch2.key.toString('base64'));

    // A member (non-owner) device cannot approve.
    const activeStatus = { status: 'active' as const, changedAt: T0 + 1_000 };
    expect(() =>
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
    ).toThrow(/owner device/i);

    // An active owner device (the second owner device is also allowed) approves.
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
    expect(approval.inviteStatus.status).toBe('consumed');
    expect(approval.state.entries[world.ownerAccount.accountId].status).toBe('active');
    expect(approval.state.entries[world.memberAccount.accountId].status).toBe('active');
    expect(approval.state.entries[world.guestAccount.accountId].status).toBe('active');
    expect(activeMemberAccounts(approval.state)).toHaveLength(3);
    expect(approval.epoch.record.epoch).toBe(3);
    expect(approval.epoch.record.wraps.map((wrap) => wrap.recipientDeviceId)).toContain(world.guest1.deviceId);
    expect(
      unwrapEpochKey({
        record: approval.epoch.record,
        records: [epoch2.record, approval.epoch.record],
        state: approval.state,
        directory: world.directory,
        device: deviceRef(world.guest1),
      }).equals(approval.epoch.key),
    ).toBe(true);
    expect(
      decryptListPayload(approval.epoch.key, approval.epoch.record, approval.encryptedSnapshot),
    ).toEqual(snapshot);

    // The invite is consumed: replaying its join request is rejected.
    expect(() =>
      approveJoin({
        invite,
        inviteStatus: approval.inviteStatus,
        joinRequest,
        state: approval.state,
        directory: world.directory,
        records: [epoch2.record, approval.epoch.record],
        currentSnapshot: snapshot,
        actor: world.owner1,
        now: T0 + 2_500,
      }),
    ).toThrow(/consumed/i);
  });

  it('rejects expired, cancelled, tampered and invalidly signed invite or join requests', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const epoch1 = createEpoch({
      listId: LIST_ID,
      epoch: 1,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 100,
    });
    const invite = createInvite({
      listId: LIST_ID,
      ownerAccount: world.ownerAccount,
      inviter: world.owner1,
      relays: ['wss://relay.example.com'],
      now: T0 + 1_000,
      ttlMs: 60_000,
    });
    const joinRequest = createJoinRequest(invite, world.guest1, T0 + 1_500);
    const active = { status: 'active' as const, changedAt: T0 + 1_000 };
    const base = {
      state: withMember,
      directory: world.directory,
      records: [epoch1.record],
      currentSnapshot: { items: [] },
      actor: world.owner1,
    };

    expect(() => approveJoin({ ...base, invite, inviteStatus: active, joinRequest, now: T0 + 61_000 })).toThrow(
      /expired/i,
    );

    const cancelled = cancelInvite({ invite, ownerAccount: world.ownerAccount, actor: world.owner1, now: T0 + 1_200 });
    expect(cancelled.status).toBe('cancelled');
    expect(() => approveJoin({ ...base, invite, inviteStatus: cancelled, joinRequest, now: T0 + 2_000 })).toThrow(
      /cancelled/i,
    );
    expect(() =>
      cancelInvite({ invite, ownerAccount: world.ownerAccount, actor: world.member1, now: T0 + 1_200 }),
    ).toThrow(/owner device/i);

    const tamperedInvite = { ...invite, relays: ['wss://attacker.example.net'] };
    expect(() => approveJoin({ ...base, invite: tamperedInvite, inviteStatus: active, joinRequest, now: T0 + 2_000 })).toThrow(
      /signature is invalid/i,
    );

    const tamperedJoin = { ...joinRequest, nonce: 'tampered-nonce' };
    expect(() => approveJoin({ ...base, invite, inviteStatus: active, joinRequest: tamperedJoin, now: T0 + 2_000 })).toThrow(
      /Join request signature is invalid/i,
    );

    // A revoked inviter's signature no longer authorizes the invite, even before expiry.
    const ownerWorld = makeWorld();
    const ownerOnly = applyOps(ownerWorld, []);
    const ownerEpoch = createEpoch({
      listId: LIST_ID,
      epoch: 1,
      state: ownerOnly,
      actor: ownerWorld.owner1,
      directory: ownerWorld.directory,
      now: T0 + 100,
    });
    const inviteBySecondOwner = createInvite({
      listId: LIST_ID,
      ownerAccount: ownerWorld.ownerAccount,
      inviter: ownerWorld.owner2,
      relays: ['wss://relay.example.com'],
      now: T0 + 1_000,
    });
    revokeDevice(ownerWorld.ownerAccount, ownerWorld.owner1, ownerWorld.owner2.deviceId, T0 + 1_100);
    const requestByGuest = createJoinRequest(inviteBySecondOwner, ownerWorld.guest1, T0 + 1_200);
    expect(() =>
      approveJoin({
        invite: inviteBySecondOwner,
        inviteStatus: active,
        joinRequest: requestByGuest,
        state: ownerOnly,
        directory: ownerWorld.directory,
        records: [ownerEpoch.record],
        currentSnapshot: { items: [] },
        actor: ownerWorld.owner1,
        now: T0 + 2_000,
      }),
    ).toThrow(/issuer is no longer active/i);
  });
});

describe('device revocation and external-list rotation requests', () => {
  it('forces an owned-list epoch rotation when its creator or a wrapped owner device is revoked', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const epoch2 = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner2,
      directory: world.directory,
      now: T0 + 300,
    });
    const oldCiphertext = encryptListPayload(epoch2.key, epoch2.record, { items: ['before'] });

    // Owner laptop revokes the lost owner phone (which created the current epoch).
    revokeDevice(world.ownerAccount, world.owner1, world.owner2.deviceId, T0 + 400);
    expect(rosterFor(world.directory, world.ownerAccount.accountId).active.has(world.owner2.deviceId)).toBe(false);

    // The epoch creator is revoked -> no canonical current epoch until the surviving owner rotates.
    expect(resolveCanonicalEpoch([epoch2.record], withMember, world.directory)).toBeNull();
    const epoch3 = createEpoch({
      listId: LIST_ID,
      epoch: 3,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 500,
    });
    expect(epoch3.record.wraps.map((wrap) => wrap.recipientDeviceId).sort()).toEqual(
      [world.owner1.deviceId, world.member1.deviceId, world.member2.deviceId].sort(),
    );
    expect(epochCoversActiveDevices({ record: epoch3.record, state: withMember, directory: world.directory })).toBe(
      true,
    );
    expect(() =>
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.owner2),
      }),
    ).toThrow(/revoked or unknown/i);
    expect(
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.member2),
      }).equals(epoch3.key),
    ).toBe(true);
    // The surviving owner can still read the old data with the old key it already unwrapped.
    expect(decryptListPayload(epoch2.key, epoch2.record, oldCiphertext)).toEqual({ items: ['before'] });

    // A surviving owner device that created an epoch wrapping a now-revoked sibling sees it as stale.
    const world2 = makeWorld();
    const empty2 = applyOps(world2, []);
    const withMember2 = addMember(world2, empty2);
    const epochByOwner1 = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember2,
      actor: world2.owner1,
      directory: world2.directory,
      now: T0 + 300,
    });
    revokeDevice(world2.ownerAccount, world2.owner1, world2.owner2.deviceId, T0 + 400);
    // Creator is still active, so the record remains the current numeric epoch...
    expect(resolveCanonicalEpoch([epochByOwner1.record], withMember2, world2.directory)?.id).toBe(epochByOwner1.record.id);
    // ...but it still wraps the revoked owner phone, so the owner must rotate.
    expect(
      epochCoversActiveDevices({ record: epochByOwner1.record, state: withMember2, directory: world2.directory }),
    ).toBe(false);
    const rotated = createEpoch({
      listId: LIST_ID,
      epoch: 3,
      state: withMember2,
      actor: world2.owner1,
      directory: world2.directory,
      now: T0 + 500,
    });
    expect(epochCoversActiveDevices({ record: rotated.record, state: withMember2, directory: world2.directory })).toBe(
      true,
    );
    expect(rotated.record.wraps.some((wrap) => wrap.recipientDeviceId === world2.owner2.deviceId)).toBe(false);
  });

  it('rotates an externally owned list only after its owner processes the member device-revocation request', () => {
    const world = makeWorld();
    const empty = applyOps(world, []);
    const withMember = addMember(world, empty);
    const epoch2 = createEpoch({
      listId: LIST_ID,
      epoch: 2,
      state: withMember,
      actor: world.owner1,
      directory: world.directory,
      now: T0 + 300,
    });
    const member2OldKey = unwrapEpochKey({
      record: epoch2.record,
      records: [epoch2.record],
      state: withMember,
      directory: world.directory,
      device: deviceRef(world.member2),
    });
    const oldSnapshot = { items: ['old member-visible data'] };
    const oldCiphertext = encryptListPayload(epoch2.key, epoch2.record, oldSnapshot);

    // Member account revokes its own lost phone from its laptop (this is not the list owner).
    revokeDevice(world.memberAccount, world.member1, world.member2.deviceId, T0 + 400);
    // The list key has not changed yet; no wrap was delivered by this account-level action.
    expect(epochCoversActiveDevices({ record: epoch2.record, state: withMember, directory: world.directory })).toBe(false);
    expect(resolveCanonicalEpoch([epoch2.record], withMember, world.directory)?.id).toBe(epoch2.record.id);
    // Protocol access checks already reject the revoked device...
    expect(() =>
      unwrapEpochKey({
        record: epoch2.record,
        records: [epoch2.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.member2),
      }),
    ).toThrow(/revoked or unknown/i);
    // ...but because the owner has not rotated, the lost device still holds the old key and old data remains readable to it.
    expect(decryptListPayload(member2OldKey, epoch2.record, oldCiphertext)).toEqual(oldSnapshot);

    // The revoked device cannot request rotation; the remaining active device can.
    expect(() =>
      createRotationRequest({
        listId: LIST_ID,
        ownerAccountId: world.ownerAccount.accountId,
        memberAccount: world.memberAccount,
        state: withMember,
        requester: world.member2,
        removedDeviceId: world.member1.deviceId,
        now: T0 + 450,
      }),
    ).toThrow(/active device/i);
    const request = createRotationRequest({
      listId: LIST_ID,
      ownerAccountId: world.ownerAccount.accountId,
      memberAccount: world.memberAccount,
      state: withMember,
      requester: world.member1,
      removedDeviceId: world.member2.deviceId,
      now: T0 + 500,
    });
    expect(verifyRotationRequest(request, world.directory, withMember)).toBe(true);
    expect(() => processRotationRequest({
      request: { ...request, removedDeviceId: world.member1.deviceId },
      state: withMember,
      directory: world.directory,
      records: [epoch2.record],
      actor: world.owner1,
      now: T0 + 600,
    })).toThrow(/not valid/i);

    const epoch3 = processRotationRequest({
      request,
      state: withMember,
      directory: world.directory,
      records: [epoch2.record],
      actor: world.owner2,
      now: T0 + 600,
    });
    expect(epoch3.record.epoch).toBe(3);
    expect(epoch3.record.wraps.map((wrap) => wrap.recipientDeviceId).sort()).toEqual(
      [world.owner1.deviceId, world.owner2.deviceId, world.member1.deviceId].sort(),
    );
    expect(epochCoversActiveDevices({ record: epoch3.record, state: withMember, directory: world.directory })).toBe(
      true,
    );
    expect(
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.member1),
      }).equals(epoch3.key),
    ).toBe(true);
    expect(() =>
      unwrapEpochKey({
        record: epoch3.record,
        records: [epoch2.record, epoch3.record],
        state: withMember,
        directory: world.directory,
        device: deviceRef(world.member2),
      }),
    ).toThrow(/revoked or unknown/i);
    // The lost device can still read old epoch data (it kept the old key), but the new epoch is out of reach.
    expect(decryptListPayload(member2OldKey, epoch2.record, oldCiphertext)).toEqual(oldSnapshot);
    const newCiphertext = encryptListPayload(epoch3.key, epoch3.record, { items: ['new secret'] });
    expect(() => decryptListPayload(member2OldKey, epoch3.record, newCiphertext)).toThrow();
  });
});

// Re-exported for type clarity in editors; also keeps the import list honest.
export type { EpochRecord, MembershipState };
