import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../../components/Icons';
import { deleteItem, patchItem, type AppDatabase, type ItemDoc } from '../../lib/appDb';

interface Props {
  item: ItemDoc;
  db: AppDatabase;
  deviceId: string;
  accountId: string;
  onChanged?: () => void;
}

export function ItemRow({ item, db, deviceId, accountId, onChanged }: Props) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(item.name);
  const [qty, setQty] = useState(item.quantity);
  const [note, setNote] = useState(item.note);

  // Keep the edit form in sync when the item changes from another device/sync.
  useEffect(() => {
    setName(item.name);
    setQty(item.quantity);
    setNote(item.note);
  }, [item.name, item.quantity, item.note]);

  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    await patchItem(db, item.id, { name, quantity: qty, note }, deviceId);
    setEditing(false);
  }

  if (editing) {
    return (
      <li className="item-row editing" data-testid="item-row" data-item-id={item.id}>
        <form className="item-edit-form" onSubmit={saveEdit}>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} data-testid="edit-item-name" />
          <input value={qty} onChange={(e) => setQty(e.target.value)} maxLength={40} placeholder="Qty" className="qty-input" />
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={400} placeholder="Note" />
          <div className="item-actions">
            <button className="btn btn-primary btn-small" type="submit">Save</button>
            <button className="btn btn-ghost btn-small" type="button" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={`item-row ${item.checked ? 'checked' : ''}`} data-testid="item-row" data-item-id={item.id}>
      <label className="item-check">
        <input
          type="checkbox"
          checked={item.checked}
          onChange={async (e) => {
            await patchItem(db, item.id, { checked: e.target.checked }, deviceId);
            onChanged?.();
          }}
          data-testid="item-checkbox"
        />
        <span className="item-name">{item.name}</span>
      </label>
      {item.quantity && <span className="item-qty" data-testid="item-qty">{item.quantity}</span>}
      {item.note && <span className="item-note muted small">{item.note}</span>}
      <div className="item-actions">
        <button className="icon-btn" aria-label="Edit" onClick={() => setEditing(true)} data-testid="edit-item"><Icon name="settings" size={15} /></button>
        <button
          className="icon-btn danger"
          aria-label="Delete"
          onClick={async () => {
            await deleteItem(db, item.id, deviceId, accountId);
            onChanged?.();
          }}
          data-testid="delete-item"
        >
          ×
        </button>
      </div>
    </li>
  );
}
