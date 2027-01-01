import { createRxDatabase, type RxCollection, type RxDatabase } from 'rxdb';
import { getRxStorageDexie } from 'rxdb/plugins/storage-dexie';

export interface ProfileDoc {
  id: 'local';
  accountId: string;
  deviceId: string;
  deviceName: string;
  createdAt: number;
  recoveryPhraseHash: string;
}

export interface ListDoc {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
  archived: boolean;
}

export interface ItemDoc {
  id: string;
  listId: string;
  name: string;
  quantity: string;
  note: string;
  checked: boolean;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
  deleted: boolean;
  deletedAt: number | null;
}

export interface ListMetaDoc {
  id: string; // listId
  ownerAccountId: string;
  currentEpoch: number;
  pendingRotation: boolean;
  updatedAt: number;
}

export interface MembershipDoc {
  id: string; // `${listId}:${accountId}`
  listId: string;
  accountId: string;
  status: 'active' | 'removed';
  role: 'owner' | 'member';
  updatedAt: number;
}

export interface TombstoneAckDoc {
  id: string; // `${tombstoneId}:${deviceId}`
  tombstoneId: string;
  listId: string;
  accountId: string;
  deviceId: string;
  ackedAt: number;
}

export interface InviteDoc {
  id: string;
  listId: string;
  ownerAccountId: string;
  status: 'active' | 'consumed' | 'cancelled' | 'expired';
  createdAt: number;
  expiresAt: number;
  token: string;
}

interface Collections {
  profile: RxCollection<ProfileDoc>;
  lists: RxCollection<ListDoc>;
  items: RxCollection<ItemDoc>;
  list_meta: RxCollection<ListMetaDoc>;
  memberships: RxCollection<MembershipDoc>;
  tombstone_acks: RxCollection<TombstoneAckDoc>;
  invites: RxCollection<InviteDoc>;
}

export type AppDatabase = RxDatabase<Collections>;

const profileSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 10 },
    accountId: { type: 'string', maxLength: 64 },
    deviceId: { type: 'string', maxLength: 64 },
    deviceName: { type: 'string', maxLength: 80 },
    createdAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    recoveryPhraseHash: { type: 'string', maxLength: 128 },
  },
  required: ['id', 'accountId', 'deviceId', 'deviceName', 'createdAt', 'recoveryPhraseHash'],
} as const;

const listSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    name: { type: 'string', maxLength: 120 },
    createdAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    updatedAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    updatedBy: { type: 'string', maxLength: 64 },
    archived: { type: 'boolean' },
  },
  required: ['id', 'name', 'createdAt', 'updatedAt', 'updatedBy', 'archived'],
  indexes: ['updatedAt'],
} as const;

const itemSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    listId: { type: 'string', maxLength: 64 },
    name: { type: 'string', maxLength: 200 },
    quantity: { type: 'string', maxLength: 40 },
    note: { type: 'string', maxLength: 400 },
    checked: { type: 'boolean' },
    createdAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    updatedAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    updatedBy: { type: 'string', maxLength: 64 },
    deleted: { type: 'boolean' },
    deletedAt: { type: ['number', 'null'], minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
  },
  required: ['id', 'listId', 'name', 'quantity', 'note', 'checked', 'createdAt', 'updatedAt', 'updatedBy', 'deleted'],
  indexes: ['listId', 'updatedAt'],
} as const;

const listMetaSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    ownerAccountId: { type: 'string', maxLength: 64 },
    currentEpoch: { type: 'number', minimum: 0, maximum: 999999, multipleOf: 1 },
    pendingRotation: { type: 'boolean' },
    updatedAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
  },
  required: ['id', 'ownerAccountId', 'currentEpoch', 'pendingRotation', 'updatedAt'],
} as const;

const membershipSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 160 },
    listId: { type: 'string', maxLength: 64 },
    accountId: { type: 'string', maxLength: 64 },
    status: { type: 'string', maxLength: 20 },
    role: { type: 'string', maxLength: 20 },
    updatedAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
  },
  required: ['id', 'listId', 'accountId', 'status', 'role', 'updatedAt'],
  indexes: ['listId'],
} as const;

const tombstoneAckSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 200 },
    tombstoneId: { type: 'string', maxLength: 64 },
    listId: { type: 'string', maxLength: 64 },
    accountId: { type: 'string', maxLength: 64 },
    deviceId: { type: 'string', maxLength: 64 },
    ackedAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
  },
  required: ['id', 'tombstoneId', 'listId', 'accountId', 'deviceId', 'ackedAt'],
  indexes: ['tombstoneId', 'listId'],
} as const;

const inviteSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    listId: { type: 'string', maxLength: 64 },
    ownerAccountId: { type: 'string', maxLength: 64 },
    status: { type: 'string', maxLength: 20 },
    createdAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    expiresAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    token: { type: 'string', maxLength: 4000 },
  },
  required: ['id', 'listId', 'ownerAccountId', 'status', 'createdAt', 'expiresAt', 'token'],
  indexes: ['listId'],
} as const;

const globalCache = globalThis as typeof globalThis & { __shoppingAppDb?: Promise<AppDatabase> };

export function getAppDb(): Promise<AppDatabase> {
  if (!globalCache.__shoppingAppDb) {
    globalCache.__shoppingAppDb = createAppDb().catch((error) => {
      globalCache.__shoppingAppDb = undefined;
      throw error;
    });
  }
  return globalCache.__shoppingAppDb;
}

async function createAppDb(): Promise<AppDatabase> {
  const db = await createRxDatabase<Collections>({
    name: 'shopping_assistant_v1',
    storage: getRxStorageDexie(),
    multiInstance: true,
    eventReduce: true,
  });
  await db.addCollections({
    profile: { schema: profileSchema },
    lists: { schema: listSchema },
    items: { schema: itemSchema },
    list_meta: { schema: listMetaSchema },
    memberships: { schema: membershipSchema },
    tombstone_acks: { schema: tombstoneAckSchema },
    invites: { schema: inviteSchema },
  });
  return db;
}

export async function getProfile(db: AppDatabase): Promise<ProfileDoc | null> {
  const doc = await db.profile.findOne('local').exec();
  return doc ? (doc.toJSON() as ProfileDoc) : null;
}

export async function saveProfile(db: AppDatabase, profile: ProfileDoc): Promise<void> {
  const existing = await db.profile.findOne('local').exec();
  if (existing) await existing.patch(profile);
  else await db.profile.insert(profile);
}

export function newId(prefix = ''): string {
  const id = crypto.randomUUID();
  return prefix ? `${prefix}_${id}` : id;
}

export async function listLists(db: AppDatabase): Promise<ListDoc[]> {
  const docs = await db.lists.find({ sort: [{ updatedAt: 'desc' }] }).exec();
  return docs.map((doc) => doc.toJSON() as ListDoc).filter((list) => !list.archived);
}

export async function listItems(db: AppDatabase, listId: string): Promise<ItemDoc[]> {
  const purged = getPurgedIds();
  const docs = await db.items.find({ selector: { listId }, sort: [{ createdAt: 'asc' }] }).exec();
  return docs.map((doc) => doc.toJSON() as ItemDoc).filter((item) => !item.deleted && !purged.has(item.id));
}

export async function createList(db: AppDatabase, name: string, deviceId: string): Promise<ListDoc> {
  const now = Date.now();
  const doc: ListDoc = {
    id: newId('list'),
    name: name.trim() || 'Untitled list',
    createdAt: now,
    updatedAt: now,
    updatedBy: deviceId,
    archived: false,
  };
  await db.lists.insert(doc);
  return doc;
}

export async function renameList(db: AppDatabase, listId: string, name: string, deviceId: string): Promise<void> {
  const doc = await db.lists.findOne(listId).exec();
  if (!doc) return;
  await doc.patch({ name: name.trim() || 'Untitled list', updatedAt: Date.now(), updatedBy: deviceId });
}

export async function archiveList(db: AppDatabase, listId: string, deviceId: string): Promise<void> {
  const doc = await db.lists.findOne(listId).exec();
  if (!doc) return;
  await doc.patch({ archived: true, updatedAt: Date.now(), updatedBy: deviceId });
}

export async function createItem(
  db: AppDatabase,
  input: { listId: string; name: string; quantity?: string; note?: string; deviceId: string },
): Promise<ItemDoc> {
  const now = Date.now();
  const doc: ItemDoc = {
    id: newId('item'),
    listId: input.listId,
    name: input.name.trim(),
    quantity: (input.quantity ?? '').trim(),
    note: (input.note ?? '').trim(),
    checked: false,
    createdAt: now,
    updatedAt: now,
    updatedBy: input.deviceId,
    deleted: false,
    deletedAt: null,
  };
  await db.items.insert(doc);
  return doc;
}

export async function patchItem(
  db: AppDatabase,
  itemId: string,
  patch: Partial<Pick<ItemDoc, 'name' | 'quantity' | 'note' | 'checked'>>,
  deviceId: string,
): Promise<void> {
  const doc = await db.items.findOne(itemId).exec();
  if (!doc) return;
  const next: Record<string, unknown> = { updatedAt: Date.now(), updatedBy: deviceId };
  if (patch.name !== undefined) next.name = patch.name.trim();
  if (patch.quantity !== undefined) next.quantity = patch.quantity.trim();
  if (patch.note !== undefined) next.note = patch.note.trim();
  if (patch.checked !== undefined) next.checked = patch.checked;
  await doc.patch(next);
}

export async function deleteItem(db: AppDatabase, itemId: string, deviceId: string, accountId = ''): Promise<void> {
  const doc = await db.items.findOne(itemId).exec();
  if (!doc) return;
  const now = Date.now();
  await doc.patch({ deleted: true, deletedAt: now, updatedAt: now, updatedBy: deviceId });
  const item = doc.toJSON() as ItemDoc;
  const ackId = `${itemId}:${deviceId}`;
  const ack = await db.tombstone_acks.findOne(ackId).exec();
  if (!ack) await db.tombstone_acks.insert({ id: ackId, tombstoneId: itemId, listId: item.listId, accountId, deviceId, ackedAt: now }).catch(() => {});
}

export function subscribeLists(db: AppDatabase, cb: (lists: ListDoc[]) => void): () => void {
  const sub = db.lists.find({ sort: [{ updatedAt: 'desc' }] }).$.subscribe((docs) => {
    cb(docs.map((doc) => doc.toJSON() as ListDoc).filter((list) => !list.archived));
  });
  return () => sub.unsubscribe();
}

export function subscribeItems(db: AppDatabase, listId: string, cb: (items: ItemDoc[]) => void): () => void {
  const sub = db.items.find({ selector: { listId }, sort: [{ createdAt: 'asc' }] }).$.subscribe((docs) => {
    const purged = getPurgedIds();
    cb(docs.map((doc) => doc.toJSON() as ItemDoc).filter((item) => !item.deleted && !purged.has(item.id)));
  });
  return () => sub.unsubscribe();
}

export interface BackupPayload {
  format: 'shopping-assistant-backup';
  version: 1;
  exportedAt: string;
  profile: ProfileDoc | null;
  lists: ListDoc[];
  items: ItemDoc[];
  accountState?: unknown;
}

export async function exportBackup(db: AppDatabase): Promise<BackupPayload> {
  const [profile, lists, items] = await Promise.all([
    getProfile(db),
    db.lists.find().exec().then((docs) => docs.map((d) => d.toJSON() as ListDoc)),
    db.items.find().exec().then((docs) => docs.map((d) => d.toJSON() as ItemDoc)),
  ]);
  return { format: 'shopping-assistant-backup', version: 1, exportedAt: new Date().toISOString(), profile, lists, items };
}

export async function importBackup(
  db: AppDatabase,
  backup: BackupPayload,
): Promise<void> {
  if (backup.format !== 'shopping-assistant-backup' || backup.version !== 1) {
    throw new Error('Unsupported backup format.');
  }
  const existingLists = await db.lists.find().exec();
  const existingItems = await db.items.find().exec();
  const existingProfile = await db.profile.find().exec();
  await Promise.all(existingItems.map((doc) => doc.remove()));
  await Promise.all(existingLists.map((doc) => doc.remove()));
  await Promise.all(existingProfile.map((doc) => doc.remove()));
  if (backup.profile) await db.profile.insert(backup.profile);
  if (backup.lists.length > 0) await db.lists.bulkInsert(backup.lists);
  if (backup.items.length > 0) await db.items.bulkInsert(backup.items);
}

export interface SyncPayload {
  lists: ListDoc[];
  items: ItemDoc[];
  purgedIds?: string[];
  tombstoneAcks?: TombstoneAckDoc[];
}

const PURGED_KEY = 'shopping-purged-tombstones-v1';
function getPurgedIds(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(PURGED_KEY) || '[]')); } catch { return new Set(); }
}
export function markPurged(id: string) {
  const ids = getPurgedIds(); ids.add(id); localStorage.setItem(PURGED_KEY, JSON.stringify([...ids]));
}
export function isPurged(id: string) { return getPurgedIds().has(id); }

export async function mergeSyncPayload(db: AppDatabase, payload: SyncPayload, local?: { accountId: string; deviceId: string }): Promise<void> {
  const purged = getPurgedIds();
  for (const id of payload.purgedIds ?? []) { purged.add(id); markPurged(id); }
  for (const ack of payload.tombstoneAcks ?? []) {
    const existing = await db.tombstone_acks.findOne(ack.id).exec();
    if (!existing) await db.tombstone_acks.insert(ack).catch(() => {});
  }
  for (const list of payload.lists) {
    if (purged.has(list.id)) continue;
    const existing = await db.lists.findOne(list.id).exec();
    if (!existing) { await db.lists.insert(list).catch(() => {}); continue; }
    const cur = existing.toJSON() as ListDoc;
    if (list.updatedAt > cur.updatedAt) await existing.patch(list);
  }
  for (const item of payload.items) {
    if (purged.has(item.id)) continue;
    const existing = await db.items.findOne(item.id).exec();
    if (!existing) { await db.items.insert(item).catch(() => {}); }
    else {
      const cur = existing.toJSON() as ItemDoc;
      if (item.updatedAt > cur.updatedAt) await existing.patch(item).catch(() => {});
    }
    if (item.deleted && local) {
      const ackId = `${item.id}:${local.deviceId}`;
      const ack = await db.tombstone_acks.findOne(ackId).exec();
      if (!ack) await db.tombstone_acks.insert({ id: ackId, tombstoneId: item.id, listId: item.listId, accountId: local.accountId, deviceId: local.deviceId, ackedAt: Date.now() }).catch(() => {});
    }
  }
}

export async function getSyncPayload(db: AppDatabase): Promise<SyncPayload> {
  const [lists, items, acks] = await Promise.all([
    db.lists.find().exec().then((docs) => docs.map((d) => d.toJSON() as ListDoc)),
    db.items.find().exec().then((docs) => docs.map((d) => d.toJSON() as ItemDoc)),
    db.tombstone_acks.find().exec().then((docs) => docs.map((d) => d.toJSON() as TombstoneAckDoc)),
  ]);
  return { lists, items, purgedIds: [...getPurgedIds()], tombstoneAcks: acks };
}

export async function ensureListMeta(db: AppDatabase, listId: string, ownerAccountId: string): Promise<ListMetaDoc> {
  const existing = await db.list_meta.findOne(listId).exec();
  if (existing) return existing.toJSON() as ListMetaDoc;
  const doc: ListMetaDoc = { id: listId, ownerAccountId, currentEpoch: 1, pendingRotation: false, updatedAt: Date.now() };
  await db.list_meta.insert(doc).catch(() => {});
  const created = await db.list_meta.findOne(listId).exec();
  return (created?.toJSON() as ListMetaDoc) ?? doc;
}

export async function ensureOwnerMembership(db: AppDatabase, listId: string, ownerAccountId: string): Promise<void> {
  const id = `${listId}:${ownerAccountId}`;
  const existing = await db.memberships.findOne(id).exec();
  if (existing) return;
  await db.memberships.insert({ id, listId, accountId: ownerAccountId, status: 'active', role: 'owner', updatedAt: Date.now() }).catch(() => {});
}

export async function listMemberships(db: AppDatabase, listId: string): Promise<MembershipDoc[]> {
  const docs = await db.memberships.find({ selector: { listId } }).exec();
  return docs.map((d) => d.toJSON() as MembershipDoc);
}

export async function upsertMembership(db: AppDatabase, doc: MembershipDoc): Promise<void> {
  const existing = await db.memberships.findOne(doc.id).exec();
  if (existing) await existing.patch(doc); else await db.memberships.insert(doc).catch(() => {});
}

export async function removeMember(db: AppDatabase, listId: string, accountId: string): Promise<void> {
  const id = `${listId}:${accountId}`;
  const existing = await db.memberships.findOne(id).exec();
  if (existing) await existing.patch({ status: 'removed', updatedAt: Date.now() });
}
