import { chromium, expect, test } from '@playwright/test';
import { encodeInvite } from '../../src/lib/invite';
import {
  addNote,
  collectPageErrors,
  createInvite,
  LAB_CONFIG,
  newLabContext,
  openReady,
  scanVideoPath,
  writeQrY4m,
} from './helpers';

const BASE_URL = 'https://127.0.0.1:4300';

test('offline lab notes persist, then sync both ways over a link invite', async ({ browser }) => {
  const hostContext = await newLabContext(browser, { viewport: { width: 1280, height: 1000 } });
  const guestContext = await newLabContext(browser, { viewport: { width: 390, height: 844 } });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const errors = [...collectPageErrors(host), ...collectPageErrors(guest)];

  try {
    await openReady(host);
    const hostName = (await host.getByTestId('identity-name').textContent())?.trim();
    expect(hostName).toMatch(/^Shopper /);

    await addNote(host, 'Offline oat milk');
    await host.reload();
    await host.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 15_000 });
    await expect(host.getByTestId('identity-name')).toHaveText(hostName!);
    await expect(host.getByTestId('note-item')).toHaveCount(1);
    await expect(host.getByTestId('note-item').first()).toContainText('Offline oat milk');
    await expect(host.getByTestId('notes-count')).toHaveText('1 note');

    await openReady(guest);
    await addNote(guest, 'Guest bread');

    const link = await createInvite(host);
    expect(link).toMatch(new RegExp(`^${BASE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/#/invite/`));
    expect(link.length).toBeLessThan(500);

    await host.getByTestId('copy-link').click();
    await expect(host.getByTestId('copy-link')).toContainText('Copied');

    // The guest page is already open, so this also exercises the hashchange path.
    await guest.goto(link);
    await expect(guest.getByTestId('join-preview')).toContainText('You have been invited');
    await guest.getByTestId('join-invite').click();

    await expect(guest.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 20_000 });
    await expect(host.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 20_000 });
    await expect(host.getByTestId('connected-banner')).toContainText('Connected to');
    await expect(guest.getByTestId('connected-banner')).toContainText('Connected to');
    await expect(host.getByTestId('relay-count')).toHaveText('1/1 relays');
    await expect(host.getByTestId('latency')).not.toHaveText('—', { timeout: 8_000 });

    // Initial snapshot exchange: each side had one note written before connecting.
    await expect(host.getByTestId('note-item')).toHaveCount(2);
    await expect(guest.getByTestId('note-item')).toHaveCount(2);
    await expect(guest.getByTestId('note-item').filter({ hasText: 'Offline oat milk' })).toHaveAttribute('data-received', 'true');
    await expect(guest.getByTestId('note-item').filter({ hasText: 'Offline oat milk' })).toContainText(`Received from ${hostName}`);
    await expect(host.getByTestId('note-item').filter({ hasText: 'Guest bread' })).toHaveAttribute('data-received', 'true');
    await expect(host.getByTestId('note-item').filter({ hasText: 'Offline oat milk' })).toHaveAttribute('data-received', 'false');
    await expect(guest.getByTestId('note-item').filter({ hasText: 'Guest bread' })).toHaveAttribute('data-received', 'false');

    // A note added while connected travels over the open data channel.
    await addNote(guest, 'Live basil');
    await expect(host.getByTestId('note-item')).toHaveCount(3);
    await expect(host.getByTestId('note-item').filter({ hasText: 'Live basil' })).toHaveAttribute('data-received', 'true');
    await expect(host.getByTestId('notes-count')).toHaveText('3 notes');

    await expect(host.getByTestId('peer-name')).toContainText('Shopper');
    await expect(host.getByTestId('session-logs')).toContainText('Direct WebRTC data channel open');
    await expect(guest.getByTestId('session-logs')).toContainText('Direct WebRTC data channel open');

    // Reloading the host shows that received notes were stored in RxDB, not just held in memory.
    await host.reload();
    await host.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 15_000 });
    await expect(host.getByTestId('note-item')).toHaveCount(3);
    await expect(host.getByTestId('note-item').filter({ hasText: 'Live basil' })).toHaveCount(1);

    expect(errors).toEqual([]);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('QR camera scanning decodes an invite and completes the same WebRTC handshake', async ({ browser }, testInfo) => {
  test.skip(process.platform !== 'linux', 'The fake-camera Y4M harness is configured for Linux Chromium here.');

  const hostContext = await newLabContext(browser, { viewport: { width: 1280, height: 1000 } });
  const host = await hostContext.newPage();
  const hostErrors = collectPageErrors(host);
  let scanBrowser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  try {
    await openReady(host);
    await addNote(host, 'Scanned oat milk');
    const link = await createInvite(host);
    const videoPath = scanVideoPath(testInfo);
    await writeQrY4m(link, videoPath);

    scanBrowser = await chromium.launch({
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-video-capture=${videoPath}`,
        '--autoplay-policy=no-user-gesture-required',
      ],
    });
    const guestContext = await newLabContext(scanBrowser, {
      viewport: { width: 390, height: 844 },
      permissions: ['camera'],
    });
    const guest = await guestContext.newPage();
    const guestErrors = collectPageErrors(guest);

    await openReady(guest);
    await guest.getByTestId('scan-qr').click();
    await expect(guest.getByTestId('scanner-modal')).toBeVisible();

    // ZXing decodes the fake camera feed and the app replaces the scanner with the invite preview.
    await expect(guest.getByTestId('join-preview')).toBeVisible({ timeout: 25_000 });
    await expect(guest.getByTestId('scanner-modal')).toHaveCount(0);
    await expect(guest.getByTestId('join-preview')).toContainText('You have been invited');
    await guest.getByTestId('join-invite').click();

    await expect(guest.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 20_000 });
    await expect(host.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 20_000 });
    await expect(guest.getByTestId('note-item').filter({ hasText: 'Scanned oat milk' })).toHaveAttribute('data-received', 'true');
    await expect(host.getByTestId('note-item').filter({ hasText: 'Scanned oat milk' })).toHaveAttribute('data-received', 'false');

    expect(hostErrors).toEqual([]);
    expect(guestErrors).toEqual([]);
  } finally {
    await scanBrowser?.close();
    await hostContext.close();
  }
});

test('expired and malformed invite links are rejected before any session starts', async ({ browser }) => {
  const context = await newLabContext(browser);
  const page = await context.newPage();
  try {
    await openReady(page);
    const expiredToken = encodeInvite({
      v: 1,
      id: 'ab'.repeat(12),
      pk: 'd'.repeat(64),
      relays: [LAB_CONFIG.relays[0]],
      exp: Date.now() - 1_000,
    });
    await page.goto(`${BASE_URL}/#/invite/${expiredToken}`);
    await expect(page.getByTestId('join-preview')).toContainText('Invite cannot be used');
    await expect(page.getByTestId('incoming-error')).toContainText('expired');
    await expect(page.getByTestId('join-invite')).toHaveCount(0);
    await page.getByRole('button', { name: 'Dismiss' }).click();

    await page.goto(`${BASE_URL}/#/invite/this-is-not-a-token`);
    await expect(page.getByTestId('join-preview')).toBeVisible();
    await expect(page.getByTestId('incoming-error')).not.toBeEmpty();
    await expect(page.getByTestId('session-phase')).toHaveAttribute('data-phase', 'idle');
  } finally {
    await context.close();
  }
});

test('settings persist relay, STUN and optional TURN fields for new invites', async ({ browser }) => {
  const context = await newLabContext(browser);
  const page = await context.newPage();
  try {
    await openReady(page);
    await page.getByTestId('open-settings').click();
    await expect(page.getByTestId('settings-relays')).toHaveValue(LAB_CONFIG.relays[0]);
    await expect(page.getByTestId('settings-stun')).toHaveValue('');
    await expect(page.getByTestId('settings-modal')).toContainText('Optional TURN relay');

    await page.getByTestId('settings-turn-url').fill('turn:turn.example.com:3478');
    await page.getByTestId('settings-turn-username').fill('lab-user');
    await page.getByTestId('settings-turn-credential').fill('lab-secret');
    await page.getByTestId('settings-force-relay').check();
    await page.getByTestId('save-settings').click();
    await expect(page.getByTestId('settings-modal')).toHaveCount(0);

    await createInvite(page);
    await expect(page.getByTestId('invite-panel')).toContainText('TURN only (forced)');
    await expect(page.getByTestId('route')).toContainText('TURN only (forced)');

    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('shopping-lab-config-v1') ?? '{}'));
    expect(saved.turnUrl).toBe('turn:turn.example.com:3478');
    expect(saved.turnUsername).toBe('lab-user');
    expect(saved.turnCredential).toBe('lab-secret');
    expect(saved.forceRelay).toBe(true);
  } finally {
    await context.close();
  }
});
