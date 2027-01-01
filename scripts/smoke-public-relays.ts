/**
 * Checks whether public Nostr relays accept our ephemeral signaling events and
 * forward them to a current subscriber. Uses plaintext test content only.
 *
 * Run with: bun run smoke:relays
 * Override relays with: NOSTR_RELAYS="wss://a,wss://b" bun run smoke:relays
 */
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools';
import { PUBLIC_RELAYS } from '../src/lib/config';

const SIGNAL_KIND = 25050;
const TIMEOUT_MS = Number(process.env.RELAY_SMOKE_TIMEOUT_MS ?? 12_000);
const relays = (process.env.NOSTR_RELAYS ?? PUBLIC_RELAYS.join(','))
  .split(',')
  .map((relay) => relay.trim())
  .filter(Boolean);

interface RelayResult {
  url: string;
  wsConnected: boolean;
  eose: boolean;
  accepted: boolean | null;
  delivered: boolean;
  latencyMs: number | null;
  detail: string;
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function checkRelay(url: string): Promise<RelayResult> {
  return new Promise((resolve) => {
    const result: RelayResult = {
      url,
      wsConnected: false,
      eose: false,
      accepted: null,
      delivered: false,
      latencyMs: null,
      detail: '',
    };
    const topic = `shopping-lab-smoke-${randomHex(8)}`;
    const subscriptionId = `smoke-${randomHex(4)}`;
    const subscriberKey = generateSecretKey();
    const subscriberPubkey = getPublicKey(subscriberKey);
    const publisherKey = generateSecretKey();
    const createdAt = Math.floor(Date.now() / 1000);
    const event: Event = finalizeEvent(
      {
        kind: SIGNAL_KIND,
        created_at: createdAt,
        tags: [
          ['d', topic],
          ['p', subscriberPubkey],
        ],
        content: `shopping-assistant relay smoke ${new Date().toISOString()}`,
      },
      publisherKey,
    );

    let subscriber: WebSocket;
    let publisher: WebSocket;
    let publisherSent = false;
    let finished = false;
    let sentAt = 0;
    let pendingNotice = '';

    const finish = (detail?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (detail) result.detail = detail;
      try {
        subscriber?.close();
      } catch {
        // Ignore close errors.
      }
      try {
        publisher?.close();
      } catch {
        // Ignore close errors.
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish(
        !result.wsConnected
          ? 'Timed out while connecting'
          : result.accepted === false
            ? 'Publisher event was rejected'
            : result.delivered
              ? 'Delivered, but no OK was received before timeout'
              : pendingNotice || 'Timed out waiting for event delivery',
      );
    }, TIMEOUT_MS);

    try {
      subscriber = new WebSocket(url);
      publisher = new WebSocket(url);
    } catch (error) {
      finish(`Could not create WebSocket: ${String(error)}`);
      return;
    }

    let openCount = 0;
    const onOpen = (_socket: WebSocket, role: 'subscriber' | 'publisher') => {
      result.wsConnected = true;
      openCount += 1;
      if (role === 'subscriber') {
        subscriber.send(JSON.stringify(['REQ', subscriptionId, { kinds: [SIGNAL_KIND], '#d': [topic], since: createdAt - 60 }]));
      }
      if (openCount === 2 && result.eose && !publisherSent) {
        publisherSent = true;
        sentAt = performance.now();
        publisher.send(JSON.stringify(['EVENT', event]));
      }
    };

    subscriber.onopen = () => onOpen(subscriber, 'subscriber');
    publisher.onopen = () => onOpen(publisher, 'publisher');

    subscriber.onmessage = (message) => {
      let data: unknown;
      try {
        data = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      const [type, ...rest] = data;
      if (type === 'EOSE' && rest[0] === subscriptionId) {
        result.eose = true;
        if (openCount === 2 && !publisherSent) {
          publisherSent = true;
          sentAt = performance.now();
          publisher.send(JSON.stringify(['EVENT', event]));
        }
      } else if (type === 'EVENT' && rest[0] === subscriptionId) {
        const received = rest[1] as Event;
        if (received && verifyEvent(received) && received.id === event.id) {
          result.delivered = true;
          result.latencyMs = Math.round(performance.now() - sentAt);
          finish();
        }
      } else if (type === 'NOTICE' && typeof rest[0] === 'string') {
        pendingNotice = rest[0].slice(0, 160);
        result.detail = pendingNotice;
      } else if (type === 'CLOSED' && rest[0] === subscriptionId && typeof rest[1] === 'string') {
        pendingNotice = rest[1].slice(0, 160);
        finish(`Subscription closed: ${pendingNotice}`);
      }
    };

    publisher.onmessage = (message) => {
      let data: unknown;
      try {
        data = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      const [type, ...rest] = data;
      if (type === 'OK' && rest[0] === event.id) {
        result.accepted = rest[1] === true;
        if (!result.accepted) {
          finish(`Rejected: ${typeof rest[2] === 'string' ? rest[2].slice(0, 180) : 'no reason supplied'}`);
        } else if (result.delivered) {
          finish();
        }
      } else if (type === 'NOTICE' && typeof rest[0] === 'string') {
        pendingNotice = rest[0].slice(0, 160);
        result.detail = pendingNotice;
      } else if (type === 'CLOSED' && typeof rest[0] === 'string') {
        pendingNotice = rest[1].slice(0, 160);
      }
    };

    const onSocketFailure = (role: string) => () => {
      if (finished) return;
      finish(result.wsConnected ? `${role} socket closed before the check completed` : `${role} connection failed`);
    };
    subscriber.onerror = onSocketFailure('Subscriber');
    publisher.onerror = onSocketFailure('Publisher');
    subscriber.onclose = onSocketFailure('Subscriber');
    publisher.onclose = onSocketFailure('Publisher');
  });
}

console.log(`Checking ${relays.length} relay(s) with ephemeral kind ${SIGNAL_KIND}. Timeout ${TIMEOUT_MS} ms each.\n`);

const results: RelayResult[] = [];
for (const relay of relays) {
  const result = await checkRelay(relay);
  results.push(result);
  const passed = result.accepted === true && result.delivered;
  const summary = passed
    ? `PASS  delivered in ${result.latencyMs} ms`
    : `FAIL  ${result.detail || 'event was not accepted and delivered'}`;
  console.log(`${relay.padEnd(32)} ${summary}`);
}

const passedCount = results.filter((result) => result.accepted === true && result.delivered).length;
console.log(`\n${passedCount}/${results.length} relay(s) accepted and forwarded the ephemeral test event.`);
if (passedCount === 0) process.exitCode = 1;
