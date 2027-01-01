/**
 * Verifies a real TURN relay path for the browser lab.
 *
 * - Starts a local coturn Docker container (host network, loopback relay).
 * - Starts the local Nostr test relay and Vite dev server if they are not already running.
 * - Opens two Chromium contexts with iceTransportPolicy = 'relay' and a TURN-only ICE config.
 * - Completes an invite join and note transfer, then reads the selected ICE candidate pair.
 *
 * Requires Docker with the `coturn/coturn` image available. Run with: bun run verify:turn
 */
import { chromium, expect } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { addNote, collectPageErrors, createInvite, openReady } from '../tests/e2e/helpers';

const ROOT = resolve(import.meta.dir, '..');
const CONTAINER = 'shopping-lab-coturn-verify';
const TURN_PORT = 3479;
const TURN_USER = 'lab';
const TURN_PASSWORD = 'secret';
const APP_URL = 'https://127.0.0.1:4300/';
const RELAY_HEALTH_URL = 'http://127.0.0.1:8787/health';
const TURN_CONFIG = {
  relays: ['ws://127.0.0.1:8787'],
  stunUrls: [],
  turnUrl: `turn:127.0.0.1:${TURN_PORT}`,
  turnUsername: TURN_USER,
  turnCredential: TURN_PASSWORD,
  forceRelay: true,
};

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

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(250);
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
      // Process is already gone.
    }
  }
}

function coturnLog(): string {
  const result = docker(['exec', CONTAINER, 'sh', '-c', 'cat /var/tmp/turn_1_*.log'], true);
  return result.output;
}

async function main(): Promise<void> {
  const dockerVersion = docker(['version', '--format', '{{.Server.Version}}'], true);
  if (!dockerVersion.ok) throw new Error('Docker is not available. Start Docker before running verify:turn.');

  const children: ChildProcess[] = [];
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  let failed = false;

  try {
    if (!(await isUp(RELAY_HEALTH_URL))) {
      console.log('Starting local Nostr test relay…');
      children.push(startProcess('bun', ['run', 'relay'], 'relay'));
      await waitFor(() => isUp(RELAY_HEALTH_URL), 10_000, 'local Nostr relay');
    }
    if (!(await isUp(APP_URL))) {
      console.log('Starting Vite dev server…');
      children.push(startProcess('bun', ['run', 'dev'], 'vite'));
      await waitFor(() => isUp(APP_URL), 20_000, 'Vite dev server');
    }

    console.log('Starting coturn container…');
    docker(['rm', '-f', CONTAINER], true);
    docker([
      'run',
      '-d',
      '--name',
      CONTAINER,
      '--network',
      'host',
      'coturn/coturn:latest',
      '-n',
      '--lt-cred-mech',
      `--user=${TURN_USER}:${TURN_PASSWORD}`,
      '--realm=shopping.lab',
      '--fingerprint',
      '--listening-ip=127.0.0.1',
      `--listening-port=${TURN_PORT}`,
      '--relay-ip=127.0.0.1',
      '--min-port=49200',
      '--max-port=49240',
      '--allow-loopback-peers',
      '--no-cli',
      '--no-tls',
      '-v',
    ]);
    await waitFor(
      async () => coturnLog().includes('Relay ports initialization done'),
      15_000,
      'coturn relay port initialization',
    );

    console.log('Running forced-relay browser handshake…');
    browser = await chromium.launch();
    const makeContext = async (viewport: { width: number; height: number }) => {
      const context = await browser!.newContext({ viewport });
      await context.addInitScript((config) => {
        window.localStorage.setItem('shopping-lab-config-v1', JSON.stringify(config));
      }, TURN_CONFIG);
      return context;
    };
    const hostContext = await makeContext({ width: 1280, height: 1000 });
    const guestContext = await makeContext({ width: 390, height: 844 });
    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    const pageErrors = [...collectPageErrors(host), ...collectPageErrors(guest)];

    await openReady(host, APP_URL);
    await addNote(host, 'TURN relay oat milk');
    await expect(host.getByTestId('route')).toContainText('TURN only (forced)');
    const link = await createInvite(host);
    await guest.goto(link);
    await guest.getByTestId('join-invite').click();

    await expect(guest.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 25_000 });
    await expect(host.getByTestId('session-phase')).toHaveAttribute('data-phase', 'connected', { timeout: 25_000 });
    await expect(host.getByTestId('route')).toContainText('relay', { timeout: 8_000 });
    await expect(guest.getByTestId('route')).toContainText('relay', { timeout: 8_000 });
    await expect(guest.getByTestId('note-item').filter({ hasText: 'TURN relay oat milk' })).toHaveAttribute(
      'data-received',
      'true',
    );
    await expect(host.getByTestId('session-logs')).toContainText('Selected ICE route: relay');

    const hostRoute = (await host.getByTestId('route').innerText()).trim();
    const guestRoute = (await guest.getByTestId('route').innerText()).trim();
    const logs = coturnLog();
    const allocations = (logs.match(/allocation new/g) ?? []).length;
    const successfulAllocates = (logs.match(/ALLOCATE processed, success/g) ?? []).length;
    const channelBinds = (logs.match(/CHANNEL_BIND processed, success/g) ?? []).length;
    const allocationLines = logs
      .split('\n')
      .filter((line) => line.includes('Local relay addr') || line.includes('allocation new'))
      .slice(0, 6);

    if (pageErrors.length > 0) throw new Error(`Page errors: ${pageErrors.join('; ')}`);
    if (allocations < 2 || successfulAllocates < 2) {
      throw new Error('Coturn did not record allocations for both browser peers.');
    }

    await hostContext.close();
    await guestContext.close();

    console.log('\nTURN verification PASSED');
    console.log(`  host selected route:  ${hostRoute}`);
    console.log(`  guest selected route: ${guestRoute}`);
    console.log(`  coturn allocations:   ${allocations}`);
    console.log(`  successful ALLOCATE:  ${successfulAllocates}`);
    console.log(`  successful CHANNEL_BIND: ${channelBinds}`);
    for (const line of allocationLines) console.log(`  ${line}`);

    const evidence = {
      verifiedAt: new Date().toISOString(),
      environment: {
        docker: dockerVersion.output,
        coturn: 'coturn/coturn:latest',
        chromium: browser.version(),
        iceTransportPolicy: 'relay',
        turnUrl: TURN_CONFIG.turnUrl,
      },
      result: 'passed',
      hostRoute,
      guestRoute,
      noteTransferred: true,
      coturn: { allocations, successfulAllocates, channelBinds, allocationLines },
      pageErrors,
    };
    const target = resolve(ROOT, 'docs/verification/turn-result.json');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`  evidence written to docs/verification/turn-result.json`);
  } catch (error) {
    failed = true;
    console.error('\nTURN verification FAILED');
    console.error(error instanceof Error ? error.message : error);
    const logs = coturnLog();
    if (logs) console.error(`\nLast coturn log lines:\n${logs.split('\n').slice(-25).join('\n')}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const child of children) stopProcess(child);
    docker(['rm', '-f', CONTAINER], true);
  }

  if (failed) process.exitCode = 1;
}

await main();
