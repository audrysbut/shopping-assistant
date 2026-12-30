import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import QRCode from 'qrcode';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';

export const LAB_CONFIG = {
  relays: ['ws://127.0.0.1:8787'],
  stunUrls: [],
  turnUrl: '',
  turnUsername: '',
  turnCredential: '',
  forceRelay: false,
};

export async function newLabContext(
  browser: Browser,
  options: Parameters<Browser['newContext']>[0] = {},
): Promise<BrowserContext> {
  const context = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    ...options,
  });
  await context.addInitScript((config) => {
    window.localStorage.setItem('shopping-lab-config-v1', JSON.stringify(config));
  }, LAB_CONFIG);
  return context;
}

export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

export async function openReady(page: Page, url = '/#/lab'): Promise<void> {
  await page.goto(url);
  await page.getByTestId('db-status').waitFor({ state: 'visible' });
  await page.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 15_000 });
}

export async function addNote(page: Page, text: string): Promise<void> {
  await page.getByTestId('note-input').fill(text);
  await page.getByTestId('add-note').click();
  await page.getByTestId('note-item').filter({ hasText: text }).waitFor({ timeout: 5_000 });
}

export async function createInvite(page: Page): Promise<string> {
  await page.getByTestId('create-invite').click();
  await page.getByTestId('invite-qr').waitFor({ timeout: 10_000 });
  return page.getByTestId('invite-link').inputValue();
}

/**
 * Writes a Y4M video containing one static QR code. Chromium can expose this
 * file as a fake webcam, which lets the scanner run through its real
 * getUserMedia + ZXing decode path without physical camera hardware.
 */
export async function writeQrY4m(text: string, targetPath: string): Promise<void> {
  const width = 640;
  const height = 480;
  const frames = 24;
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const modules = qr.modules;
  const quiet = 4;
  const totalModules = modules.size + quiet * 2;
  const scale = Math.max(1, Math.floor((Math.min(width, height) * 0.86) / totalModules));
  const startX = Math.floor((width - totalModules * scale) / 2);
  const startY = Math.floor((height - totalModules * scale) / 2);

  const luma = new Uint8Array(width * height).fill(235);
  for (let row = 0; row < modules.size; row += 1) {
    for (let col = 0; col < modules.size; col += 1) {
      if (!modules.data[row * modules.size + col]) continue;
      const x0 = startX + (col + quiet) * scale;
      const y0 = startY + (row + quiet) * scale;
      for (let y = y0; y < y0 + scale; y += 1) {
        luma.fill(16, y * width + x0, y * width + x0 + scale);
      }
    }
  }
  const chroma = new Uint8Array((width / 2) * (height / 2)).fill(128);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`, 'ascii');
  const framesData: Buffer[] = [header];
  for (let frame = 0; frame < frames; frame += 1) {
    framesData.push(Buffer.from('FRAME\n', 'ascii'), Buffer.from(luma), Buffer.from(chroma), Buffer.from(chroma));
  }
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, Buffer.concat(framesData));
}

export function scanVideoPath(testInfo: TestInfo): string {
  return testInfo.outputPath('invite-qr.y4m');
}
