import { useState, type FormEvent } from 'react';
import { Icon } from '../../components/Icons';
import { createList, type AppDatabase, type ListDoc, type ProfileDoc } from '../../lib/appDb';
import { fmtTime } from '../../app/routes';

interface Props {
  db: AppDatabase;
  profile: ProfileDoc;
  lists: ListDoc[];
  onOpen: (id: string) => void;
  onChanged?: () => void;
}

export function ListsScreen({ db, profile, lists, onOpen, onChanged }: Props) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function addList(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const list = await createList(db, name, profile.deviceId);
      setName('');
      onOpen(list.id);
      onChanged?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <section className="card">
        <div className="card-head">
          <div>
            <span className="eyebrow">Your lists</span>
            <h2>Shopping lists</h2>
          </div>
        </div>
        <form className="inline-form" onSubmit={addList}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New list name" maxLength={120} data-testid="new-list-name" />
          <button className="btn btn-primary" disabled={busy || !name.trim()} data-testid="create-list"><Icon name="plus" size={16} /> Create</button>
        </form>
      </section>
      <section className="list-grid" aria-label="Lists">
        {lists.length === 0 && <div className="card empty-state" data-testid="lists-empty"><p>No lists yet. Create one for your next shop.</p></div>}
        {lists.map((list) => (
          <button key={list.id} className="card list-card" onClick={() => onOpen(list.id)} data-testid="list-card" data-list-id={list.id}>
            <div className="list-card-top">
              <strong>{list.name}</strong>
              <span className="muted small">Updated {fmtTime(list.updatedAt)}</span>
            </div>
          </button>
        ))}
      </section>
    </main>
  );
}
