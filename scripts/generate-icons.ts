/**
 * Generates the PWA PNG icons from public/icon.svg using Playwright's Chromium.
 * Run with: bun scripts/generate-icons.ts
 */
import { chromium } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const svg = await readFile(resolve(root, 'public/icon.svg'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();

async function render(size: number, target: string) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:#123B34;overflow:hidden"><div style="width:${size}px;height:${size}px">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</div></body></html>`,
  );
  const png = await page.screenshot({ type: 'png' });
  await writeFile(resolve(root, target), png);
  console.log(`wrote ${target} (${size}x${size}, ${png.length} bytes)`);
}

await render(192, 'public/icon-192.png');
await render(512, 'public/icon-512.png');
await render(512, 'public/icon-maskable-512.png');
await render(180, 'public/apple-touch-icon.png');
await browser.close();
