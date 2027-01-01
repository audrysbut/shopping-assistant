import { useCallback, useEffect, useState } from 'react';
import { decideCompaction, TOMBSTONE_RETENTION_MS } from '../../lib/compaction';
import { markPurged, type AppDatabase } from '../../lib/appDb';
import type { StoredAccount } from '../../lib/accountStore';
import { rosterOf } from '../../lib/protocol/roster';
import { fmtTime } from '../../app/routes';

interface Props {
  db: AppDatabase;
  account: StoredAccount | null;
  onChanged?: () => void;
}

interface CleanupRow {
  id: string;
  name: string;
  deletedAt: number;
  reason: string;
  ackCount: number;
  safe: boolean;
  blockers: string[];
}

export function CleanupPanel({ db, account, onChanged }: Props) {
  const [rows, setRows] = useState<CleanupRow[]>([]);

  const load = useCallback(async () => {
    const items = (await db.items.find().exec()).map((d: any) => d.toJSON());
    const acks = (await db.tombstone_acks.find().exec()).map((d: any) => d.toJSON());
    const activeIds = account ? [...rosterOf(account.account).active.keys()] : undefined;
    const decisions = decideCompaction(items as any, acks as any, Date.now(), TOMBSTONE_RETENTION_MS, activeIds);
    const map = new Map(items.map((i: any) => [i.id, i]));
    const purged = new Set(JSON.parse(localStorage.getItem('shopping-purged-tombstones-v1') || '[]'));
    setRows(
      decisions
        .filter((d) => !d.purge && !purged.has(d.id))
        .map((d) => {
          const it: any = map.get(d.id);
          return {
            id: d.id,
            name: it?.name ?? d.id,
            deletedAt: it?.deletedAt ?? 0,
            reason: d.reason,
            ackCount: d.ackCount,
            safe: d.reason === 'acked',
            blockers: d.blockers,
          };
        }),
    );
  }, [account, db]);

  async function deleteNow(id: string) {
    const row = rows.find((r) => r.id === id);
    if (!row || !row.safe) return;
    try { markPurged(id); } catch {}

    const docs = await db.items.find({ selector: { id } }).exec();
    for (const doc of docs) {
      const data = doc.toJSON() as any;
      if (!data.deleted) {
        await doc.patch({ deleted: true, deletedAt: Date.now(), updatedAt: Date.now(), updatedBy: data.updatedBy });
      }
    }

    await load();
    onChanged?.();
  }

  async function forceDelete(id: string) {
    try { markPurged(id); } catch {}

    const docs = await db.items.find({ selector: { id } }).exec();
    for (const doc of docs) {
      const data = doc.toJSON() as any;
      if (!data.deleted) {
        await doc.patch({ deleted: true, deletedAt: Date.now(), updatedAt: Date.now(), updatedBy: data.updatedBy });
      }
    }

    await load();
    onChanged?.();
  }

  // Load cleanup candidates when the panel mounts or account/db changes.
  useEffect(() => { void load(); }, [load]);

  return (
    <div data-testid="cleanup-panel">
      <div className="button-row"><button className="btn btn-ghost" onClick={() => void load()}>Refresh</button></div>
      {rows.length === 0 ? <p className="muted small">No pending deleted items.</p> : (
        <ul className="device-list">
          {rows.map((r) => (
            <li key={r.id} className="device-row">
              <div className="device-main">
                <strong>{r.name}</strong>
                <div className="muted small">Deleted {fmtTime(r.deletedAt)} · {r.safe ? `safe to delete (${r.ackCount} ack${r.ackCount === 1 ? '' : 's'})` : 'waiting 30 days / no sync ack yet'}</div>
              </div>
              <div className="button-row">
                <button className="btn btn-ghost btn-small" disabled={!r.safe} data-testid="cleanup-delete-now" onClick={() => void deleteNow(r.id)}>Delete now</button>
                <button className="btn btn-ghost btn-small" data-testid="cleanup-force-delete" onClick={() => void forceDelete(r.id)}>Force delete</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
