# Verification Report: Android, TURN and Security Protocol

Date: 2026-12-30

This report covers the three items that were still open after the first Phase 0 risk assessment. Each result below is limited to what was actually executed; remaining gaps are listed explicitly.

| Area | Status | Evidence |
| --- | --- | --- |
| Real TURN relay | **Verified** with a real coturn container and forced `iceTransportPolicy: 'relay'` | `docs/verification/turn-result.json` |
| Android | **Verified on an Android 14 emulator** (Chrome 113, Appium 3.9.1 available) including PWA install, offline reload, WebRTC via TURN/TCP, background/resume, camera startup | `docs/verification/android-result.json`, `docs/screenshots/android-*.png` |
| Production security model | **Protocol model verified** with real crypto; **not yet wired into the PWA** | `docs/verification/security-result.json`, `tests/security/*.test.ts` |

## 1. TURN relay verification

Command: `bun run verify:turn`

What ran:

- Started `coturn/coturn:latest` in Docker, using a loopback listener and relay address on the host network.
- Ran two Chromium contexts with STUN disabled, TURN enabled, and `iceTransportPolicy: 'relay'`: only relay candidates were permitted.
- Connected with an invite link, exchanged the lab note, and read the selected ICE candidate pair from `RTCPeerConnection.getStats()`.

Results:

- Host selected route: **`relay → relay (UDP)`**
- Guest selected route: **`relay → relay (UDP)`**
- Note transferred: **yes**
- Coturn log: **2 allocations, 2 successful `ALLOCATE`, 2 successful `CHANNEL_BIND`**
- Page errors: **none**

Limitations: the relay ran on the local workstation, not across a carrier NAT or restrictive corporate firewall. It verifies the client's TURN configuration, forced-relay behavior, relay allocation, and relayed data flow; it does not prove every network will allow TURN.

## 2. Android verification

Command: `bun run verify:android`

Environment: fresh `budtmo/docker-android:emulator_14.0` container, Android 14 (`sdk_gphone64_x86_64`), Chrome **113.0.0.0**, built-in Appium **3.9.1** reported ready. Chrome was driven through Android Chrome DevTools (CDP over `adb forward`), with native UI steps handled through ADB/UI Automator. The emulator used the image's emulated rear camera.

### What passed on Android Chrome

- **App load through `adb reverse`:** `http://localhost:5173/` is a secure context in Chrome; RxDB/IndexedDB opened and created a local identity.
- **Invite link + WebRTC handshake with a desktop Chromium host:** because emulator user-mode NAT did not carry a direct/STUN path here, the test forced TURN and used TCP TURN (`turn:<host>:3479?transport=tcp`).
  - Host route: **`relay → relay (TCP)`**
  - Android route: **`relay → relay (TCP)`**
  - RTT: **104 ms host / 70 ms Android** (spike ping measurement)
  - Notes written offline on both sides arrived after connection; a note added live on Android arrived on the host.
  - No page errors.
- **Background/resume observation:** pressing Home moved focus to the Android launcher. After 5 seconds the data channel was still connected on both sides, and it stayed connected after Chrome was brought back to the foreground. Caveat: Chrome DevTools was attached; this does not prove that a closed app, a killed process, or a real device under memory pressure will keep syncing in the background. Closed-app background sync remains unsupported.
- **Production PWA offline reload:** a production preview was served from `http://localhost:4174/`. The service worker activated and controlled the page (`scope http://localhost:4174/`, script `sw.js`). With the preview server stopped, a reload still loaded the app from the service worker, restored the RxDB identity and note, and accepted a new note. `navigator.onLine` stayed true because the device still had network; the server itself was genuinely unavailable.
- **Install and standalone launch:** Chrome's menu offered **Install app** → **Install** → **Add to home screen**. After pressing Home, the **Shop Lab** icon appeared on the launcher. Tapping it launched `com.android.chrome/org.chromium.chrome.browser.webapps.WebappActivity` with **`display-mode: standalone = true`**, the same local data, and storage status **Granted**. On this image without Play Store, Chrome used a WebAppActivity shortcut rather than a Play Store WebAPK; it still runs without browser chrome.
- **Scanner/camera startup:** the scanner opened; camera permission was granted; ZXing started the stream and the rear camera track was live (`camera2 0, facing back`, `720×1280`). No camera error appeared.

Screenshots: `docs/screenshots/android-turn-connected.png`, `android-pwa-offline.png`, `android-installed.png`, `android-scanner.png`.

### What is still not verified on physical hardware

- A physical Android phone (the run used the official Android emulator image).
- Decoding a real QR code through a physical rear camera. Android camera permission, `getUserMedia`, and scanner startup were verified here; actual QR decoding was verified separately in desktop Chromium using a generated Y4M fake-webcam video. The emulator's synthetic camera did not contain a scannable QR.
- Carrier-network NAT traversal, real RF/network handover, and an installed PWA killed by Android under memory pressure.
- TURN over UDP from the emulator: direct/STUN and UDP TURN did not produce a relay path from this emulator network; TCP TURN did. This is an emulator-network observation, not a claim that Android phones require TCP TURN. The host + desktop TURN test separately proved UDP relay.

## 3. Security protocol verification

Commands: `bun run test:security` and `bun run verify:security`

These run an executable protocol model in `scripts/security/` using Node's real cryptographic primitives:

- **Ed25519** signatures for devices, invites, membership operations, key-epoch records and tombstone acknowledgements
- **X25519 + HKDF-SHA256** key agreement and key wrapping
- **AES-256-GCM** for list-key wrapping and list payload encryption

The model is deliberately outside the app bundle. It proves the protocol rules and convergence properties under test before they are implemented in the browser sync engine.

### Verified properties

- **Device roster:** root bootstraps the first device; devices pair with fresh keys without copying the root; any active device can rename or revoke another active device; the last active device cannot be revoked; revoked devices cannot act or be re-added; concurrent mutual revocations resolve deterministically leaving exactly one active device.
- **Revocation cleanup:** a revoked device's local vault (device keys, list keys, notes) is wiped when it reconciles the signed roster.
- **Last-sync monitoring:** signed self-reported heartbeats populate per-device last-sync and per-list times; missing heartbeats show as never synced; forged, tampered, future-dated, and revoked-device heartbeats are rejected.
- **Invites:** link/QR token contains no list key; joining creates only a signed request; membership, wrapped epoch key and encrypted snapshot are produced only after an active owner device approves; non-owner approval, expired, cancelled, tampered, revoked-inviter and replayed/consumed invites fail.
- **Membership and epochs:** only owner devices can change membership or rotate keys; concurrent owner-device membership operations merge deterministically; concurrent rotations at the same epoch converge on one canonical key; every membership change invalidates the prior epoch until rotation.
- **Removal limits:** removed members and revoked devices cannot unwrap new epochs or decrypt new-epoch payloads; old epoch data stays readable to anyone who already held its key and existing ciphertext (the documented limit).
- **Device revocation on owned lists:** revoking an owner device whose epoch was current invalidates it or marks it stale because it still wraps the revoked device; a surviving owner device rotates a new epoch without that device.
- **Externally owned lists:** revoking a member-account device creates a signed rotation request; until the list owner processes it, the old key remains in the lost device's possession. After processing, the new epoch excludes it. Requests from revoked devices and tampered requests are rejected.
- **Tombstone cleanup:** 30-day minimum age; every active member device present at deletion must sign an ack; forged acks are ignored; revoked devices, removed accounts, and devices paired after the deletion do not block cleanup; eligible tombstones are purged independently; revocation records remain as security state.

Latest run: **8/8 verification checks**, **18 security tests** (plus 17 existing unit tests). See `docs/verification/security-result.json` for details and the full limitation list.

### Security model limitations

- The model is **not** integrated into the PWA, WebRTC sync engine, browser keystore, UI, or backup/restore flow. Passing model tests does not mean the shipped app is secure yet.
- Membership authorization checks the active owner-device set; historical membership operations across concurrent owner-device revocation do not yet have a complete causality proof.
- Concurrent key-rotation resolution uses a deterministic lowest-record-id rule; adoption still depends on the winner delivering its wrapped epoch key.
- The account-root recovery/reset and encrypted backup restore flows are not exercised end to end.
- Tombstone verification is an eligibility evaluator; compaction scheduling, snapshot baselines, and sync-layer acknowledgement transport are left to the production implementation.

## Commands and reproducibility

```bash
bun run test              # 17 unit + 18 security tests
bun run test:security     # security model tests only
bun run verify:security   # writes docs/verification/security-result.json
bun run verify:turn       # requires Docker + coturn/coturn image
bun run verify:android    # requires Docker + Android image + host adb; starts a fresh emulator
bun run test:e2e          # desktop Chromium E2E (local relay, QR fake webcam)
bun run test:pwa          # production PWA offline test
```

`verify:android` expects port 5555/4723/3479/4174 and the Docker Android emulator image to be available; it removes its own containers when finished. Host `adb` must be available in `PATH`, via `ADB_BIN`, or at `/tmp/opencode/android/platform-tools/adb`.
