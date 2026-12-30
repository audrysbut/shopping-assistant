import { describe, expect, it } from 'vitest';

function filterRemoved(payload: { lists: any[]; items: any[]; memberships?: any[] }, accountId: string) {
  const memberships = payload.memberships ?? [];
  const blocked = new Set(memberships.filter((m:any)=>m.accountId===accountId && m.status==='removed').map((m:any)=>m.listId));
  return {
    lists: payload.lists.filter((l:any)=>!blocked.has(l.id)),
    items: payload.items.filter((i:any)=>!blocked.has(i.listId)),
  };
}

describe('membership sync enforcement', () => {
  it('filters out lists/items for removed memberships', () => {
    const payload = {
      lists: [{ id: 'l1' }, { id: 'l2' }],
      items: [{ id: 'i1', listId: 'l1' }, { id: 'i2', listId: 'l2' }],
      memberships: [{ listId: 'l2', accountId: 'u2', status: 'removed' }],
    };
    expect(filterRemoved(payload, 'u2')).toEqual({ lists: [{id:'l1'}], items: [{id:'i1', listId:'l1'}] });
  });

  it('keeps data for active memberships', () => {
    const payload = { lists:[{id:'l1'}], items:[{id:'i1',listId:'l1'}], memberships:[{listId:'l1',accountId:'u1',status:'active'}] };
    expect(filterRemoved(payload,'u1')).toEqual({ lists:[{id:'l1'}], items:[{id:'i1',listId:'l1'}] });
  });
});
