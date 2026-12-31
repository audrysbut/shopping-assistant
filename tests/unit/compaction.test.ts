import { describe, expect, it } from 'vitest';
import { decideCompaction, TOMBSTONE_RETENTION_MS } from '../../src/lib/compaction';
import type { ItemDoc, TombstoneAckDoc } from '../../src/lib/appDb';

function item(overrides: Partial<ItemDoc> = {}): ItemDoc {
  return {
    id: 'i1', listId: 'l1', name: 'Milk', quantity: '', note: '', checked: false,
    createdAt: 1, updatedAt: 2, updatedBy: 'dev1', deleted: true, deletedAt: 1000, ...overrides,
  };
}

describe('tombstone compaction', () => {
  it('keeps deleted items younger than 30 days', () => {
    const decisions = decideCompaction([item({ deletedAt: 1000 })], [], 1000 + TOMBSTONE_RETENTION_MS - 1);
    expect(decisions).toEqual([{ id: 'i1', purge: false, reason: 'age', blockers: [], ackCount: 0 }]);
  });

  it('purges deleted items at or after 30 days', () => {
    const decisions = decideCompaction([item({ deletedAt: 1000 })], [], 1000 + TOMBSTONE_RETENTION_MS);
    expect(decisions[0]).toMatchObject({ id: 'i1', purge: true, reason: 'eligible' });
  });

  it('ignores non-deleted items', () => {
    expect(decideCompaction([item({ deleted: false, deletedAt: null })], [], Date.now())).toEqual([]);
  });
});
