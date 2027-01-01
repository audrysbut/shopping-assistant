export type Route =
  | { name: 'lists' }
  | { name: 'list'; listId: string }
  | { name: 'settings' }
  | { name: 'lab' }
  | { name: 'join-list'; listId: string; token: string }
  | { name: 'pair'; token: string };

export function parseRoute(hash: string): Route {
  if (hash.startsWith('#/lab') || hash.startsWith('#/invite/')) return { name: 'lab' };
  if (hash.startsWith('#/settings')) return { name: 'settings' };
  const join = hash.match(/^#\/join-list\/([^/]+)\/([^/]+)/);
  if (join) return { name: 'join-list', listId: decodeURIComponent(join[1]), token: decodeURIComponent(join[2]) };
  const pair = hash.match(/^#\/pair\/([^/]+)/);
  if (pair) return { name: 'pair', token: decodeURIComponent(pair[1]) };
  const match = hash.match(/^#\/list\/([^/]+)/);
  if (match) return { name: 'list', listId: decodeURIComponent(match[1]) };
  return { name: 'lists' };
}

export function nav(hash: string): void {
  window.location.hash = hash;
}

export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}
