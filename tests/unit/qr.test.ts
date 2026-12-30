import { describe, expect, it } from 'vitest';
import { makeQrDataUrl } from '../../src/lib/qr';
import { createInvitePayload, encodeInvite, inviteLink } from '../../src/lib/invite';

describe('QR generation', () => {
  it('renders an invite link as a PNG data URL', async () => {
    const invite = createInvitePayload({ publicKey: 'b'.repeat(64), relays: ['wss://relay.example.com'] });
    const link = inviteLink(invite, 'https://owner.github.io/shoping-assistant/');
    expect(link.length).toBeLessThan(500);

    const dataUrl = await makeQrDataUrl(link);
    expect(dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(dataUrl.length).toBeGreaterThan(1000);
    expect(encodeInvite(invite).length).toBeLessThan(300);
  });
});
