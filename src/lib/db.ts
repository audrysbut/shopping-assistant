import { createRxDatabase, type RxCollection, type RxDatabase } from 'rxdb';
import { getRxStorageDexie } from 'rxdb/plugins/storage-dexie';
import { randomHex } from './invite';
import type { LabProfile, WireNote } from './session';

export interface NoteDoc extends WireNote {
  received: boolean;
}

export interface IdentityDoc {
  id: 'local';
  accountId: string;
  deviceId: string;
  name: string;
  createdAt: number;
}

interface LabCollections {
  lab_notes: RxCollection<NoteDoc>;
  lab_identity: RxCollection<IdentityDoc>;
}

export type LabDatabase = RxDatabase<LabCollections>;

const noteSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 100 },
    text: { type: 'string', maxLength: 1000 },
    createdAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
    authorId: { type: 'string', maxLength: 100 },
    authorName: { type: 'string', maxLength: 80 },
    received: { type: 'boolean' },
  },
  required: ['id', 'text', 'createdAt', 'authorId', 'authorName', 'received'],
} as const;

const identitySchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 10 },
    accountId: { type: 'string', maxLength: 100 },
    deviceId: { type: 'string', maxLength: 100 },
    name: { type: 'string', maxLength: 80 },
    createdAt: { type: 'number', minimum: 0, maximum: 9_999_999_999_999, multipleOf: 1 },
  },
  required: ['id', 'accountId', 'deviceId', 'name', 'createdAt'],
} as const;

const globalCache = globalThis as typeof globalThis & {
  __shoppingLabDb?: Promise<LabDatabase>;
};

export function getDb(): Promise<LabDatabase> {
  if (!globalCache.__shoppingLabDb) {
    globalCache.__shoppingLabDb = createDatabase().catch((error) => {
      globalCache.__shoppingLabDb = undefined;
      throw error;
    });
  }
  return globalCache.__shoppingLabDb;
}

async function createDatabase(): Promise<LabDatabase> {
  const db = await createRxDatabase<LabCollections>({
    name: 'shopping_assistant_lab',
    storage: getRxStorageDexie(),
    multiInstance: true,
    eventReduce: true,
  });
  await db.addCollections({
    lab_notes: { schema: noteSchema },
    lab_identity: { schema: identitySchema },
  });
  return db;
}

export function toWireNote(doc: NoteDoc): WireNote {
  return {
    id: doc.id,
    text: doc.text,
    createdAt: doc.createdAt,
    authorId: doc.authorId,
    authorName: doc.authorName,
  };
}

export function toLabProfile(identity: IdentityDoc): LabProfile {
  return {
    accountId: identity.accountId,
    deviceId: identity.deviceId,
    name: identity.name,
  };
}

export async function getOrCreateIdentity(db: LabDatabase): Promise<IdentityDoc> {
  const existing = await db.lab_identity.findOne('local').exec();
  if (existing) return existing.toJSON() as IdentityDoc;

  const suffix = randomHex(3).toUpperCase();
  const identity: IdentityDoc = {
    id: 'local',
    accountId: randomHex(8),
    deviceId: randomHex(8),
    name: `Shopper ${suffix}`,
    createdAt: Date.now(),
  };
  try {
    await db.lab_identity.insert(identity);
    return identity;
  } catch {
    // A second tab may have created the profile at the same time.
    const raced = await db.lab_identity.findOne('local').exec();
    if (!raced) throw new Error('Could not create a local profile.');
    return raced.toJSON() as IdentityDoc;
  }
}

export async function listNotes(db: LabDatabase): Promise<NoteDoc[]> {
  const docs = await db.lab_notes.find().exec();
  return docs
    .map((doc) => doc.toJSON() as NoteDoc)
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function listWireNotes(db: LabDatabase): Promise<WireNote[]> {
  return (await listNotes(db)).map(toWireNote);
}

export async function addLocalNote(db: LabDatabase, text: string, identity: IdentityDoc): Promise<NoteDoc> {
  const clean = text.trim().slice(0, 500);
  if (!clean) throw new Error('Write something to save first.');
  const note: NoteDoc = {
    id: crypto.randomUUID(),
    text: clean,
    createdAt: Date.now(),
    authorId: identity.accountId,
    authorName: identity.name,
    received: false,
  };
  await db.lab_notes.insert(note);
  return note;
}

export async function saveRemoteNotes(db: LabDatabase, notes: WireNote[]): Promise<void> {
  for (const note of notes) {
    const existing = await db.lab_notes.findOne(note.id).exec();
    if (existing) continue;
    await db.lab_notes.insert({ ...note, received: true });
  }
}

export function subscribeToNotes(db: LabDatabase, listener: (notes: NoteDoc[]) => void): () => void {
  const subscription = db.lab_notes.find().$.subscribe((docs) => {
    const notes = docs
      .map((doc) => doc.toJSON() as NoteDoc)
      .sort((a, b) => a.createdAt - b.createdAt);
    listener(notes);
  });
  return () => subscription.unsubscribe();
}

export async function requestPersistentStorage(): Promise<boolean | null> {
  try {
    if (!navigator.storage?.persist) return null;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}
