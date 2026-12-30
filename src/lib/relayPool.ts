import type { Event } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';

export type RelayConnectionState = 'connecting' | 'open' | 'closed';

export interface RelayStatus {
  url: string;
  state: RelayConnectionState;
  detail?: string;
}

interface RelayEntry {
  url: string;
  ws: WebSocket | null;
  state: RelayConnectionState;
  detail?: string;
  retryTimer: ReturnType<typeof setTimeout> | null;
  attempt: number;
  wasOpen: boolean;
}

export interface RelayPoolOptions {
  urls: string[];
  filter: Filter;
  onEvent: (event: Event) => void;
  onStatus: (statuses: RelayStatus[]) => void;
  reconnect?: boolean;
}

/**
 * Minimal Nostr relay client for ephemeral WebRTC signaling events.
 * It subscribes to one filter on every relay and publishes to every open relay.
 */
export class RelayPool {
  private readonly entries = new Map<string, RelayEntry>();
  private readonly subscriptionId = `lab-${Math.random().toString(36).slice(2, 10)}`;
  private readonly reconnect: boolean;
  private stopped = false;
  private statusWaiters: Array<() => void> = [];
  private readonly onEvent: (event: Event) => void;
  private readonly onStatus: (statuses: RelayStatus[]) => void;

  constructor(private readonly options: RelayPoolOptions) {
    this.onEvent = options.onEvent;
    this.onStatus = options.onStatus;
    this.reconnect = options.reconnect ?? true;
    for (const rawUrl of [...new Set(options.urls)]) {
      const url = rawUrl.trim();
      if (!/^wss?:\/\//i.test(url)) continue;
      this.entries.set(url, {
        url,
        ws: null,
        state: 'closed',
        retryTimer: null,
        attempt: 0,
        wasOpen: false,
      });
    }
  }

  connect(): void {
    if (this.stopped) return;
    for (const entry of this.entries.values()) this.open(entry);
  }

  getStatuses(): RelayStatus[] {
    return [...this.entries.values()].map((entry) => ({
      url: entry.url,
      state: entry.state,
      detail: entry.detail,
    }));
  }

  hasOpenRelay(): boolean {
    return [...this.entries.values()].some((entry) => entry.state === 'open');
  }

  waitForAnyOpen(timeoutMs: number): Promise<boolean> {
    if (this.hasOpenRelay()) return Promise.resolve(true);
    if (this.stopped || this.entries.size === 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.statusWaiters = this.statusWaiters.filter((waiter) => waiter !== check);
        resolve(value);
      };
      const check = () => {
        if (this.hasOpenRelay()) finish(true);
      };
      const timer = setTimeout(() => finish(this.hasOpenRelay()), timeoutMs);
      this.statusWaiters.push(check);
      check();
    });
  }

  async publish(event: Event): Promise<number> {
    if (this.stopped) return 0;
    await this.waitForAnyOpen(5000);
    if (this.stopped) return 0;
    const message = JSON.stringify(['EVENT', event]);
    let sent = 0;
    for (const entry of this.entries.values()) {
      if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        try {
          entry.ws.send(message);
          sent += 1;
        } catch {
          entry.detail = 'Could not send to relay';
        }
      }
    }
    return sent;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const entry of this.entries.values()) {
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
      const ws = entry.ws;
      entry.ws = null;
      entry.state = 'closed';
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(['CLOSE', this.subscriptionId]));
          }
        } catch {
          // The socket is already going away.
        }
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // Ignore close errors during teardown.
        }
      }
    }
    this.statusWaiters.forEach((waiter) => waiter());
    this.emitStatus();
  }

  private open(entry: RelayEntry): void {
    if (this.stopped || entry.ws) return;
    entry.state = 'connecting';
    entry.detail = undefined;
    this.emitStatus();

    let ws: WebSocket;
    try {
      ws = new WebSocket(entry.url);
    } catch {
      entry.state = 'closed';
      entry.detail = 'Invalid relay URL';
      this.emitStatus();
      this.scheduleReconnect(entry);
      return;
    }
    entry.ws = ws;

    ws.onopen = () => {
      if (this.stopped || entry.ws !== ws) return;
      entry.state = 'open';
      entry.attempt = 0;
      entry.wasOpen = true;
      entry.detail = undefined;
      try {
        ws.send(JSON.stringify(['REQ', this.subscriptionId, this.options.filter]));
      } catch {
        entry.detail = 'Could not subscribe on relay';
      }
      this.emitStatus();
    };

    ws.onmessage = (message) => {
      if (this.stopped || entry.ws !== ws) return;
      this.handleMessage(entry, message.data);
    };

    ws.onerror = () => {
      if (this.stopped || entry.ws !== ws) return;
      entry.detail = 'Connection failed';
    };

    ws.onclose = () => {
      if (this.stopped || entry.ws !== ws) return;
      entry.ws = null;
      entry.state = 'closed';
      this.emitStatus();
      this.scheduleReconnect(entry);
    };
  }

  private handleMessage(entry: RelayEntry, raw: unknown): void {
    if (typeof raw !== 'string') return;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    const [type, ...rest] = data;
    if (type === 'EVENT' && rest[0] === this.subscriptionId) {
      const event = rest[1] as Partial<Event> | undefined;
      if (
        event &&
        typeof event.id === 'string' &&
        typeof event.pubkey === 'string' &&
        typeof event.sig === 'string' &&
        typeof event.kind === 'number' &&
        typeof event.content === 'string' &&
        Array.isArray(event.tags)
      ) {
        this.onEvent(event as Event);
      }
      return;
    }
    if (type === 'OK' && rest[1] === false) {
      entry.detail = `Relay rejected an event${typeof rest[2] === 'string' && rest[2] ? `: ${rest[2]}` : ''}`;
      this.emitStatus();
      return;
    }
    if (type === 'NOTICE' && typeof rest[0] === 'string' && rest[0].trim()) {
      entry.detail = rest[0].slice(0, 120);
      this.emitStatus();
    }
  }

  private scheduleReconnect(entry: RelayEntry): void {
    if (this.stopped || !this.reconnect || entry.retryTimer) return;
    entry.attempt += 1;
    const delay = Math.min(1200 + entry.attempt * 600, 5000);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      this.open(entry);
    }, delay);
  }

  private emitStatus(): void {
    const statuses = this.getStatuses();
    this.onStatus(statuses);
    for (const waiter of [...this.statusWaiters]) waiter();
  }
}
