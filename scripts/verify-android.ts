/**
 * Real Android Chrome verification using the Docker Android emulator image
 * (`budtmo/docker-android:emulator_14.0`) and its bundled Appium/ADB tooling.
 *
 * What this script verifies end to end on Android 14 / Chrome 113:
 *  - PWA loads from localhost through `adb reverse` with RxDB/IndexedDB ready.
 *  - Invite link + WebRTC/TURN handshake with a desktop Chromium host:
 *    two-way note exchange and live note over the data channel.
 *  - Foreground/background behavior when Home is pressed and Chrome is resumed.
 *  - Production PWA: service worker, offline reload with the preview server stopped,
 *    Chrome "Install app" flow, launch in standalone mode, data persistence.
 *  - Camera permission and scanner startup on Android (QR decoding itself is
 *    still covered by the desktop fake-webcam E2E test, not by this emulator camera).
 *
 * Requirements:
 *  - Docker with `budtmo/docker-android:emulator_14.0` and `coturn/coturn` images.
 *  - Host `adb` (Android platform-tools) in PATH or ADB_BIN, or at
 *    /tmp/opencode/android/platform-tools/adb.
 *  - Ports 5555, 4723, 3479, 4300, 8787 and 4174 available on the host.
 *  - Stop any other Android emulator container first (this script always starts fresh).
 *
 * Run with: bun run verify:android
 */
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { addNote, collectPageErrors, createInvite, openReady } from '../tests/e2e/helpers';

const ROOT = resolve(import.meta.dir, '..');
const ANDROID_CONTAINER = 'shopping-lab-android-verify';
const COTURN_CONTAINER = 'shopping-lab-coturn-android-verify';
const SERIAL = '127.0.0.1:5555';
const CDP_URL = 'http://127.0.0.1:9222';
const APPIUM_URL = 'http://127.0.0.1:4723';
const RELAY_HEALTH_URL = 'http://127.0.0.1:8787/health';
const DEV_URL = 'https://localhost:4300/';
const PWA_PORT = 4174;
const PWA_URL = `http://localhost:${PWA_PORT}/`;
const PWA_ORIGIN = `http://localhost:${PWA_PORT}`;
const TURN_PORT = 3479;
const TURN_USER = 'lab';
const TURN_PASSWORD = 'secret';
const SCREENSHOT_DIR = resolve(ROOT, 'docs/screenshots');

function resolveAdb(): string {
  const candidates = [
    process.env.ADB_BIN,
    '/tmp/opencode/android/platform-tools/adb',
    'adb',
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate !== 'adb' && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ['version'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  throw new Error(
    'Host adb was not found. Install Android platform-tools or set ADB_BIN to the adb binary.',
  );
}

const ADB = resolveAdb();

function adbTry(...args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(ADB, ['-s', SERIAL, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function adb(...args: string[]): string {
  const result = adbTry(...args);
  if (!result.ok) {
    throw new Error(`adb ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function adbPng(outputPath: string): void {
  const result = spawnSync(ADB, ['-s', SERIAL, 'exec-out', 'screencap', '-p'], {
    timeout: 20_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0 || !result.stdout?.length) throw new Error('adb screencap failed');
  writeFileSync(outputPath, result.stdout);
}

function docker(args: string[], allowFailure = false): { ok: boolean; output: string } {
  const result = spawnSync('docker', args, { cwd: ROOT, encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`docker ${args.join(' ')} failed: ${output}`);
  }
  return { ok: result.status === 0, output };
}

async function isUp(url: string): Promise<boolean> {
  try {
    const response = await fetch(url);
    return response.ok;
  } catch {
    return false;
  }
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string, interval = 250): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function startProcess(command: string, args: string[], label: string): ChildProcess {
  const child = spawn(command, args, { cwd: ROOT, detached: true, stdio: 'ignore' });
  child.on('error', (error) => console.error(`[${label}] failed to start:`, error.message));
  return child;
}

function stopProcess(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // Already gone.
    }
  }
}

function getHostIp(): string {
  const result = spawnSync('hostname', ['-I'], { encoding: 'utf8' });
  const ips = (result.stdout ?? '').trim().split(/\s+/).filter(Boolean);
  const ip = ips.find((candidate) => !candidate.startsWith('172.17.'));
  if (!ip) throw new Error(`Could not determine a reachable host IPv4 address (got: ${ips.join(', ')})`);
  return ip;
}

function coturnLog(): string {
  return docker(['exec', COTURN_CONTAINER, 'sh', '-c', 'cat /var/tmp/turn_1_*.log'], true).output;
}

interface UiNode {
  text: string;
  resourceId: string;
  center: [number, number];
  bounds: [number, number, number, number];
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function dumpUi(): string {
  const dump = adbTry('shell', 'uiautomator', 'dump', '/sdcard/window.xml');
  if (!dump.ok) return '';
  return adbTry('shell', 'cat', '/sdcard/window.xml').stdout;
}

function findUiNode(xml: string, predicate: (node: UiNode) => boolean): UiNode | null {
  for (const match of xml.matchAll(/<node\b[^>]*>/g)) {
    const raw = match[0];
    const textMatch = /\btext="([^"]*)"/.exec(raw);
    const idMatch = /\bresource-id="([^"]*)"/.exec(raw);
    const boundsMatch = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(raw);
    if (!boundsMatch) continue;
    const x1 = Number(boundsMatch[1]);
    const y1 = Number(boundsMatch[2]);
    const x2 = Number(boundsMatch[3]);
    const y2 = Number(boundsMatch[4]);
    if (x2 <= x1 || y2 <= y1) continue;
    const node: UiNode = {
      text: decodeXml(textMatch?.[1] ?? ''),
      resourceId: idMatch?.[1] ?? '',
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
      bounds: [x1, y1, x2, y2],
    };
    if (predicate(node)) return node;
  }
  return null;
}

function tapNode(node: UiNode): void {
  adb('shell', 'input', 'tap', String(node.center[0]), String(node.center[1]));
}

function tapResourceId(resourceId: string): boolean {
  const node = findUiNode(dumpUi(), (candidate) => candidate.resourceId === resourceId);
  if (!node) return false;
  tapNode(node);
  return true;
}

async function tapText(text: string, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  let lastXml = '';
  while (Date.now() - started < timeoutMs) {
    lastXml = dumpUi();
    const node = findUiNode(lastXml, (candidate) => candidate.text === text);
    if (node) {
      tapNode(node);
      return;
    }
    await sleep(300);
  }
  const texts = [...lastXml.matchAll(/\btext="([^"]+)"/g)].map((match) => match[1]).slice(0, 30);
  throw new Error(`Could not find native UI text "${text}". Visible text: ${texts.join(' | ')}`);
}

function currentFocus(): string {
  const output = adbTry('shell', 'dumpsys', 'window').stdout;
  const match = /mCurrentFocus=Window\{[^}]*\s([^\s}]+)\}/.exec(output);
  return match?.[1] ?? '';
}

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
}

async function cdpTargets(): Promise<CdpTarget[]> {
  return (await fetchJson<CdpTarget[]>(`${CDP_URL}/json/list`)) ?? [];
}

async function launchChromeAt(url: string): Promise<void> {
  adb(
    'shell',
    'am',
    'start',
    '-n',
    'com.android.chrome/com.google.android.apps.chrome.Main',
    '-a',
    'android.intent.action.VIEW',
    '-d',
    url,
  );
  const started = Date.now();
  let launched = false;
  while (Date.now() - started < 45_000) {
    if (!launched) {
      launched = true;
      // The VIEW intent above either creates a tab or is delivered after first-run completes.
    }
    // Dismiss Chrome's first-run screens on a fresh emulator.
    const xml = dumpUi();
    if (xml) {
      const useWithoutAccount = findUiNode(
        xml,
        (node) =>
          node.resourceId === 'com.android.chrome:id/signin_fre_dismiss_button' ||
          node.text === 'Use without an account',
      );
      if (useWithoutAccount) {
        tapNode(useWithoutAccount);
        await sleep(900);
        continue;
      }
      const noThanks = findUiNode(xml, (node) => node.text === 'No thanks');
      if (noThanks) {
        tapNode(noThanks);
        await sleep(900);
        continue;
      }
    }
    if ((await cdpTargets()).some((target) => target.type === 'page' && target.url.startsWith(url))) return;
    await sleep(400);
  }
  throw new Error(`Chrome did not open ${url} within 45 seconds`);
}

async function pageForUrl(browser: Browser, prefix: string): Promise<Page> {
  for (const page of browser.contexts()[0].pages()) {
    if (page.url().startsWith(prefix)) return page;
  }
  throw new Error(`No Android Chrome page found for ${prefix}`);
}

async function standalonePage(browser: Browser): Promise<Page | null> {
  for (const page of browser.contexts()[0].pages()) {
    try {
      if (!page.url().startsWith(PWA_URL)) continue;
      const standalone = await page.evaluate(() => matchMedia('(display-mode: standalone)').matches);
      if (standalone) return page;
    } catch {
      // Target may be closing.
    }
  }
  return null;
}

function screenshot(name: string): string {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const path = resolve(SCREENSHOT_DIR, name);
  adbPng(path);
  return `docs/screenshots/${name}`;
}

async function main(): Promise<void> {
  const dockerVersion = docker(['version', '--format', '{{.Server.Version}}'], true);
  if (!dockerVersion.ok) throw new Error('Docker is not available.');

  const hostIp = getHostIp();
  const turnUrl = `turn:${hostIp}:${TURN_PORT}?transport=tcp`;
  const config = {
    relays: ['ws://127.0.0.1:8787'],
    stunUrls: [],
    turnUrl,
    turnUsername: TURN_USER,
    turnCredential: TURN_PASSWORD,
    forceRelay: true,
  };

  const children: ChildProcess[] = [];
  const viteBin = resolve(ROOT, 'node_modules/.bin/vite');
  let preview: ChildProcess | null = null;
  let stopPreview = async (): Promise<void> => {};
  let hostBrowser: Browser | null = null;
  let androidBrowser: Browser | null = null;
  let failed = false;

  try {
    // 1. Ensure local services and coturn.
    if (!(await isUp(RELAY_HEALTH_URL))) {
      console.log('Starting local Nostr test relay…');
      children.push(startProcess('bun', ['run', 'relay'], 'relay'));
      await waitFor(() => isUp(RELAY_HEALTH_URL), 10_000, 'local relay');
    }
    if (!(await isUp('https://127.0.0.1:4300/'))) {
      console.log('Starting Vite dev server…');
      children.push(startProcess('bun', ['run', 'dev'], 'vite'));
      await waitFor(() => isUp('https://127.0.0.1:4300/'), 20_000, 'Vite dev server');
    }

    console.log('Starting coturn (host network, TCP TURN listener)…');
    docker(['rm', '-f', COTURN_CONTAINER], true);
    docker([
      'run',
      '-d',
      '--name',
      COTURN_CONTAINER,
      '--network',
      'host',
      'coturn/coturn:latest',
      '-n',
      '--lt-cred-mech',
      `--user=${TURN_USER}:${TURN_PASSWORD}`,
      '--realm=shopping.lab',
      '--fingerprint',
      '--listening-ip=0.0.0.0',
      `--listening-port=${TURN_PORT}`,
      `--relay-ip=${hostIp}`,
      '--min-port=49200',
      '--max-port=49240',
      '--no-cli',
      '--no-tls',
      '-v',
    ]);
    await waitFor(async () => coturnLog().includes('Relay ports initialization done'), 15_000, 'coturn startup');

    // 2. Build and start a production preview on its own port for PWA/offline checks.
    console.log('Building production PWA…');
    const build = spawnSync('bun', ['run', 'build'], { cwd: ROOT, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`Production build failed:\n${build.stdout}\n${build.stderr}`);
    const startPreview = async () => {
      if (await isUp(PWA_URL)) return;
      preview = spawn(viteBin, ['preview', '--host', '0.0.0.0', '--port', String(PWA_PORT), '--strictPort'], {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
      });
      await waitFor(() => isUp(PWA_URL), 15_000, 'production preview');
    };
    stopPreview = async () => {
      const running = preview;
      preview = null;
      if (!running) return;
      stopProcess(running);
      await waitFor(async () => !(await isUp(PWA_URL)), 7_000, 'preview server to stop');
    };
    await startPreview();

    // 3. Fresh Android emulator container.
    console.log('Starting fresh Android 14 emulator container…');
    docker(['rm', '-f', ANDROID_CONTAINER], true);
    docker([
      'run',
      '-d',
      '--name',
      ANDROID_CONTAINER,
      '--device',
      '/dev/kvm',
      '-p',
      '5555:5555',
      '-p',
      '4723:4723',
      '-e',
      'USER_BEHAVIOR_ANALYTICS=false',
      '-e',
      'APPIUM=true',
      '-e',
      'EMULATOR_HEADLESS=true',
      '-e',
      'EMULATOR_DEVICE=Pixel 8',
      '-e',
      'EMULATOR_DATA_PARTITION=4096m',
      '-e',
      'EMULATOR_GPU=swiftshader_indirect',
      '-e',
      'EMULATOR_ADDITIONAL_ARGS=-no-window -no-snapshot -camera-back emulated -camera-front emulated',
      '-e',
      'WEB_VNC=false',
      '-e',
      'WEB_LOG=false',
      'budtmo/docker-android:emulator_14.0',
    ]);
    await waitFor(
      async () =>
        docker(['exec', ANDROID_CONTAINER, 'sh', '-c', 'cat /home/androidusr/device_status'], true).output.trim() ===
        'READY',
      180_000,
      'Android emulator READY (check docker logs if this times out)',
      1000,
    );
    spawnSync(ADB, ['connect', SERIAL], { encoding: 'utf8' });
    await waitFor(
      async () => spawnSync(ADB, ['-s', SERIAL, 'get-state'], { encoding: 'utf8' }).stdout.trim() === 'device',
      15_000,
      'adb device',
    );
    const androidVersion = adb('shell', 'getprop', 'ro.build.version.release').trim();
    const deviceModel = adb('shell', 'getprop', 'ro.product.model').trim();
    for (const port of ['4300', '8787', String(PWA_PORT)]) adb('reverse', `tcp:${port}`, `tcp:${port}`);
    adb('forward', 'tcp:9222', 'localabstract:chrome_devtools_remote');

    let appiumInfo: { version?: string; ready: boolean } = { ready: false };
    await waitFor(async () => {
      const status = await fetchJson<{ value?: { ready?: boolean; build?: { version?: string } } }>(
        `${APPIUM_URL}/status`,
      );
      if (status?.value?.ready) {
        appiumInfo = { ready: true, version: status.value.build?.version };
        return true;
      }
      return false;
    }, 30_000, 'built-in Appium server');

    // 4. Open Chrome for the first time and get to the dev app.
    console.log('Launching Chrome on Android and opening the dev app…');
    await launchChromeAt(DEV_URL);
    androidBrowser = await chromium.connectOverCDP(CDP_URL);
    const androidDevPage = await pageForUrl(androidBrowser, DEV_URL);
    const androidErrors = collectPageErrors(androidDevPage);

    const userAgent = await androidDevPage.evaluate(() => navigator.userAgent);
    if (!/Android/i.test(userAgent)) throw new Error(`Android Chrome UA not detected: ${userAgent}`);
    const chromeVersion = /Chrome\/([\d.]+)/.exec(userAgent)?.[1] ?? 'unknown';
    if (!chromeVersion.startsWith('113.')) {
      console.log(`  note: expected Chrome 113 from the image, got ${chromeVersion}`);
    }

    await androidDevPage.evaluate((cfg) => {
      localStorage.setItem('shopping-lab-config-v1', JSON.stringify(cfg));
    }, config);
    await androidDevPage.reload();
    await androidDevPage.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 20_000 });
    const androidIdentity = (await androidDevPage.getByTestId('identity-name').innerText()).trim();
    const secureContext = await androidDevPage.evaluate(() => window.isSecureContext);
    const androidLocalNote = `Android offline note ${Date.now().toString(36)}`;
    const hostNote = `Host note ${Date.now().toString(36)}`;
    await addNote(androidDevPage, androidLocalNote);
    console.log(`  Android Chrome ${chromeVersion}, Android ${androidVersion}, identity ${androidIdentity}`);

    // 5. Desktop host joins the same local relay and exchanges notes via TURN/TCP.
    hostBrowser = await chromium.launch();
    const hostContext = await hostBrowser.newContext({ viewport: { width: 1280, height: 1000 } });
    await hostContext.addInitScript((cfg) => {
      localStorage.setItem('shopping-lab-config-v1', JSON.stringify(cfg));
    }, config);
    const host = await hostContext.newPage();
    const hostErrors = collectPageErrors(host);
    await openReady(host, 'https://127.0.0.1:4300/');
    await addNote(host, hostNote);
    const inviteLink = await createInvite(host);
    const androidInviteLink = inviteLink.replace('127.0.0.1', 'localhost');
    console.log('  Invite created. Joining from Android Chrome…');
    await androidDevPage.goto(androidInviteLink);
    await expect(androidDevPage.getByTestId('join-preview')).toContainText('You have been invited');
    await androidDevPage.getByTestId('join-invite').click();
    await expect(androidDevPage.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', {
      timeout: 25_000,
    });
    await expect(host.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 25_000 });
    await expect(host.getByTestId('route')).toContainText('relay', { timeout: 8_000 });
    await expect(androidDevPage.getByTestId('route')).toContainText('relay', { timeout: 8_000 });
    await expect(host.getByTestId('note-item').filter({ hasText: androidLocalNote })).toHaveAttribute(
      'data-received',
      'true',
    );
    await expect(androidDevPage.getByTestId('note-item').filter({ hasText: hostNote })).toHaveAttribute(
      'data-received',
      'true',
    );
    const liveNote = `Live from Android ${Date.now().toString(36)}`;
    await addNote(androidDevPage, liveNote);
    await expect(host.getByTestId('note-item').filter({ hasText: liveNote })).toHaveAttribute(
      'data-received',
      'true',
      { timeout: 8_000 },
    );
    const hostRoute = (await host.getByTestId('route').innerText()).trim();
    const androidRoute = (await androidDevPage.getByTestId('route').innerText()).trim();
    const hostRtt = (await host.getByTestId('latency').innerText()).trim();
    const androidRtt = (await androidDevPage.getByTestId('latency').innerText()).trim();
    await androidDevPage.getByTestId('connected-banner').scrollIntoViewIfNeeded();
    const connectedScreenshot = screenshot('android-turn-connected.png');
    console.log(`  Connected: host=${hostRoute}, android=${androidRoute}, RTT host=${hostRtt} android=${androidRtt}`);

    // 6. Background / resume behavior.
    adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
    await sleep(1_500);
    const focusAfterHome = currentFocus();
    await sleep(3_500);
    const phaseAfterBackground = await androidDevPage
      .getByTestId('session-phase')
      .getAttribute('data-phase')
      .catch(() => 'unavailable');
    const hostPhaseAfterBackground = await host.getByTestId('session-phase').getAttribute('data-phase');
    adb('shell', 'am', 'start', '-n', 'com.android.chrome/com.google.android.apps.chrome.Main');
    await sleep(2_000);
    const focusAfterResume = currentFocus();
    const phaseAfterResume = await androidDevPage
      .getByTestId('session-phase')
      .getAttribute('data-phase')
      .catch(() => 'unavailable');
    console.log(
      `  Background: focus=${focusAfterHome}; after 5s host=${hostPhaseAfterBackground}, android=${phaseAfterBackground}; after resume=${phaseAfterResume}`,
    );

    // 7. Production PWA: service worker, offline reload with the server stopped.
    console.log('Checking production PWA and offline reload on Android Chrome…');
    await androidDevPage.goto(PWA_URL);
    await androidDevPage.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 20_000 });
    const pwaIdentity = (await androidDevPage.getByTestId('identity-name').innerText()).trim();
    const pwaNote = `Android PWA note ${Date.now().toString(36)}`;
    await addNote(androidDevPage, pwaNote);
    await androidDevPage.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await androidDevPage.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15_000 });
    const swInfo = await androidDevPage.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return {
        scope: registration.scope,
        scriptURL: registration.active?.scriptURL ?? '',
        state: registration.active?.state ?? '',
        controller: Boolean(navigator.serviceWorker.controller),
      };
    });
    await stopPreview();
    await androidDevPage.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
    await androidDevPage.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 20_000 });
    await expect(androidDevPage.getByTestId('note-item').filter({ hasText: pwaNote })).toHaveCount(1);
    const offlineUsesController = await androidDevPage.evaluate(() => Boolean(navigator.serviceWorker.controller));
    const offlineAddedNote = `Added offline ${Date.now().toString(36)}`;
    await addNote(androidDevPage, offlineAddedNote);
    await androidDevPage.evaluate(() => window.scrollTo(0, 0));
    const offlineScreenshot = screenshot('android-pwa-offline.png');
    console.log(`  Offline reload passed. Service worker scope: ${swInfo.scope}`);

    // 8. Install app and launch it in standalone mode.
    console.log('Installing the PWA through Chrome and launching it from the home screen…');
    await startPreview();
    adb(
      'shell',
      'am',
      'start',
      '-n',
      'com.android.chrome/com.google.android.apps.chrome.Main',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      PWA_URL,
    );
    await sleep(2_500);
    if (!(await tapResourceId('com.android.chrome:id/menu_button'))) {
      throw new Error('Chrome menu button not found in UI hierarchy.');
    }
    await tapText('Install app');
    await tapText('Install');
    await tapText('Add to home screen');
    await sleep(2_500);
    adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
    await sleep(1_500);
    const homeXml = dumpUi();
    const shopLabIcon = findUiNode(homeXml, (node) => node.text === 'Shop Lab');
    if (!shopLabIcon) {
      const texts = [...homeXml.matchAll(/\btext="([^"]+)"/g)].map((match) => match[1]).slice(0, 30);
      throw new Error(`Installed "Shop Lab" icon was not found on the home screen. Visible: ${texts.join(' | ')}`);
    }
    tapNode(shopLabIcon);
    await waitFor(async () => currentFocus().includes('WebappActivity'), 15_000, 'installed PWA WebappActivity');
    await waitFor(async () => (await standalonePage(androidBrowser!)) !== null, 15_000, 'standalone page target');
    const installedPage = (await standalonePage(androidBrowser!))!;
    await installedPage.locator('[data-testid="db-status"][data-ready="true"]').waitFor({ timeout: 20_000 });
    const standaloneMode = await installedPage.evaluate(() => matchMedia('(display-mode: standalone)').matches);
    const installedPersisted = (await installedPage.getByTestId('persist-status').innerText()).trim();
    await expect(installedPage.getByTestId('note-item').filter({ hasText: offlineAddedNote })).toHaveCount(1);
    await installedPage.evaluate(() => window.scrollTo(0, 0));
    const installedScreenshot = screenshot('android-installed.png');
    console.log(`  Installed PWA launched in WebappActivity (standalone=${standaloneMode}, storage=${installedPersisted}).`);

    // 9. Scanner/camera path on Android Chrome.
    console.log('Starting the scanner on Android (camera permission + getUserMedia)…');
    adbTry('shell', 'pm', 'grant', 'com.android.chrome', 'android.permission.CAMERA');
    let cameraPermissionGranted = false;
    try {
      await installedPage.context().grantPermissions(['camera'], { origin: PWA_ORIGIN });
      cameraPermissionGranted = true;
    } catch {
      // Fall back to dismissing Chrome's site permission prompt below.
    }
    await installedPage.getByTestId('scan-qr').click();
    await expect(installedPage.getByTestId('scanner-modal')).toBeVisible({ timeout: 10_000 });
    let scannerIssue: string | null = null;
    let cameraTrackInfo: { label: string; readyState: string; width: number; height: number } | null = null;
    const scanStarted = Date.now();
    while (Date.now() - scanStarted < 15_000) {
      const state = await installedPage.evaluate(() => {
        const video = document.querySelector('video') as HTMLVideoElement | null;
        const stream = video?.srcObject instanceof MediaStream ? video.srcObject : null;
        const track = stream?.getVideoTracks()[0];
        const settings = track?.getSettings();
        return {
          error: document.querySelector('.scanner-message')?.textContent?.trim() ?? null,
          track: track
            ? {
                label: track.label,
                readyState: track.readyState,
                width: settings?.width ?? video?.videoWidth ?? 0,
                height: settings?.height ?? video?.videoHeight ?? 0,
              }
            : null,
        };
      });
      if (state.error) {
        scannerIssue = state.error;
        break;
      }
      if (state.track?.readyState === 'live') {
        cameraTrackInfo = state.track;
        break;
      }
      // Handle a still-visible Chrome site permission prompt if CDP granting was unavailable.
      const allow = findUiNode(
        dumpUi(),
        (node) => node.text === 'Allow' || node.text === 'While using the app' || node.text === 'Only this time',
      );
      if (allow) {
        tapNode(allow);
        cameraPermissionGranted = true;
      }
      await sleep(500);
    }
    if (scannerIssue) throw new Error(`Android scanner error: ${scannerIssue}`);
    if (!cameraTrackInfo) throw new Error('Android camera track did not become live in the scanner.');
    const scannerScreenshot = screenshot('android-scanner.png');
    await installedPage.getByRole('button', { name: 'Close scanner' }).click();
    console.log(`  Camera track live: ${cameraTrackInfo.label} (${cameraTrackInfo.width}x${cameraTrackInfo.height})`);

    const pageErrors = [...hostErrors, ...androidErrors];
    if (pageErrors.length > 0) throw new Error(`Page errors: ${pageErrors.join('; ')}`);

    const coturn = coturnLog();
    const turnAllocations = (coturn.match(/allocation new/g) ?? []).length;
    const evidence = {
      verifiedAt: new Date().toISOString(),
      environment: {
        android: `${androidVersion} (${deviceModel})`,
        chrome: chromeVersion,
        userAgent,
        androidContainer: 'budtmo/docker-android:emulator_14.0',
        appium: appiumInfo,
        hostIp,
        turnUrl,
        iceTransportPolicy: 'relay',
      },
      results: {
        chromeLoad: { passed: true, secureContext, androidIdentity },
        devInviteHandshake: {
          passed: true,
          routeHost: hostRoute,
          routeAndroid: androidRoute,
          rttHost: hostRtt,
          rttAndroid: androidRtt,
          hostNoteReceivedByAndroid: hostNote,
          androidNoteReceivedByHost: androidLocalNote,
          liveAndroidNoteReceivedByHost: liveNote,
        },
        background: {
          observed: true,
          focusAfterHome,
          focusAfterResume,
          hostPhaseAfterFiveSeconds: hostPhaseAfterBackground,
          androidPhaseAfterFiveSeconds: phaseAfterBackground,
          androidPhaseAfterResume: phaseAfterResume,
          caveat:
            'Verified in the emulator with Chrome DevTools attached; a closed app or a real device under memory pressure can still be suspended. Closed-app background sync is not supported.',
        },
        productionPwa: {
          passed: true,
          serviceWorker: swInfo,
          offlineReloadWithPreviewStopped: true,
          offlineNotePersisted: pwaNote,
          offlineNoteAdded: offlineAddedNote,
          identityPreserved: (await installedPage.getByTestId('identity-name').innerText()).trim() === pwaIdentity,
          installedFromChromeMenu: true,
          launchComponent: currentFocus(),
          standaloneDisplayMode: standaloneMode,
          storageAfterInstall: installedPersisted,
          installedDataPersisted: true,
        },
        scanner: {
          scannerOpened: true,
          cameraPermissionGranted,
          cameraTrackLive: Boolean(cameraTrackInfo),
          cameraTrack: cameraTrackInfo,
          qrDecodedWithPhysicalAndroidCamera: false,
          note: 'Android camera permission + getUserMedia + ZXing scanner startup were verified on the emulated Android camera. Decoding a QR through a physical Android camera is still an open hardware check.',
        },
        coturn: { allocations: turnAllocations, transport: 'TCP' },
      },
      screenshots: { connectedScreenshot, offlineScreenshot, installedScreenshot, scannerScreenshot },
      pageErrors,
    };
    const evidencePath = resolve(ROOT, 'docs/verification/android-result.json');
    await mkdir(dirname(evidencePath), { recursive: true });
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log('\nAndroid verification PASSED');
    console.log(`  Chrome ${chromeVersion} on Android ${androidVersion}; Appium ${appiumInfo.version ?? 'unknown'} ready`);
    console.log(`  TURN/TCP route: ${hostRoute} / ${androidRoute}; RTT ${hostRtt} / ${androidRtt}`);
    console.log(`  PWA offline reload: passed; installed standalone: ${standaloneMode}; storage: ${installedPersisted}`);
    console.log(`  Camera track: ${cameraTrackInfo.label} (${cameraTrackInfo.width}x${cameraTrackInfo.height})`);
    console.log('  Evidence: docs/verification/android-result.json');
  } catch (error) {
    failed = true;
    console.error('\nAndroid verification FAILED');
    console.error(error instanceof Error ? error.message : error);
    console.error(`Current focus: ${adbTry('shell', 'dumpsys', 'window').stdout.split('\n').find((line) => line.includes('mCurrentFocus')) ?? 'unknown'}`);
    const visible = [...dumpUi().matchAll(/\btext="([^"]+)"/g)].map((match) => match[1]).slice(0, 25);
    if (visible.length > 0) console.error(`Visible UI text: ${visible.join(' | ')}`);
    console.error(`Android container logs tail:\n${docker(['logs', '--tail', '20', ANDROID_CONTAINER], true).output}`);
  } finally {
    if (hostBrowser) await hostBrowser.close().catch(() => {});
    if (androidBrowser) await androidBrowser.close().catch(() => {});
    await stopPreview().catch(() => {});
    for (const child of children) stopProcess(child);
    docker(['rm', '-f', ANDROID_CONTAINER], true);
    docker(['rm', '-f', COTURN_CONTAINER], true);
  }

  if (failed) process.exitCode = 1;
}

await main();
