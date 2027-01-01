import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';

function run(cmd: string, args: string[], opts: { stdio?: any; env?: NodeJS.ProcessEnv } = {}) {
  return spawn(cmd, args, { stdio: 'inherit', ...opts });
}

const compose = spawnSync('docker', ['compose', 'up', '-d'], { stdio: 'inherit' });
if (compose.status !== 0) process.exit(compose.status ?? 1);

const nets = os.networkInterfaces();
const lan = Object.values(nets).flat().find((n:any)=>n && n.family==='IPv4' && !n.internal)?.address || 'localhost';
const host = process.env.DEV_HOST ?? lan;

const env = {
  ...process.env,
  VITE_DEFAULT_RELAYS: process.env.VITE_DEFAULT_RELAYS ?? `wss://${host}:8787`,
  VITE_DEFAULT_STUN: process.env.VITE_DEFAULT_STUN ?? `stun:${host}:3478`,
  VITE_TURN_URL: process.env.VITE_TURN_URL ?? `turn:${host}:3478?transport=udp`,
  VITE_TURN_USERNAME: process.env.VITE_TURN_USERNAME ?? 'lab',
  VITE_TURN_CREDENTIAL: process.env.VITE_TURN_CREDENTIAL ?? 'lab',
  RELAY_TLS_CERT: process.env.RELAY_TLS_CERT ?? 'infra/devcert/cert.pem',
  RELAY_TLS_KEY: process.env.RELAY_TLS_KEY ?? 'infra/devcert/key.pem',
};

const vite = run('bunx', ['vite', '--host', '0.0.0.0'], { env });

function shutdown() {
  try { vite.kill('SIGTERM'); } catch {}
  spawnSync('docker', ['compose', 'stop'], { stdio: 'inherit' });
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
vite.on('exit', (code) => {
  spawnSync('docker', ['compose', 'stop'], { stdio: 'inherit' });
  process.exit(code ?? 0);
});
