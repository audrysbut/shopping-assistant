# Target Architecture

Status: agreed direction for the shopping assistant. Only the items marked **built in the Phase 0 spike** exist in this repository today. Everything else is the production design to implement after the remaining risk checks pass.

## 1. Product boundaries

- **Client:** React + TypeScript + Vite, built and managed with Bun, delivered as a static PWA.
- **Hosting:** GitHub Pages or equivalent static hosting. No application server, no server-side database.
- **Platforms:** desktop browsers and Android Chrome, including installed PWA mode.
- **Local database:** RxDB with IndexedDB (Dexie storage). It is the only application database.
- **Signaling:** configurable public Nostr relays carrying signed, encrypted, ephemeral WebRTC setup messages.
- **Media path:** WebRTC data channels, with STUN by default and optional TURN configuration for restrictive networks.
- **Sync availability:** local edits always work offline; devices synchronize when at least two relevant apps are open and reachable. There is no background sync and no store-and-forward mailbox.
- **Local at-rest encryption:** not planned for v1; synced payloads are encrypted in transit/in signaling, and backup files are encrypted. This default can be revisited.

## 2. Accounts and devices

An account is a local cryptographic identity, not a server login. A recovery phrase plus an encrypted backup file are the recovery path.

### Devices

Every device has its own key and a friendly name. The account maintains a signed, synced device roster containing:

- `deviceId`, public key/certificate, platform label
- friendly name (proposed at pairing, editable later)
- status: active or removed
- `addedAt` / `addedBy`, `removedAt` / `removedBy`
- latest signed sync heartbeat(s)

New devices pair through a QR flow while an existing active device is online. Owner authority is delegated to devices at pairing; the recovery root is not copied to every device.

### Devices screen

A dedicated **Account → Devices** section shows every device on the account:

- Friendly name, **This device** badge, immutable short fingerprint
- Last overall successful sync, expandable to per-list sync times
- Last direct observation by another device, when available
- Remove action; removed devices move to a signed history

Sync monitoring is self-reported plus peer-observed:

- After a successful authenticated sync round, a device writes a signed heartbeat with `lastSyncAt` and optional per-list checkpoints.
- Heartbeats propagate to sibling devices during account sync.
- Peers record when they directly saw the device.
- A long-absent device shows its old timestamp — never a fabricated "online" state.

### Removing a device

Any active device of the account can remove any other active device. The last active device cannot remove itself through this screen; local sign-out and wipe is separate.

1. A signed revocation enters the device roster.
2. Other account devices and list peers reject the revoked device's future signatures, edits, and sync connections.
3. New account key material is wrapped only for active devices.
4. For lists **owned by this account**, the removing device creates a new key epoch and distributes it to remaining members.
5. For lists **owned by another account**, the remaining devices send an automatic rotation request to the list owner. The list shows "Key rotation pending" until the owner rotates the key.
6. When a revoked device reconnects and verifies the revocation, it locks and deletes local account keys and copies. Edits made after removal are discarded.
7. A revoked device stops blocking tombstone cleanup and is not counted as active. Revocation records remain as security state; they are not purged with item tombstones after 30 days.

Limits: a lost device retains anything already downloaded; it cannot be wiped until it reconnects. For externally owned lists, the old epoch key remains in the lost device's possession until that list's owner rotates the key.

Concurrent roster changes merge through the signed device log. Operations are valid only if the signer was active in their causal past; merge rules keep at least one active device where possible, and full recovery resets authority from the recovery phrase and backup. These rules need a dedicated security design and test pass before implementation.

## 3. Lists and membership

- A user/account can own multiple shopping lists.
- Only **owner** accounts manage membership. A list belongs to one owner account in v1; ownership transfer and admin roles are out of scope.
- Members can edit list contents from any of their active devices.
- Membership changes are signed by an active owner device and recorded in a membership log. Concurrent owner-device changes converge on one canonical new epoch.

### Invitations: QR and link

A QR code and an invite link are two formats for the same short-lived invite:

```text
https://<host>/<base>/#/invite/<token>
```

- The token is in the URL fragment, so static hosting never receives it in HTTP requests.
- It contains an invite ID and ephemeral connection key, not a list key.
- It is **not** a bearer credential: the recipient still needs owner approval.
- The recipient opens the QR or link and waits while both apps are online.
- The owner sees the requester's claimed account name and key fingerprint and approves or denies.
- On approval, the owner sends the signed membership add, the current epoch key wrapped for the recipient, and a snapshot.
- A completed invite is consumed; expired, cancelled, or already-used invites are rejected.
- Applications using fragments must include the configured Pages base path.

### Membership removal and epochs

- Removing a member creates a signed membership update and a new key epoch for subsequent changes.
- Remaining members receive the new key and a current-state snapshot.
- Messages from the removed account under older epochs are ignored.
- The removed person keeps data already downloaded; rotation protects future data.

## 4. Data and synchronization

Synced entities:

- `lists`: list identity, owner, name/metadata, current epoch
- `items`: per-field values with hybrid logical clocks and author device IDs
- `membershipOps`: owner-signed membership log
- `deviceOps` / account device roster: pairing, rename, heartbeats, revocations
- key rotation requests / acknowledgements

Local-only entities:

- identity roots, device keys, wrapped list keys
- sync cursors, version summaries, acknowledgements
- direct peer observations
- pending invites and relay settings

Rules:

- Local writes are durable before any network attempt.
- Peers authenticate, prove membership/device authorization, then exchange per-list version summaries.
- Only missing changes are sent. New or returning devices get a full snapshot.
- Conflicting edits to different fields survive; deletion wins over a concurrent stale edit.
- Removed devices' updates are rejected. Removed members' old-epoch updates are ignored.
- Entities are encrypted per list epoch on the wire; no relay sees list contents. Nostr signaling carries connection setup only.
- Retry on startup, foreground, network changes, relay events; ICE restart handles temporary drops.

## 5. Deletion and tombstone cleanup

- Deletion is terminal and represented by a tombstone carrying its logical timestamp/device.
- **30 days is the minimum age.** A tombstone is purged only after it is at least 30 days old **and** acknowledged by every active device of every current member.
- Removed members, revoked devices, and devices marked inactive do not block cleanup.
- Device removal (above) is the manual retirement mechanism. The UI shows which devices block cleanup; the owner can remove them explicitly after a warning.
- A returning removed device must accept a fresh snapshot; its old edits are rejected.
- New members start from a snapshot and do not need historical tombstones.
- RxDB's age-only cleanup plugin is not sufficient for this rule; the production sync layer must own tombstone eligibility and compaction.

## 6. Connectivity and hosting constraints

- Relay list, STUN list, TURN URL and credentials are configurable; settings apply to new sessions.
- Public relays are a third-party availability and metadata risk. Ephemeral signaling requires both peers online and must not be relied on for stored history.
- GitHub Pages cannot host TURN. Optional TURN is supplied at build time or in client settings; static credentials are visible.
- Android background limits remain: sync happens while the app is open. Installation does not make a closed PWA reachable.
- Offline local editing is guaranteed. Same-LAN sync without internet is not, because Nostr signaling still needs internet unless a connection was already established.
- Browser storage can be evicted or cleared; request persistent storage and provide encrypted backup/export.

## 7. Delivery phases

1. **Phase 0 — risk spike (current):** RxDB persistence, PWA under Pages-style base, local and public Nostr relay signaling, WebRTC link/QR handshake, optional TURN fields, test harness.
2. **Phase 1 — offline foundation:** real domain schema, identity/key store, multiple lists/items, field-level CRDT merge, encrypted backup/recovery.
3. **Phase 2 — account sync and devices:** pairing, signed device roster, friendly names, last-sync heartbeats, any-device removal, same-account sync, snapshot catch-up.
4. **Phase 3 — sharing:** owner-approved QR/link invites, membership log, key epochs, member removal, rotation requests for externally owned lists.
5. **Phase 4 — lifecycle and hardening:** stability-aware tombstone cleanup, revoked-device lock/wipe on return, relay/TURN configuration UX, security review, real-device testing, deployment.

## 8. Risks to settle before or during implementation

- Physical Android Chrome validation: camera scanning, PWA install, carrier-NAT connectivity, and optional TURN behavior.
- Which relay defaults and TURN provider to use, and how to limit TURN credential abuse on a static site.
- Formal rules and tests for concurrent device-roster changes and the guarantee of retaining an active device.
- Recovery/backup format and how the recovery root is stored and used safely.
- Key-rotation UX for externally owned lists where the owner is offline.
- Whether local at-rest encryption is needed beyond device OS/browser protection.
