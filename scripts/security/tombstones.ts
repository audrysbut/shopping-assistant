/**
 * Executable 30-day tombstone cleanup model.
 *
 * A tombstone is purged only when it is at least 30 days old AND every active
 * device of every current member that existed when the deletion happened has
 * signed an acknowledgement. Devices added later get their baseline from a
 * snapshot and do not block cleanup. Removed accounts and revoked devices do
 * not block cleanup and can never contribute new edits again.
 */
import { signText, verifyText } from './crypto';
import type { AccountDirectory, MembershipState } from './lists';
import { activeMemberAccounts, rosterFor } from './lists';
import type { DeviceHandle } from './deviceRoster';

const ACK_DOMAIN = 'shopping-lab/tombstone-ack/v1';
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface Tombstone {
  id: string;
  listId: string;
  deletedAt: number;
  deletedByDeviceId: string;
}

export interface TombstoneAckFields {
  tombstoneId: string;
  accountId: string;
  deviceId: string;
  ackedAt: number;
}

export interface TombstoneAck extends TombstoneAckFields {
  signature: string;
}

export function signTombstoneAck(device: DeviceHandle, tombstoneId: string, now: number): TombstoneAck {
  const fields: TombstoneAckFields = {
    tombstoneId,
    accountId: device.accountId,
    deviceId: device.deviceId,
    ackedAt: now,
  };
  return {
    ...fields,
    signature: signText(JSON.stringify({ domain: ACK_DOMAIN, ...fields }), device.signPrivateKey),
  };
}

export function verifyTombstoneAck(ack: TombstoneAck, directory: AccountDirectory): boolean {
  const account = directory[ack.accountId];
  if (!account) return false;
  const roster = rosterFor(directory, ack.accountId);
  const cert = roster.all.get(ack.deviceId);
  if (!cert) return false;
  if (!Number.isFinite(ack.ackedAt)) return false;
  const { signature, ...fields } = ack;
  return verifyText(JSON.stringify({ domain: ACK_DOMAIN, ...fields }), cert.signPublicKey, signature);
}

export interface TombstoneRetention {
  reason: 'minimum-age' | 'unacknowledged';
  blockers: string[];
}

export interface TombstoneGcResult {
  purge: string[];
  retain: Record<string, TombstoneRetention>;
  remaining: Tombstone[];
}

export function evaluateTombstoneGc(params: {
  tombstones: Tombstone[];
  now: number;
  directory: AccountDirectory;
  state: MembershipState;
  acks: TombstoneAck[];
  retentionMs?: number;
}): TombstoneGcResult {
  const { tombstones, now, directory, state, acks } = params;
  const retentionMs = params.retentionMs ?? TOMBSTONE_RETENTION_MS;
  const purge: string[] = [];
  const retain: Record<string, TombstoneRetention> = {};

  const validAckKeys = new Set<string>();
  for (const ack of acks) {
    if (!verifyTombstoneAck(ack, directory)) continue;
    const roster = rosterFor(directory, ack.accountId);
    if (!roster.active.has(ack.deviceId)) continue;
    validAckKeys.add(`${ack.tombstoneId}|${ack.accountId}|${ack.deviceId}`);
  }

  for (const tombstone of tombstones) {
    if (tombstone.listId !== state.listId) {
      retain[tombstone.id] = { reason: 'unacknowledged', blockers: ['different-list'] };
      continue;
    }
    if (now - tombstone.deletedAt < retentionMs) {
      retain[tombstone.id] = { reason: 'minimum-age', blockers: [] };
      continue;
    }
    const blockers: string[] = [];
    for (const accountId of activeMemberAccounts(state)) {
      const roster = rosterFor(directory, accountId);
      for (const device of roster.active.values()) {
        // A device paired after the deletion starts from a snapshot and does not
        // need to acknowledge historical tombstones.
        if (device.addedAt > tombstone.deletedAt) continue;
        const key = `${tombstone.id}|${accountId}|${device.deviceId}`;
        if (!validAckKeys.has(key)) blockers.push(device.deviceId);
      }
    }
    if (blockers.length > 0) {
      retain[tombstone.id] = { reason: 'unacknowledged', blockers: blockers.sort() };
    } else {
      purge.push(tombstone.id);
    }
  }

  const purgeSet = new Set(purge);
  return {
    purge: purge.sort(),
    retain,
    remaining: tombstones.filter((tombstone) => !purgeSet.has(tombstone.id)),
  };
}
