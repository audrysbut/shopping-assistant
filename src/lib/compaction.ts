import { markPurged, type AppDatabase, type ItemDoc, type TombstoneAckDoc } from './appDb';

export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface CompactionDecision {
  id: string;
  purge: boolean;
  reason: 'age' | 'eligible' | 'acked';
  blockers: string[];
  ackCount: number;
}

export function decideCompaction(items: ItemDoc[], acks: TombstoneAckDoc[], now = Date.now(), retentionMs = TOMBSTONE_RETENTION_MS, _activeDeviceIds?: string[]): CompactionDecision[] {
  return items
    .filter((i) => i.deleted && typeof i.deletedAt === 'number')
    .map((item) => {
      const itemAcks = acks.filter((a) => a.tombstoneId === item.id);
      const ackCount = new Set(itemAcks.map((a) => a.deviceId)).size;
      const age = now - (item.deletedAt as number);
      const otherDeviceAcked = itemAcks.some((a) => a.deviceId !== item.updatedBy);
      if (age >= retentionMs) return { id: item.id, purge: true, reason: 'eligible' as const, blockers: [], ackCount };
      if (otherDeviceAcked) return { id: item.id, purge: false, reason: 'acked' as const, blockers: [], ackCount };
      return { id: item.id, purge: false, reason: 'age' as const, blockers: [], ackCount };
    });
}

export interface CompactionResult {
  purged: string[];
  retained: Array<{ id: string; reason: 'age' | 'missing-ack'; blockers: string[] }>;
}

export async function compactDeletedItems(db: AppDatabase, now = Date.now(), retentionMs = TOMBSTONE_RETENTION_MS): Promise<CompactionResult> {
  const docs = await db.items.find().exec();
  const items = docs.map((d) => d.toJSON() as ItemDoc);
  const ackDocs = await db.tombstone_acks.find().exec();
  const acks = ackDocs.map((d) => d.toJSON() as TombstoneAckDoc);
  const decisions = decideCompaction(items, acks, now, retentionMs);
  const purged: string[] = [];
  const retained: CompactionResult['retained'] = [];

  for (const decision of decisions) {
    const item = items.find((i) => i.id === decision.id);
    if (!item) continue;
    if (!decision.purge) { retained.push({ id: item.id, reason: decision.reason === 'age' ? 'age' : 'missing-ack', blockers: decision.blockers }); continue; }
    await recordTombstoneAck(db, item.id, item.listId, '', item.updatedBy, now);
    const doc = await db.items.findOne(item.id).exec();
    if (doc) {
      try { await doc.remove(); } catch { await db.items.bulkRemove([doc.primary]); }
      markPurged(item.id);
      purged.push(item.id);
    }
  }
  return { purged, retained };
}

export async function recordTombstoneAck(db: AppDatabase, tombstoneId: string, listId: string, accountId: string, deviceId: string, ackedAt = Date.now()): Promise<void> {
  const id = `${tombstoneId}:${deviceId}`;
  const existing = await db.tombstone_acks.findOne(id).exec();
  if (existing) return;
  await db.tombstone_acks.insert({ id, tombstoneId, listId, accountId, deviceId, ackedAt }).catch(() => {});
}
