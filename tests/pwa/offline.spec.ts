import { expect, test } from '@playwright/test';
import { addNote, collectPageErrors, openReady } from '../e2e/helpers';

test('production PWA caches the app shell and keeps RxDB notes usable offline', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = collectPageErrors(page);

  try {
    await openReady(page, '/#/lab');
    const identity = (await page.getByTestId('identity-name').textContent())?.trim();
    await addNote(page, 'Offline PWA note');
    await expect(page.getByTestId('note-item')).toHaveCount(1);

    // The injectRegister: 'auto' build registers the generated service worker.
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15_000 });

    const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(manifestHref).toBeTruthy();
    const manifestUrl = new URL(manifestHref!, page.url()).href;
    const manifestResponse = await page.request.get(manifestUrl);
    expect(manifestResponse.ok()).toBe(true);
    const manifest = (await manifestResponse.json()) as {
      name: string;
      display: string;
      start_url: string;
      scope: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };
    expect(manifest.name).toContain('Shopping Assistant');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(true);
    for (const icon of manifest.icons) {
      const iconResponse = await page.request.get(new URL(icon.src, manifestUrl).href);
      expect(iconResponse.ok(), `icon ${icon.src}`).toBe(true);
      expect(iconResponse.headers()['content-type']).toContain('image/png');
    }

    const cacheNames = await page.evaluate(async () => {
      const names: string[] = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        const requests = await cache.keys();
        names.push(`${name}:${requests.length}`);
      }
      return names;
    });
    expect(cacheNames.some((entry) => entry.includes('precache') || entry.includes('workbox'))).toBe(true);

    // Cut the network and reload: the service worker must serve the shell, and IndexedDB must still have the note.
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 15_000 });
    await expect(page.getByTestId('network-status')).toHaveAttribute('data-online', 'false');
    await expect(page.getByTestId('identity-name')).toHaveText(identity!);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect(page.getByTestId('note-item').first()).toContainText('Offline PWA note');
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    // Adding a note still works offline.
    await addNote(page, 'Added in airplane mode');
    await expect(page.getByTestId('note-item')).toHaveCount(2);

    await context.setOffline(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
