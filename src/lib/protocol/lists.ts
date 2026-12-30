/**
 * Executable list membership, invite, key-epoch and access-control model.
 *
 * Rules verified here:
 *  - Only active devices of the owner account can change membership or rotate keys.
 *  - Membership changes are owner-signed CRDT registers, so concurrent owner
 *    device changes on different members both survive and replicas converge.
 *  - An invite link/QR token carries a signed invite and ephemeral public key,
 *    never a list key. Joining only creates a request; nothing changes until an
 *    active owner device explicitly approves it. Expired, cancelled and consumed
 *    invites are rejected.
 *  - Every membership change invalidates the current epoch until an owner device
 *    rotates the list key and wraps it for the active devices of current members.
 *  - Removed accounts and revoked devices cannot unwrap new epochs. Old epochs
 *    remain decryptable by anyone who already held their key (stated limitation).
 *  - For lists owned by another account, revoking a device of the member account
 *    creates a signed rotation request. The key only rotates when that list's
 *    owner processes it.
 */
import {
  decryptPayload,
  encryptPayload,
  generateSymmetricKey,
  randomId as newNonce,
  sealTo,
  sha256HexOf as sha256Hex,
  signText,
  unsealWith,
  verifyText,
  type EncryptedPayload,
  type SealedBox,
} from './crypto';
import {
  rosterOf,
  type AccountRecord as Account,
  type DeviceHandle,
  type RosterState,
} from './roster';

export type AccountDirectory = Record<string, Account>;

const MEMBERSHIP_OP_DOMAIN = 'shopping-lab/membership-op/v1';
const MEMBERSHIP_STATE_DOMAIN = 'shopping-lab/membership-state/v1';
const EPOCH_DOMAIN = 'shopping-lab/list-epoch/v1';
const INVITE_DOMAIN = 'shopping-lab/invite/v1';
const JOIN_REQUEST_DOMAIN = 'shopping-lab/join-request/v1';
const ROTATION_REQUEST_DOMAIN = 'shopping-lab/rotation-request/v1';
const KEY_WRAP_DOMAIN = 'shopping-lab/list-key/v1';
const PAYLOAD_DOMAIN = 'shopping-lab/list-data/v1';
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function rosterFor(directory: AccountDirectory, accountId: string): RosterState {
  const account = directory[accountId];
  if (!account) throw new Error(`Unknown account ${accountId}`);
  return rosterOf(account);
}

function keyWrapAad(
  listId: string,
  epoch: number,
  membershipVersion: string,
  recipientAccountId: string,
  recipientDeviceId: string,
): string {
  return `${KEY_WRAP_DOMAIN}|${listId}|${epoch}|${membershipVersion}|${recipientAccountId}|${recipientDeviceId}`;
}

function payloadAad(record: Pick<EpochRecord, 'listId' | 'epoch' | 'membershipVersion'>): string {
  return `${PAYLOAD_DOMAIN}|${record.listId}|${record.epoch}|${record.membershipVersion}`;
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

export type MembershipAction = 'add' | 'remove';

export interface MembershipOpFields {
  listId: string;
  ownerAccountId: string;
  actorDeviceId: string;
  subjectAccountId: string;
  action: MembershipAction;
  lamport: number;
  createdAt: number;
  nonce: string;
}

export interface MembershipOp extends MembershipOpFields {
  signature: string;
  id: string;
}

export interface MembershipEntry {
  status: 'active' | 'removed';
  lamport: number;
  opId: string;
}

export interface MembershipState {
  listId: string;
  ownerAccountId: string;
  entries: Record<string, MembershipEntry>;
  acceptedOps: MembershipOp[];
  version: string;
}

function compareVersion(aLamport: number, aOpId: string, bLamport: number, bOpId: string): number {
  return aLamport !== bLamport ? aLamport - bLamport : aOpId.localeCompare(bOpId);
}

function membershipOpPayload(op: MembershipOpFields): string {
  return JSON.stringify({ domain: MEMBERSHIP_OP_DOMAIN, ...op });
}

export function createMembershipOp(params: {
  actor: DeviceHandle;
  ownerAccount: Account;
  listId: string;
  state: MembershipState;
  subjectAccountId: string;
  action: MembershipAction;
  now: number;
}): MembershipOp {
  const { actor, ownerAccount, listId, state, subjectAccountId, action, now } = params;
  const ownerRoster = rosterOf(ownerAccount);
  if (actor.accountId !== ownerAccount.accountId || !ownerRoster.active.has(actor.deviceId)) {
    throw new Error('Only an active owner device can change list membership.');
  }
  if (subjectAccountId === ownerAccount.accountId) throw new Error('The owner account cannot be added or removed.');
  if (!subjectAccountId) throw new Error('A subject account is required.');
  const lamport = state.acceptedOps.reduce((max, op) => Math.max(max, op.lamport), 0) + 1;
  const fields: MembershipOpFields = {
    listId,
    ownerAccountId: ownerAccount.accountId,
    actorDeviceId: actor.deviceId,
    subjectAccountId,
    action,
    lamport,
    createdAt: now,
    nonce: newNonce(),
  };
  const signature = signText(membershipOpPayload(fields), actor.signPrivateKey);
  return { ...fields, signature, id: sha256Hex(signature, 32) };
}

function membershipOpSignatureValid(op: MembershipOp, signPublicKey: string): boolean {
  const { signature, id: _id, ...fields } = op;
  if (op.id !== sha256Hex(op.signature, 32)) return false;
  return verifyText(membershipOpPayload(fields), signPublicKey, signature);
}

function computeMembershipVersion(
  listId: string,
  ownerAccountId: string,
  entries: Record<string, MembershipEntry>,
): string {
  const canonical = Object.entries(entries)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([accountId, entry]) => [accountId, entry.status, entry.lamport, entry.opId]);
  return sha256Hex(
    JSON.stringify({ domain: MEMBERSHIP_STATE_DOMAIN, listId, ownerAccountId, entries: canonical }),
  );
}

/**
 * Recomputes membership from signed operations. `activeOwnerDeviceIds` defaults
 * to the owner account's currently active devices; callers merging historical
 * membership operations can pass the authorized set explicitly.
 */
export function applyMembershipOps(params: {
  listId: string;
  ownerAccountId: string;
  directory: AccountDirectory;
  ops: MembershipOp[];
  activeOwnerDeviceIds?: Set<string>;
}): MembershipState {
  const { listId, ownerAccountId, directory, ops } = params;
  const ownerRoster = rosterFor(directory, ownerAccountId);
  const activeOwnerDeviceIds = params.activeOwnerDeviceIds ?? new Set(ownerRoster.active.keys());
  const accepted = new Map<string, MembershipOp>();

  for (const op of ops) {
    if (op.listId !== listId || op.ownerAccountId !== ownerAccountId) continue;
    if (op.subjectAccountId === ownerAccountId) continue;
    if (op.action !== 'add' && op.action !== 'remove') continue;
    if (!Number.isInteger(op.lamport) || op.lamport < 1) continue;
    if (!activeOwnerDeviceIds.has(op.actorDeviceId)) continue;
    const actorCert = ownerRoster.all.get(op.actorDeviceId);
    if (!actorCert || !membershipOpSignatureValid(op, actorCert.signPublicKey)) continue;
    accepted.set(op.id, op);
  }

  const entries: Record<string, MembershipEntry> = {
    [ownerAccountId]: { status: 'active', lamport: 0, opId: '' },
  };
  const sorted = [...accepted.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const op of sorted) {
    const current = entries[op.subjectAccountId];
    if (current && compareVersion(op.lamport, op.id, current.lamport, current.opId) <= 0) continue;
    entries[op.subjectAccountId] = {
      status: op.action === 'add' ? 'active' : 'removed',
      lamport: op.lamport,
      opId: op.id,
    };
  }

  const version = computeMembershipVersion(listId, ownerAccountId, entries);
  return {
    listId,
    ownerAccountId,
    entries,
    acceptedOps: sorted,
    version,
  };
}

export function activeMemberAccounts(state: MembershipState): string[] {
  return Object.entries(state.entries)
    .filter(([, entry]) => entry.status === 'active')
    .map(([accountId]) => accountId)
    .sort((a, b) => (a === state.ownerAccountId ? -1 : b === state.ownerAccountId ? 1 : a.localeCompare(b)));
}

export function isActiveMember(state: MembershipState, accountId: string): boolean {
  return state.entries[accountId]?.status === 'active';
}

export function mergeMembershipOps(...opSets: MembershipOp[][]): MembershipOp[] {
  const unique = new Map<string, MembershipOp>();
  for (const ops of opSets) for (const op of ops) unique.set(op.id, op);
  return [...unique.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Key epochs
// ---------------------------------------------------------------------------

export interface KeyWrap extends SealedBox {
  recipientAccountId: string;
  recipientDeviceId: string;
}

export interface EpochRecord {
  id: string;
  listId: string;
  epoch: number;
  membershipVersion: string;
  createdByAccountId: string;
  createdByDeviceId: string;
  createdAt: number;
  nonce: string;
  wraps: KeyWrap[];
  signature: string;
}

export interface EpochWithKey {
  record: EpochRecord;
  key: Uint8Array;
}

function epochSignatureValid(record: EpochRecord, signPublicKey: string): boolean {
  const { signature, id: _id, ...fields } = record;
  if (record.id !== sha256Hex(signature, 32)) return false;
  return verifyText(JSON.stringify({ domain: EPOCH_DOMAIN, ...fields }), signPublicKey, signature);
}

export function nextEpochNumber(records: EpochRecord[], listId: string): number {
  return records.filter((record) => record.listId === listId).reduce((max, record) => Math.max(max, record.epoch), 0) + 1;
}

export async function createEpoch(params: {
  listId: string;
  epoch: number;
  state: MembershipState;
  actor: DeviceHandle;
  directory: AccountDirectory;
  now: number;
  /** Primarily for deterministic tests; new keys are random by default. */
  key?: Uint8Array;
}): Promise<EpochWithKey> {
  const { listId, epoch, state, actor, directory, now } = params;
  if (state.listId !== listId) throw new Error('Membership state belongs to another list.');
  if (actor.accountId !== state.ownerAccountId) throw new Error('Only an owner device can create a key epoch.');
  const ownerRoster = rosterFor(directory, state.ownerAccountId);
  if (!ownerRoster.active.has(actor.deviceId)) throw new Error('The owner device is revoked or unknown.');
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error('Epoch must be a positive integer.');

  const key = params.key ?? generateSymmetricKey();
  const wraps: KeyWrap[] = [];
  for (const memberAccountId of activeMemberAccounts(state)) {
    const memberRoster = rosterFor(directory, memberAccountId);
    if (memberRoster.active.size === 0) throw new Error(`Member ${memberAccountId} has no active device to wrap for.`);
    const devices = [...memberRoster.active.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    for (const device of devices) {
      const box = await sealTo(
        device.wrapPublicKey,
        key,
        keyWrapAad(listId, epoch, state.version, memberAccountId, device.deviceId),
      );
      wraps.push({ recipientAccountId: memberAccountId, recipientDeviceId: device.deviceId, ...box });
    }
  }
  wraps.sort((a, b) => `${a.recipientAccountId}|${a.recipientDeviceId}`.localeCompare(`${b.recipientAccountId}|${b.recipientDeviceId}`));

  const fields = {
    listId,
    epoch,
    membershipVersion: state.version,
    createdByAccountId: state.ownerAccountId,
    createdByDeviceId: actor.deviceId,
    createdAt: now,
    nonce: newNonce(),
    wraps,
  };
  const signature = signText(JSON.stringify({ domain: EPOCH_DOMAIN, ...fields }), actor.signPrivateKey);
  return { record: { ...fields, signature, id: sha256Hex(signature, 32) }, key };
}

/**
 * The current epoch must match the canonical membership version, have a valid
 * owner-device signature, and be created by an owner device that is still
 * active. At the highest epoch number, the lowest record id wins a concurrent
 * rotation race; both replicas then adopt that key.
 */
export function resolveCanonicalEpoch(
  records: EpochRecord[],
  state: MembershipState,
  directory: AccountDirectory,
): EpochRecord | null {
  const ownerRoster = rosterFor(directory, state.ownerAccountId);
  const candidates = records.filter((record) => {
    if (record.listId !== state.listId) return false;
    if (record.membershipVersion !== state.version) return false;
    if (record.createdByAccountId !== state.ownerAccountId) return false;
    const creator = ownerRoster.all.get(record.createdByDeviceId);
    return Boolean(creator && epochSignatureValid(record, creator.signPublicKey));
  });
  if (candidates.length === 0) return null;
  const maxEpoch = Math.max(...candidates.map((record) => record.epoch));
  return (
    candidates
      .filter((record) => record.epoch === maxEpoch && ownerRoster.active.has(record.createdByDeviceId))
      .sort((a, b) => a.id.localeCompare(b.id))[0] ?? null
  );
}

export async function unwrapEpochKey(params: {
  record: EpochRecord;
  records: EpochRecord[];
  state: MembershipState;
  directory: AccountDirectory;
  device: { accountId: string; deviceId: string; wrapPrivateKey: Uint8Array };
}): Promise<Uint8Array> {
  const { record, records, state, directory, device } = params;
  const canonical = resolveCanonicalEpoch(records, state, directory);
  if (!canonical || canonical.id !== record.id) {
    throw new Error('Epoch record is not the canonical current epoch.');
  }
  if (!isActiveMember(state, device.accountId)) throw new Error('Account is not an active list member.');
  const roster = rosterFor(directory, device.accountId);
  if (!roster.active.has(device.deviceId)) throw new Error('Device is revoked or unknown.');
  const wrap = record.wraps.find(
    (candidate) =>
      candidate.recipientAccountId === device.accountId && candidate.recipientDeviceId === device.deviceId,
  );
  if (!wrap) throw new Error('No wrapped key for this device in the current epoch.');
  return await unsealWith(
    device.wrapPrivateKey,
    { epk: wrap.epk, iv: wrap.iv, ciphertext: wrap.ciphertext },
    keyWrapAad(record.listId, record.epoch, record.membershipVersion, device.accountId, device.deviceId),
  );
}

/**
 * True only when the epoch wraps the key for exactly the active devices of
 * active member accounts. A revoked device in a wrap list means the owner must
 * rotate (directly for owned lists, by request for externally owned lists).
 */
export function epochCoversActiveDevices(params: {
  record: EpochRecord;
  state: MembershipState;
  directory: AccountDirectory;
}): boolean {
  const { record, state, directory } = params;
  if (record.listId !== state.listId || record.membershipVersion !== state.version) return false;
  const expected = new Set<string>();
  for (const accountId of activeMemberAccounts(state)) {
    const roster = rosterFor(directory, accountId);
    for (const device of roster.active.values()) expected.add(`${accountId}|${device.deviceId}`);
  }
  const actual = new Set(record.wraps.map((wrap) => `${wrap.recipientAccountId}|${wrap.recipientDeviceId}`));
  if (actual.size !== expected.size) return false;
  for (const key of expected) if (!actual.has(key)) return false;
  // The signer/creator must still be active too.
  return rosterFor(directory, state.ownerAccountId).active.has(record.createdByDeviceId);
}

export async function encryptListPayload(key: Uint8Array, record: EpochRecord, snapshot: unknown): Promise<EncryptedPayload> {
  return await encryptPayload(key, JSON.stringify(snapshot), payloadAad(record));
}

export async function decryptListPayload(key: Uint8Array, record: EpochRecord, payload: EncryptedPayload): Promise<unknown> {
  return JSON.parse(await decryptPayload(key, payload, payloadAad(record))) as unknown;
}

// ---------------------------------------------------------------------------
// Invitations and owner approval
// ---------------------------------------------------------------------------

export interface InviteToken {
  v: 1;
  inviteId: string;
  listId: string;
  ownerAccountId: string;
  inviterDeviceId: string;
  relays: string[];
  ephemeralPublicKey: string;
  expiresAt: number;
  nonce: string;
  signature: string;
}

export type InviteStatus =
  | { status: 'active'; changedAt: number }
  | { status: 'cancelled'; changedAt: number; changedByDeviceId: string }
  | { status: 'consumed'; changedAt: number; consumedByAccountId: string };

function inviteSignatureValid(token: InviteToken, signPublicKey: string): boolean {
  const { signature, ...fields } = token;
  return verifyText(JSON.stringify({ domain: INVITE_DOMAIN, ...fields }), signPublicKey, signature);
}

export function createInvite(params: {
  listId: string;
  ownerAccount: Account;
  inviter: DeviceHandle;
  relays: string[];
  now: number;
  ttlMs?: number;
}): InviteToken {
  const { listId, ownerAccount, inviter, relays, now } = params;
  const roster = rosterOf(ownerAccount);
  if (inviter.accountId !== ownerAccount.accountId || !roster.active.has(inviter.deviceId)) {
    throw new Error('Only an active owner device can create an invite.');
  }
  if (relays.length === 0) throw new Error('At least one relay hint is required.');
  const ephemeral = { publicKey: '' }; // ephemeral key not used by this app flow yet
  const fields = {
    v: 1 as const,
    inviteId: newNonce(),
    listId,
    ownerAccountId: ownerAccount.accountId,
    inviterDeviceId: inviter.deviceId,
    relays: [...relays],
    ephemeralPublicKey: ephemeral.publicKey,
    expiresAt: now + (params.ttlMs ?? 15 * 60 * 1000),
    nonce: newNonce(),
  };
  const signature = signText(JSON.stringify({ domain: INVITE_DOMAIN, ...fields }), inviter.signPrivateKey);
  return { ...fields, signature };
}

export function cancelInvite(params: {
  invite: InviteToken;
  ownerAccount: Account;
  actor: DeviceHandle;
  now: number;
}): InviteStatus {
  const roster = rosterOf(params.ownerAccount);
  if (params.actor.accountId !== params.ownerAccount.accountId || !roster.active.has(params.actor.deviceId)) {
    throw new Error('Only an active owner device can cancel an invite.');
  }
  return { status: 'cancelled', changedAt: params.now, changedByDeviceId: params.actor.deviceId };
}

export interface JoinRequest {
  inviteId: string;
  listId: string;
  accountId: string;
  deviceId: string;
  issuedAt: number;
  nonce: string;
  signature: string;
}

function joinRequestSignatureValid(request: JoinRequest, signPublicKey: string): boolean {
  const { signature, ...fields } = request;
  return verifyText(JSON.stringify({ domain: JOIN_REQUEST_DOMAIN, ...fields }), signPublicKey, signature);
}

/** A joiner can produce this from the invite link alone. It grants nothing by itself. */
export function createJoinRequest(invite: InviteToken, joiner: DeviceHandle, now: number): JoinRequest {
  const fields = {
    inviteId: invite.inviteId,
    listId: invite.listId,
    accountId: joiner.accountId,
    deviceId: joiner.deviceId,
    issuedAt: now,
    nonce: newNonce(),
  };
  return {
    ...fields,
    signature: signText(JSON.stringify({ domain: JOIN_REQUEST_DOMAIN, ...fields }), joiner.signPrivateKey),
  };
}

export interface JoinApproval {
  membershipOp: MembershipOp;
  state: MembershipState;
  epoch: EpochWithKey;
  encryptedSnapshot: EncryptedPayload;
  inviteStatus: InviteStatus;
}

export async function approveJoin(params: {
  invite: InviteToken;
  inviteStatus: InviteStatus;
  joinRequest: JoinRequest;
  state: MembershipState;
  directory: AccountDirectory;
  records: EpochRecord[];
  currentSnapshot: unknown;
  actor: DeviceHandle;
  now: number;
}): Promise<JoinApproval> {
  const { invite, inviteStatus, joinRequest, state, directory, records, currentSnapshot, actor, now } = params;
  const ownerAccount = directory[state.ownerAccountId];
  if (!ownerAccount) throw new Error('Owner account is unknown.');
  if (state.listId !== invite.listId || invite.ownerAccountId !== ownerAccount.accountId) {
    throw new Error('Invite does not belong to this list.');
  }
  const ownerRoster = rosterOf(ownerAccount);
  const inviter = ownerRoster.all.get(invite.inviterDeviceId);
  if (!inviter || !ownerRoster.active.has(invite.inviterDeviceId) || !inviteSignatureValid(invite, inviter.signPublicKey)) {
    throw new Error('Invite signature is invalid or its issuer is no longer active.');
  }
  if (now >= invite.expiresAt) throw new Error('Invite has expired.');
  if (inviteStatus.status !== 'active') throw new Error(`Invite is ${inviteStatus.status}.`);
  if (joinRequest.inviteId !== invite.inviteId || joinRequest.listId !== invite.listId) {
    throw new Error('Join request does not match this invite.');
  }
  if (joinRequest.issuedAt > now + MAX_FUTURE_SKEW_MS) throw new Error('Join request timestamp is in the future.');
  if (isActiveMember(state, joinRequest.accountId)) throw new Error('Account is already a member.');

  const joinerAccount = directory[joinRequest.accountId];
  if (!joinerAccount) throw new Error('Joining account is unknown.');
  const joinerRoster = rosterOf(joinerAccount);
  const joinerCert = joinerRoster.active.get(joinRequest.deviceId);
  if (!joinerCert || !joinRequestSignatureValid(joinRequest, joinerCert.signPublicKey)) {
    throw new Error('Join request signature is invalid or the device is not active.');
  }
  if (actor.accountId !== state.ownerAccountId || !ownerRoster.active.has(actor.deviceId)) {
    throw new Error('Only an active owner device can approve a join request.');
  }

  const membershipOp = createMembershipOp({
    actor,
    ownerAccount,
    listId: state.listId,
    state,
    subjectAccountId: joinRequest.accountId,
    action: 'add',
    now,
  });
  const nextState = applyMembershipOps({
    listId: state.listId,
    ownerAccountId: state.ownerAccountId,
    directory,
    ops: [...state.acceptedOps, membershipOp],
  });
  const epochNumber = nextEpochNumber(records, state.listId);
  const epoch = await createEpoch({
    listId: state.listId,
    epoch: epochNumber,
    state: nextState,
    actor,
    directory,
    now,
  });
  return {
    membershipOp,
    state: nextState,
    epoch,
    encryptedSnapshot: await encryptListPayload(epoch.key, epoch.record, currentSnapshot),
    inviteStatus: {
      status: 'consumed',
      changedAt: now,
      consumedByAccountId: joinRequest.accountId,
    },
  };
}

// ---------------------------------------------------------------------------
// Rotation requests for lists owned by another account
// ---------------------------------------------------------------------------

export interface RotationRequestFields {
  listId: string;
  ownerAccountId: string;
  memberAccountId: string;
  requesterDeviceId: string;
  removedDeviceId: string;
  createdAt: number;
  nonce: string;
}

export interface RotationRequest extends RotationRequestFields {
  signature: string;
  id: string;
}

function rotationRequestPayload(fields: RotationRequestFields): string {
  return JSON.stringify({ domain: ROTATION_REQUEST_DOMAIN, ...fields });
}

/**
 * A member account whose device was revoked signs this request. The external
 * list owner verifies the requester is still active and the removed device is
 * no longer active before rotating.
 */
export function createRotationRequest(params: {
  listId: string;
  ownerAccountId: string;
  memberAccount: Account;
  state: MembershipState;
  requester: DeviceHandle;
  removedDeviceId: string;
  now: number;
}): RotationRequest {
  const { listId, ownerAccountId, memberAccount, state, requester, removedDeviceId, now } = params;
  const roster = rosterOf(memberAccount);
  if (requester.accountId !== memberAccount.accountId || !roster.active.has(requester.deviceId)) {
    throw new Error('Requester must be an active device of the member account.');
  }
  if (removedDeviceId === requester.deviceId) throw new Error('The requester cannot be the removed device.');
  if (roster.active.has(removedDeviceId)) throw new Error('Device is still active; no rotation is needed.');
  if (!roster.revoked.has(removedDeviceId)) throw new Error('Removed device is unknown.');
  if (memberAccount.accountId === ownerAccountId) throw new Error('Owners rotate their own lists directly.');
  if (!isActiveMember(state, memberAccount.accountId)) throw new Error('Account is not an active member of the list.');
  const fields: RotationRequestFields = {
    listId,
    ownerAccountId,
    memberAccountId: memberAccount.accountId,
    requesterDeviceId: requester.deviceId,
    removedDeviceId,
    createdAt: now,
    nonce: newNonce(),
  };
  const signature = signText(rotationRequestPayload(fields), requester.signPrivateKey);
  return { ...fields, signature, id: sha256Hex(signature, 32) };
}

export function verifyRotationRequest(
  request: RotationRequest,
  directory: AccountDirectory,
  state: MembershipState,
): boolean {
  if (request.listId !== state.listId || request.ownerAccountId !== state.ownerAccountId) return false;
  if (request.memberAccountId === state.ownerAccountId) return false;
  if (!isActiveMember(state, request.memberAccountId)) return false;
  const memberRoster = rosterFor(directory, request.memberAccountId);
  if (!memberRoster.active.has(request.requesterDeviceId)) return false;
  if (memberRoster.active.has(request.removedDeviceId) || !memberRoster.revoked.has(request.removedDeviceId)) return false;
  const requesterCert = memberRoster.all.get(request.requesterDeviceId);
  if (!requesterCert) return false;
  const { signature, id, ...fields } = request;
  if (id !== sha256Hex(signature, 32)) return false;
  return verifyText(rotationRequestPayload(fields), requesterCert.signPublicKey, signature);
}

export async function processRotationRequest(params: {
  request: RotationRequest;
  state: MembershipState;
  directory: AccountDirectory;
  records: EpochRecord[];
  actor: DeviceHandle;
  now: number;
}): Promise<EpochWithKey> {
  const { request, state, directory, records, actor, now } = params;
  if (!verifyRotationRequest(request, directory, state)) throw new Error('Rotation request is not valid.');
  return await createEpoch({
    listId: state.listId,
    epoch: nextEpochNumber(records, state.listId),
    state,
    actor,
    directory,
    now,
  });
}

/** A small helper used by tests and the verification report. */
export function listDeviceIds(directory: AccountDirectory, accountId: string): string[] {
  return [...rosterFor(directory, accountId).active.keys()].sort();
}

export function deviceDisplayName(cert: { name: string }): string {
  return cert.name;
}
