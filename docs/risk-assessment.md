# Phase 0 Risk Assessment

Date: 2026-12-30  
Scope: feasibility spike in this repository  
Environment: Bun 1.4.4, Vite 8.4.6, React 19.3.1, RxDB 17.8.0 (Dexie storage), nostr-tools 2.27.0, Playwright 1.66.1 / Chromium, Linux workstation.

## Verdict

**Go for implementation, with physical-device validation and production security integration still required.** The riskiest browser-side mechanisms work together as a static PWA: local RxDB persistence, QR/link entry, Nostr-signaled WebRTC, offline reload, and a GitHub Pages-style base path.

Follow-up verification then exercised a **real TURN relay**, **Android 14 Chrome in the Docker Android emulator** (link sync, PWA install, offline reload, camera startup), and an **executable security protocol model** with real cryptography. All passed; details and limitations are in [docs/verification.md](verification.md). What remains open is a physical handset/carrier test and wiring the verified protocol rules into the production app.

| Risk | Impact | Spike result | Residual risk |
| --- | --- | --- | --- |
| RxDB/IndexedDB fails offline or loses notes | High | **Low.** Notes and identity survive reloads, offline reloads, and receiving notes from a peer. | Browser eviction; Android storage pressure; schema migrations not exercised. |
| Static GitHub Pages hosting breaks routing or PWA | High | **Low.** Hash routes work; a `/shoping-assistant/` base build precached its shell and reloaded offline with the correct service-worker scope. | No real Pages/CDN deployment yet; first visit still needs network. |
| Public Nostr relays reject or drop signaling | High | **Medium.** The default three relays accepted and forwarded an ephemeral kind-25050 smoke event. A full browser handshake succeeded while one relay returned 503. | Third-party policy, rate limits, outages, metadata exposure, and both-peers-online requirement remain. |
| No direct WebRTC route on mobile networks | High | **Verified with a real TURN relay.** Forced-relay Chromium connected `relay → relay (UDP)` through coturn with 2 allocations; Android Chrome connected through TURN/TCP (`relay → relay`). | Real carrier NAT/firewall behavior on a physical phone is still unverified; static TURN credentials need an abuse-limiting plan. |
| Android Chrome PWA install/offline fails | High | **Verified in the Android 14 emulator.** Production PWA reloaded with its server stopped, kept RxDB notes, installed via Chrome, launched standalone with storage Granted. | No physical handset; emulator installed a WebAppActivity shortcut rather than a Play Store WebAPK. |
| QR/link invite usability is fragile on mobile | Medium | **Mostly verified.** Links are 250–306 characters; QR decode works in desktop Chromium with a fake webcam; Android emulator Chrome scanned/opened links and completed the handshake; camera permission + live rear-camera track verified. | No physical Android rear-camera QR decode or native share-sheet test; the emulator camera had no scannable QR. |
| App is expected to sync in the background | High | **Known browser limitation.** Sync runs only while both apps are open and reachable. In the emulator, Home → 5 s → resume kept the channel connected with DevTools attached. | A closed app or a real device under memory pressure can still stop sync; no closed-app background sync or notifications. |
| Security, permissions, and key lifecycle | Critical | **Protocol model verified; not integrated.** 18 security tests + 8/8 scenario checks pass with real Ed25519/X25519/AES-GCM for roster, approvals, epochs, rotation requests, wipe and tombstone cleanup. | The PWA still has no accounts/approval/rotation; causal authorization, recovery, and the browser sync/keystore integration need implementation and review. |
| Device list, last sync, and lost-device removal | High | **Model verified; UI not built.** Signed device roster, friendly names, heartbeats, any-device revocation, concurrent revocation convergence, vault wipe, and external rotation requests are tested. | Wire the model into the app and validate real multi-device timing. |

## What was verified

### Automated checks

| Check | Command | Result |
| --- | --- | --- |
| TypeScript | `bun run typecheck` | Pass |
| Unit + security protocol tests | `bun run test` | 6 files, 35 tests pass (17 unit + 18 security) |
| TURN forced relay | `bun run verify:turn` | Pass: relay → relay (UDP), 2 coturn allocations |
| Android emulator Chrome | `bun run verify:android` | Pass: TURN/TCP handshake, install, offline reload, camera track |
| Security scenario checks | `bun run verify:security` | 8/8 checks pass |
| Browser end-to-end | `bun run test:e2e` | 4 tests pass |
| Production PWA offline | `bun run test:pwa` | 1 test passes |
| Public relay signaling smoke | `bun run smoke:relays` | 3/3 relays pass |

Covered by browser tests:

- Two isolated browser contexts write notes offline, reload, then connect through a fragment invite link. Both initial notes arrive on the other side and are stored in RxDB; a note added while connected also arrives. A final host reload shows all three notes persisted.
- Clipboard copy reports success; relay count, RTT, claimed peer identity, and signal logs update.
- A second Chromium instance uses a generated Y4M video as a fake webcam. It opens the scanner, decodes the invite QR, closes the scanner, and joins the same WebRTC handshake.
- Expired and malformed invite links show an error and never start a session.
- Relay, STUN, and optional TURN fields save to local storage and appear in a new invite.
- A production build registers a service worker, exposes a valid standalone manifest and icons, then reloads with the network disabled, keeps its identity and notes, and accepts a new offline note.

Unit tests cover token validation/versioning/expiry, link parsing for base paths, config normalization, ICE-server construction with and without TURN, and QR data-URL generation.

### Follow-up verification: TURN, Android and security protocol

See [docs/verification.md](verification.md) for the full report, commands, evidence JSON and limitations. Summary:

- **Real coturn relay:** two Chromium contexts with STUN disabled and `iceTransportPolicy: 'relay'` connected through coturn; selected route was `relay → relay (UDP)`. Coturn logged two allocations, successful `ALLOCATE` and `CHANNEL_BIND`.
- **Android 14 / Chrome 113 emulator:** two-way note exchange with the desktop host via TURN/TCP (`relay → relay (TCP)`, 104 ms host / 70 ms Android); pressing Home for 5 s and resuming kept the channel connected (DevTools attached caveat); production PWA reloaded with the server stopped, installed from Chrome's **Install app** flow, and launched in `WebappActivity` with `display-mode: standalone`. Scanner opened and the emulated rear camera track was live (`720×1280`).
- **Security protocol model:** Ed25519/X25519/HKDF/AES-256-GCM model covering device roster convergence, any-device revocation, vault wipe, signed heartbeats, owner-approved invites, membership CRDT convergence, epoch rotation, revoked-device exclusion, external rotation requests and 30-day tombstone eligibility. It is an executed model (`scripts/security/`), **not** wired into the PWA.

What the follow-up did not cover: physical handset, physical rear-camera QR decode, carrier-network connectivity, closed-app background sync, or the security model's integration with browser storage/sync/UI and the recovery flow.

### Manual checks

**Public relays, full app path.** Two Chromium contexts using the default public relay list and public STUN connected in about **0.5 seconds**:

- `wss://relay.damus.io` returned an HTTP 503 during the run.
- The other two relays carried the handshake; the UI showed `2/3 relays` on both sides and the note transferred.
- No page errors were recorded. This confirms failover across relays works, and also confirms public relay availability cannot be assumed.

**Public relay smoke, per relay.** A subscriber and publisher on each relay exchanged an ephemeral kind-25050 event:

| Relay | Result |
| --- | --- |
| `wss://relay.damus.io` | Accepted and delivered in 245 ms |
| `wss://nos.lol` | Accepted and delivered in 349 ms |
| `wss://relay.primal.net` | Accepted and delivered in 60 ms |

**GitHub Pages-style base.** Built with `VITE_BASE_PATH=/shoping-assistant/` and previewed at `http://localhost:4173/shoping-assistant/`:

- Service-worker scope and script URL were under `/shoping-assistant/`.
- A generated invite link started with `/shoping-assistant/#/invite/`.
- An offline reload restored the page and its persisted note.
- `vite preview` must be started with the same `VITE_BASE_PATH` value to reproduce this locally.

**Build output.** The spike bundle is about 1.08 MB JavaScript (318 KB gzip) and 28 KB CSS; the precache contains 16 entries (about 1.1 MB). Most of the JavaScript comes from RxDB, nostr-tools, and ZXing. Performance on low-end Android devices has not been measured.

## Findings by area

### RxDB + IndexedDB

- Dexie storage worked reliably for the spike's two collections.
- RxDB's age-only cleanup plugin was not used. It cannot express "30 days old **and** acknowledged by every active device," and production cleanup needs per-tombstone eligibility.
- RxDB's `ignoreDuplicate` option is only usable with its dev-mode plugin in v17; plain duplicate protection plus a cached database promise was sufficient.
- The default RxDB Dexie storage logs an open-core notice recommending premium storage. It does not affect functionality.

### QR scanning and links

- Keeping the invite token after `#` avoids sending it to static hosting. The page must include the Pages base path when constructing the URL, and the app must react to `hashchange` as well as initial load; both were verified.
- ZXing can race with React StrictMode's double effect in development and leave a stalled `<video>`. Deferring camera startup by one task and stopping tracks explicitly in cleanup fixed this. The same pattern should be kept in production.
- Real camera permission prompts, rear-camera focus, low light, and screenshots of QR codes on another phone remain physical-device checks.
- `navigator.share` is only available in secure contexts and mainly on mobile browsers; desktop uses the copy fallback, which was exercised. The native Android share sheet was not tested.

### Signaling and connectivity

- Nostr kind 25050 falls in the ephemeral range, so the local relay forwards without storing, and the three public relays accepted it.
- Signaling payloads are signed with an ephemeral secp256k1 key and NIP-44 encrypted. Relays still see the invite topic, participant public keys, timing, and network addresses.
- The local relay verifies event IDs/signatures and only forwards ephemeral events. It is a test tool, not a production service.
- STUN/direct tests ran on one workstation, not across carrier NATs. Follow-up `verify:turn` proved relay allocation and media flow through real coturn with forced `iceTransportPolicy: 'relay'`; `verify:android` proved TURN over TCP from the Android emulator. A physical phone on carrier data is still the real-network check.
- A static site cannot keep TURN credentials secret. Plan for restricted/short-lived credentials or accept abuse risk.

### Android and PWA

- The 390×844 mobile layout was exercised in desktop Chromium, then on real Android 14 Chrome inside the Docker Android emulator. See [docs/verification.md](verification.md).
- In the emulator, Chrome's Install app flow added a "Shop Lab" launch icon; it opened `WebappActivity` with `display-mode: standalone`, RxDB data preserved, and storage status Granted. This image lacked Play Store, so it installed a WebAppActivity shortcut rather than a Play Store WebAPK. A physical handset install is still unverified.
- No background sync, push notifications, or closed-app WebRTC is possible in this architecture. Browsers also do not provide mDNS browsing for offline LAN discovery, so a local-only connection still needs signaling or an existing session. The emulator kept a connection through a 5-second Home/resume with DevTools attached; that is not a closed-app or low-memory guarantee.

### Security and product behavior deliberately absent

The PWA lab still has no list ownership, approval step, membership checks, key wrapping, epoch rotation, revocation, encrypted backup, multi-list CRDT, or deletion. Any browser with an invite link can request a connection, and lab notes are exchanged with that browser. The only claimed security property of the PWA is that signaling content is signed and encrypted in transit, and WebRTC data channels use DTLS.

The protocol rules themselves are now tested separately in an executable model (`scripts/security/`): signed device rosters, friendly names and heartbeats, any-device revocation, vault wipe, owner-approved invites, membership convergence, epoch rotation, rotation requests for externally owned lists, and 30-day tombstone eligibility. Passing those tests is a design verification, not an implementation of those protections in the app; remaining gaps such as causal historical membership authorization, recovery, and browser integration are listed in [docs/verification.md](verification.md).

## Remaining conditions before relying on sync in production

1. **Physical handset validation:** repeat the emulator checks on at least one real Android phone, including rear-camera QR scanning, PWA install/launch, Wi-Fi, carrier data, and background/resume under memory pressure.
2. **Production security integration:** port the verified protocol rules from `scripts/security/` into the PWA's key store, device roster, invite approval, epoch wrapping, sync authorization, rotation requests, revoked-device wipe and tombstone compaction; complete causal authorization and recovery/backup flows; then perform a security review of the integrated code.
3. **Relay and TURN operations:** pick the production relay defaults and TURN provider/credential strategy, including abuse limits for credentials shipped to a static site.
4. **Physical-device performance:** measure low-end Android startup, bundle size, IndexedDB growth and cleanup on real hardware.

Phase 1 (local domain model, identity, lists/items) can proceed in parallel with item 1. Sharing, remote device removal, and tombstone cleanup depend on item 2.

## Reproduce

```bash
bun install
bun run typecheck
bun run test
bun run test:e2e
bun run test:pwa
bun run smoke:relays
```

The end-to-end tests use the local relay; the smoke script and the public-relay browser run use the internet. Screenshots from the verified runs are in `docs/screenshots/`.
