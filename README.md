# Shopping Assistant · Risk Lab (Phase 0)

A runnable, static React PWA that tests the riskiest assumptions behind the planned offline-first shopping assistant: local RxDB storage, QR/link invites, Nostr signaling, and direct WebRTC synchronization.

> **This is a feasibility spike, not the shopping assistant yet.** It has no accounts, shopping lists, owner approval, membership permissions, key rotation, backups, or tombstone cleanup. Lab notes are exchanged with any browser that joins the invite.

![Desktop view after two browsers connected over WebRTC](docs/screenshots/desktop-connected.png)

## What this spike proves

- **Local-first persistence:** RxDB with Dexie/IndexedDB stores an identity and lab notes; data survives reloads and a fully offline PWA reload.
- **Static PWA hosting:** the production build precaches the app shell and works under a GitHub Pages-style base path (`/shoping-assistant/`).
- **QR and link invites:** one fragment URL (no key in it) is shown as a QR, copyable link, and Android share target. Expired/invalid links are rejected.
- **Nostr signaling:** signed, NIP-44-encrypted, ephemeral WebRTC offers/answers/candidates travel over configurable relays. A local non-storing relay is included for deterministic tests.
- **Direct WebRTC data channel:** two separate browser contexts connect peer-to-peer, exchange notes written before connecting, then exchange live notes. RTT is measured over the channel.
- **No backend:** the site is static files; Nostr relays and STUN are external stateless services. Optional TURN fields are available for networks where direct connections fail.

The detailed findings, evidence, and remaining unknowns are in [docs/risk-assessment.md](docs/risk-assessment.md). The target production architecture is summarized in [docs/architecture.md](docs/architecture.md).

| Desktop, invite active | Mobile, connected |
| --- | --- |
| ![Desktop invite](docs/screenshots/desktop-invite.png) | ![Mobile connected](docs/screenshots/mobile-connected.png) |

## Quick start

Requirements: [Bun](https://bun.sh) 1.4+ (Chromium is installed automatically for the Playwright tests).

```bash
bun install
```

Start the local non-storing Nostr test relay and the Vite dev server in two terminals:

```bash
bun run relay
```

```bash
bun run dev
```

Open <https://localhost:4300>. The app defaults to public relays; for deterministic local testing open **Settings → Local test relay → No STUN → Save settings** before creating an invite. Alternatively, set `VITE_DEFAULT_RELAYS=ws://localhost:8787` and `VITE_DEFAULT_STUN=` in `.env.local` before starting Vite.

To try the handshake:

1. Open the app in two separate browser profiles or windows with separate storage. (Incognito/another browser works; two tabs in the same profile share the same local identity.)
2. Add a lab note in each window.
3. In window A choose **Create invite**.
4. Copy the link from window A and open it in window B, or choose **Scan QR** in B and point the camera at A's QR.
5. In B choose **Join invite** and leave both windows open. When the status becomes **Connected**, both windows should show both notes; adding another note sends it live.

The local relay is for development only: an HTTPS-hosted PWA cannot connect to `ws://localhost` because of mixed-content rules.

## Scripts

| Command | Purpose |
| --- | --- |
| `bun run dev` | Vite dev server on port `4300` |
| `bun run relay` | Local ephemeral-only Nostr test relay on port `8787` (`/health` for status) |
| `bun run typecheck` | TypeScript checks |
| `bun run test` | Vitest unit tests: invite links/tokens, config/TURN fields, QR generation |
| `bun run test:e2e` | Playwright: link sync, QR camera scan, invite rejection, settings (starts relay + Vite automatically if needed) |
| `bun run test:pwa` | Production build + PWA offline/IndexedDB test on port `4173` |
| `bun run smoke:relays` | Checks public relays accept and forward an ephemeral kind-25050 event |
| `bun run build` | Static production build into `dist/` |
| `bun run preview` | Preview the production build on port `4173` |
| `bun run scripts/generate-icons.ts` | Re-render PWA PNG icons from `public/icon.svg` |

The QR end-to-end test does not need a physical camera: it renders the invite QR into a Y4M video and Chromium exposes it as a fake webcam, so `getUserMedia` and ZXing decoding run through the real browser path. A physical Android device is still required before shipping.

## Configuration

Settings saved in the modal live in `localStorage` (`shopping-lab-config-v1`) and override build defaults.

| Environment variable | Meaning |
| --- | --- |
| `VITE_BASE_PATH` | Static hosting base, e.g. `/shoping-assistant/` for a project Pages site. Default `/`. |
| `VITE_DEFAULT_RELAYS` | Comma-separated `ws://` or `wss://` relay URLs. Defaults to three public relays. |
| `VITE_DEFAULT_STUN` | Comma-separated STUN URLs. Empty disables STUN. |
| `VITE_TURN_URL`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL` | Optional TURN relay. |

TURN credentials shipped in a static bundle are visible to anyone. Use restricted/short-lived credentials and do not put long-lived secrets in Pages builds.

## GitHub Pages

The build is entirely static. For a project site at `https://<user>.github.io/<repo>/`:

```bash
VITE_BASE_PATH=/<repo>/ bun run build
```

Publish the contents of `dist/`. To preview that exact base locally, pass the same variable to `vite preview`:

```bash
VITE_BASE_PATH=/<repo>/ bun run preview
# open http://localhost:4173/<repo>/
```

- Routing is hash-based, so Pages needs no rewrite rules.
- Invite tokens live after `#` (`#/invite/<token>`) and are never sent to Pages in HTTP requests.
- Manifest `start_url`/`scope` are relative (`./`), and the service worker is generated at the base path.
- The base-path build was verified locally: service-worker scope was `/shoping-assistant/`, invite links included the base, and an offline reload kept RxDB notes.

## Scope boundaries

The spike deliberately stops before the hard security and data-model work:

- No account authentication, owner approval, membership list, per-list keys, revocations, or encrypted backups.
- No shopping lists, CRDT merging, deletion tombstones, or 30-day cleanup.
- Planned **Devices** management — friendly names, last-sync monitoring, and removal of a lost device from any active device — belongs to the production architecture and is not part of this lab.

See [docs/risk-assessment.md](docs/risk-assessment.md) for what must be validated before Phase 1 and which risks remain.
