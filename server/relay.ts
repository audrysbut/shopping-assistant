import { readFileSync } from 'node:fs';
/**
 * Local Nostr test relay for the risk spike.
 *
 * It verifies event signatures and forwards matching events to current
 * subscribers, but stores nothing. Production uses public relays.
 *
 * Run with: bun run relay
 */
import type { ServerWebSocket } from 'bun';
import { verifyEvent } from 'nostr-tools/pure';
import type { Event, Filter } from 'nostr-tools';

interface ClientData {
  id: string;
  subscriptions: Map<string, Filter[]>;
}

type RelaySocket = ServerWebSocket<ClientData>;

const clients = new Set<RelaySocket>();
const port = Number(process.env.RELAY_PORT ?? 8787);
const hostname = process.env.RELAY_HOST ?? '0.0.0.0';

function matchesFilter(filter: Filter, event: Event): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (typeof filter.since === 'number' && event.created_at < filter.since) return false;
  if (typeof filter.until === 'number' && event.created_at > filter.until) return false;

  for (const [key, rawValues] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(rawValues)) continue;
    const tagName = key.slice(1);
    const wanted = new Set(rawValues.map(String));
    if (!event.tags.some((tag) => tag[0] === tagName && wanted.has(tag[1]))) return false;
  }
  return true;
}

function sendJson(socket: RelaySocket, value: unknown): void {
  try {
    socket.send(JSON.stringify(value));
  } catch {
    // The socket is closing; close handler will clean up subscriptions.
  }
}

function broadcast(event: Event): number {
  let delivered = 0;
  for (const client of clients) {
    for (const [subId, filters] of client.data.subscriptions) {
      if (filters.some((filter) => matchesFilter(filter, event))) {
        sendJson(client, ['EVENT', subId, event]);
        delivered += 1;
      }
    }
  }
  return delivered;
}

function isEvent(value: unknown): value is Event {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.id === 'string' &&
    typeof event.pubkey === 'string' &&
    typeof event.created_at === 'number' &&
    typeof event.kind === 'number' &&
    typeof event.content === 'string' &&
    typeof event.sig === 'string' &&
    Array.isArray(event.tags) &&
    event.tags.every((tag) => Array.isArray(tag) && tag.every((part) => typeof part === 'string'))
  );
}

function handleMessage(socket: RelaySocket, raw: string | Buffer): void {
  let data: unknown;
  try {
    data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    sendJson(socket, ['NOTICE', 'invalid: message was not JSON']);
    return;
  }
  if (!Array.isArray(data)) return;
  const [type, ...rest] = data;

  if (type === 'REQ') {
    const [subId, ...filters] = rest;
    if (typeof subId !== 'string' || subId.length === 0 || subId.length > 64) {
      sendJson(socket, ['NOTICE', 'invalid: REQ needs a subscription id']);
      return;
    }
    const validFilters = filters.filter((filter): filter is Filter => Boolean(filter) && typeof filter === 'object');
    socket.data.subscriptions.set(subId, validFilters);
    // This relay is ephemeral-only, so there is no stored history to replay.
    sendJson(socket, ['EOSE', subId]);
    return;
  }

  if (type === 'CLOSE') {
    if (typeof rest[0] === 'string') socket.data.subscriptions.delete(rest[0]);
    return;
  }

  if (type === 'EVENT') {
    const event = rest[0];
    if (!isEvent(event)) {
      sendJson(socket, ['OK', '', false, 'invalid: malformed event']);
      return;
    }
    let valid = false;
    try {
      valid = verifyEvent(event);
    } catch {
      valid = false;
    }
    if (!valid) {
      sendJson(socket, ['OK', event.id, false, 'invalid: bad signature or event id']);
      return;
    }
    const ephemeral = event.kind >= 20_000 && event.kind < 30_000;
    if (!ephemeral) {
      // Keep the test relay strictly non-storing and scoped to signaling.
      sendJson(socket, ['OK', event.id, false, 'blocked: this test relay only forwards ephemeral events']);
      return;
    }
    const delivered = broadcast(event);
    sendJson(socket, ['OK', event.id, true, delivered > 0 ? '' : 'accepted: no current subscribers']);
    return;
  }

  if (type === 'PING') {
    sendJson(socket, ['PONG', rest[0] ?? '']);
  }
}

const tlsCertPath = process.env.RELAY_TLS_CERT;
const tlsKeyPath = process.env.RELAY_TLS_KEY;
const tls = tlsCertPath && tlsKeyPath ? { cert: readFileSync(tlsCertPath), key: readFileSync(tlsKeyPath) } : undefined;

const server = Bun.serve<ClientData>({
  port,
  hostname,
  ...(tls ? { tls } : {}),
  fetch(request, serverInstance) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        mode: 'ephemeral-test-relay',
        clients: clients.size,
        subscriptions: [...clients].reduce((total, client) => total + client.data.subscriptions.size, 0),
      });
    }
    if (url.pathname === '/' || url.pathname === '/ws') {
      const upgraded = serverInstance.upgrade(request, {
        data: { id: crypto.randomUUID(), subscriptions: new Map() },
      });
      if (upgraded) return undefined;
    }
    return new Response('Nostr test relay WebSocket endpoint. Try /health.', { status: 404 });
  },
  websocket: {
    maxPayloadLength: 256 * 1024,
    idleTimeout: 120,
    open(socket) {
      clients.add(socket);
      console.log(`[relay] client connected (${clients.size} active)`);
    },
    message(socket, message) {
      handleMessage(socket, message);
    },
    close(socket) {
      clients.delete(socket);
      console.log(`[relay] client disconnected (${clients.size} active)`);
    },
  },
});

console.log(`[relay] ephemeral Nostr test relay listening on ws://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${server.port}`);

function shutdown(): void {
  for (const client of clients) {
    try {
      client.close();
    } catch {
      // Ignore.
    }
  }
  server.stop(true);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
