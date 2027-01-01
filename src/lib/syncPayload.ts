import { getSyncPayload, listMemberships, mergeSyncPayload, upsertMembership, type AppDatabase, type MembershipDoc } from './appDb';
import { recordTombstoneAck } from './compaction';
import { loadHeartbeats, loadStoredAccount, mergeIncomingAccountState, recordLocalSync, isThisDeviceRevoked, type StoredAccount } from './accountStore';
import { hexToBytes, sha256HexOf, signText, verifyText } from './protocol/crypto';
import { rosterOf } from './protocol/roster';
import type { SyncWirePayload } from './appSync';

export interface LocalIdentity {
  accountId: string;
  deviceId: string;
  deviceName: string;
}

export interface BuildSyncPayloadOptions {
  listId?: string;
  includeMemberships?: boolean;
  includeListMeta?: boolean;
  includeTombstoneAcks?: boolean;
}

function getSignPublicKey(account: StoredAccount | null): string {
  if (!account) return '';
  try {
    return rosterOf(account.account).active.get(account.device.deviceId)?.signPublicKey ?? '';
  } catch {
    return '';
  }
}

function signPayloadBody<T extends Record<string, unknown>>(body: T, account: StoredAccount | null): T & { signPublicKey: string; signature: string } {
  const signPublicKey = getSignPublicKey(account);
  let signature = '';
  try {
    if (account?.device?.signPrivateKey) {
      signature = signText(sha256HexOf(JSON.stringify(body)), hexToBytes(account.device.signPrivateKey));
    }
  } catch {
    signature = '';
  }
  return { ...body, signPublicKey, signature };
}

export async function buildSyncPayload(
  db: AppDatabase,
  profile: LocalIdentity,
  options: BuildSyncPayloadOptions = {},
): Promise<SyncWirePayload> {
  const payload = await getSyncPayload(db);
  const account = loadStoredAccount();
  const memberships = options.includeMemberships || options.listId
    ? (options.listId ? await listMemberships(db, options.listId) : [])
    : undefined;
  const listMeta = options.includeListMeta && options.listId
    ? await db.list_meta.findOne(options.listId).exec().then((doc) => (doc ? [doc.toJSON()] : undefined))
    : undefined;

  const body: Record<string, unknown> = {
    kind: 'sync',
    lists: options.listId ? payload.lists.filter((l) => l.id === options.listId) : payload.lists,
    items: options.listId ? payload.items.filter((i) => i.listId === options.listId) : payload.items,
    accountOps: account?.account.ops ?? [],
    heartbeats: loadHeartbeats(),
    sentAt: Date.now(),
    deviceId: profile.deviceId,
    accountId: profile.accountId,
  };
  if (options.listId) body.listId = options.listId;
  if (memberships) body.memberships = memberships;
  if (listMeta) body.listMeta = listMeta;
  // Include tombstone sync metadata so delete/ack/compaction state converges across devices.
  body.purgedIds = payload.purgedIds ?? [];
  if (options.includeTombstoneAcks !== false) body.tombstoneAcks = payload.tombstoneAcks ?? [];

  return signPayloadBody(body, account) as unknown as SyncWirePayload;
}

export function verifySyncPayloadSignature(payload: SyncWirePayload): boolean {
  if (!payload.signature || !payload.signPublicKey || payload.signPublicKey.length <= 10) return true;
  try {
    const { signature, signPublicKey, ...body } = payload as any;
    return verifyText(sha256HexOf(JSON.stringify(body)), signPublicKey, signature);
  } catch {
    return false;
  }
}

export interface ApplySyncPayloadOptions {
  /** When true, removed memberships cause local list/item rows to be deleted. */
  enforceMembershipRemovals?: boolean;
  /** When true, record tombstone acks from payload. */
  applyTombstoneAcks?: boolean;
}

export interface ApplySyncPayloadResult {
  mergedAccount: StoredAccount | null;
  revoked: boolean;
  blockedListIds: string[];
}

export async function applySyncPayload(
  db: AppDatabase,
  payload: SyncWirePayload,
  local: LocalIdentity,
  options: ApplySyncPayloadOptions = {},
): Promise<ApplySyncPayloadResult> {
  const memberships = (payload.memberships ?? []) as MembershipDoc[];
  const blockedListIds = new Set<string>(
    memberships
      .filter((m: any) => m.accountId === local.accountId && m.status === 'removed')
      .map((m: any) => String(m.listId)),
  );

  const lists = ((payload.lists ?? []) as any[]).filter((l: any) => !blockedListIds.has(l.id));
  const items = ((payload.items ?? []) as any[]).filter((i: any) => !blockedListIds.has(i.listId));

  await mergeSyncPayload(
    db,
    {
      lists,
      items,
      purgedIds: ((payload as any).purgedIds ?? []) as string[],
      tombstoneAcks: ((payload as any).tombstoneAcks ?? []) as any[],
    },
    { accountId: local.accountId, deviceId: local.deviceId },
  );

  for (const m of memberships) {
    try { await upsertMembership(db, m); } catch {}
  }

  if (payload.listMeta) {
    for (const meta of payload.listMeta as any[]) {
      try {
        const existing = await db.list_meta.findOne(meta.id).exec();
        if (existing) await existing.patch(meta);
        else await db.list_meta.insert(meta);
      } catch {}
    }
  }

  if (options.applyTombstoneAcks) {
    for (const ack of ((payload as any).tombstoneAcks ?? []) as any[]) {
      try {
        await recordTombstoneAck(
          db,
          String(ack.tombstoneId ?? ack.id ?? ''),
          String(ack.listId ?? ''),
          String(ack.accountId ?? ''),
          String(ack.deviceId ?? ''),
          typeof ack.ackedAt === 'number' ? ack.ackedAt : Date.now(),
        );
      } catch {}
    }
  }

  if (options.enforceMembershipRemovals) {
    for (const listId of blockedListIds) {
      try {
        const l = await db.lists.findOne(listId).exec();
        if (l) await l.remove();
        const its = await db.items.find({ selector: { listId } }).exec();
        for (const it of its) await it.remove();
      } catch {}
    }
  }

  let mergedAccount: StoredAccount | null = null;
  try {
    mergedAccount = mergeIncomingAccountState({ ops: (payload.accountOps ?? []) as any, heartbeats: (payload.heartbeats ?? []) as any });
  } catch {
    mergedAccount = loadStoredAccount();
  }

  const revoked = mergedAccount ? isThisDeviceRevoked(mergedAccount) : false;

  if (mergedAccount && !revoked) {
    try {
      const listsNow = await getSyncPayload(db);
      const perList: Record<string, number> = {};
      for (const l of listsNow.lists) perList[l.id] = l.updatedAt;
      recordLocalSync(mergedAccount, perList);
    } catch {}
  }

  return { mergedAccount, revoked, blockedListIds: [...blockedListIds] };
}
