import { describe, expect, it } from 'vitest';
import { createAccountRoot } from '../../src/lib/protocol/roster';
import { applyMembershipOps, createEpoch, createMembershipOp, decryptListPayload, encryptListPayload, unwrapEpochKey } from '../../src/lib/protocol/lists';

describe('epoch enforcement', () => {
  it('removed member cannot unwrap new epoch key', async () => {
    const owner = createAccountRoot(Date.now(), 'Owner', 'Desktop');
    const member = createAccountRoot(Date.now()+1, 'Member', 'Android');
    const directory = { [owner.account.accountId]: owner.account, [member.account.accountId]: member.account };
    const empty = applyMembershipOps({ listId: 'l1', ownerAccountId: owner.account.accountId, directory, ops: [] });
    const add = createMembershipOp({ actor: owner.device, ownerAccount: owner.account, listId: 'l1', state: empty, subjectAccountId: member.account.accountId, action: 'add', now: Date.now() });
    const withMember = applyMembershipOps({ listId: 'l1', ownerAccountId: owner.account.accountId, directory, ops: [add] });
    const epoch1 = await createEpoch({ listId: 'l1', epoch: 1, state: withMember, actor: owner.device, directory, now: Date.now() });
    const remove = createMembershipOp({ actor: owner.device, ownerAccount: owner.account, listId: 'l1', state: withMember, subjectAccountId: member.account.accountId, action: 'remove', now: Date.now()+1 });
    const removed = applyMembershipOps({ listId: 'l1', ownerAccountId: owner.account.accountId, directory, ops: [add, remove] });
    const epoch2 = await createEpoch({ listId: 'l1', epoch: 2, state: removed, actor: owner.device, directory, now: Date.now()+2 });
    await expect(unwrapEpochKey({ record: epoch2.record, records: [epoch2.record], state: removed, directory, device: { accountId: member.account.accountId, deviceId: member.device.deviceId, wrapPrivateKey: member.device.wrapPrivateKey } })).rejects.toThrow();
    const cipher = await encryptListPayload(epoch2.key, epoch2.record, { secret: true });
    await expect(decryptListPayload(epoch2.key, epoch2.record, cipher)).resolves.toEqual({ secret: true });
    void epoch1;
  });
});
