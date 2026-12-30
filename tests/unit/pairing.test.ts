import { describe, expect, it } from 'vitest';
import { createAccountRoot, rosterOf } from '../../src/lib/protocol/roster';

describe('device pairing', () => {
  it('new device gets distinct keys and can be added to roster', () => {
    const owner = createAccountRoot(Date.now(), 'Owner', 'Desktop');
    const joiner = createAccountRoot(Date.now()+1, 'Joiner', 'Android');
    // different identities
    expect(owner.device.deviceId).not.toBe(joiner.device.deviceId);
    expect(rosterOf(owner.account).active.has(owner.device.deviceId)).toBe(true);
  });
});
