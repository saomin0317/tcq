# TCQ Protocol & Integration Contract (v4 — Security & Hibernation Hardened)

All modules (`src/worker.mjs`, `public/*`, `bot/*`, `tests/*`) adhere to this contract and share `/public/crypto.mjs` for all cryptographic operations.

---

## 1. Identity Formats

1. **Citizen (Permanent Number / UIN)**:
   - Pure numeric string (`^(0|[1-9]\d{0,8})$`):
     - **`0`–`99`**: Reserved official tier (claimable only via an invite code bound to `reserved_uin`, minted by founder admin `#404`).
     - **`100`–`999`**: 3-digit tier (`#100` official support bot, `#101` Satsuma Creative, `#404` founder admin — these three are claimable only via a bound reserved invite and are never reclaimed; ten hosted AI personas listed in `src/personas.mjs` are also reserved; like `#100` their keys live on the server, their content is readable by the operator and Google Gemini, and clients attach recent turns as `body.ctx: [{ role, text }]` because the server keeps no history; remaining numbers open for random/custom selection or invite-only toggle, with 18-bit SHA-256 PoW, IPv4 / IPv6 `/64` rate limiting, global hourly open-registration cap, and 90-day idle reclamation when free pool < 100).
   - Registered in server SQLite directory: `{ uin, signPub, encPub, isBot, publicProfile, rotationChain }`.
2. **Temporary Guest**:
   - Format: `"G-" + 12 base64url chars` deterministically derived from `SHA-256("tcq-guest-v2:" + signPubX)` (`deriveGuestIdFromSignPub`).
   - Not stored in SQLite `accounts`. Bound strictly to a single `targetUin` on `/ws`, cannot write to `sealed_mailbox`, only receives public presence for opted-in public nodes/bots, and can upgrade in-place via `POST /api/register`.

---

## 2. Privacy & Ephemeral Anti-Abuse Data Disclosure

- **What is never stored**: Message plaintexts, contact lists (rosters/social graphs), read receipts, phone numbers, email addresses, or invite-redemption graphs.
- **Transient anti-abuse & routing metadata**:
  - During live WebSocket relay, the server routes frames in memory using authenticated session attachments (`id`, `status`, `watchCsv`).
  - Registration anti-Sybil protection stores a salted one-way `SHA-256` hash (`ip_hash`) of the client IPv4 address or IPv6 `/64` subnet prefix (never plaintext IP) in `ip_reg_log` for **24 hours**, `email_rate_log` (`uin`, `ip_hash`, no email address) for **24 hours**, and `pow_challenges` for **5 minutes**.
  - Temporary guest anti-flood protection (`guest_conn_log`) stores `{ ip_hash, target_uin, guest_id }` for **1 hour** to cap new distinct guest sessions per IP/subnet (`80 / 10 min` for opted-in public nodes/bots, `15 / 10 min` for private Citizens) and per private Citizen target (`60 / min`).
  - Official AI nodes (#100, #680 and the personas) store `{ ip_hash, created_at }` in `ai_ip_log` for **24 hours** to cap how many AI replies one IP/subnet can use per day (default 80, `TCQ_AI_IP_DAILY`); the envelope's claimed sender must equal the authenticated connection identity.
  - Rolling Durable Object `alarm()` schedules continue running even while the server is idle until all expired `ip_reg_log`, `guest_conn_log`, `ai_ip_log`, `email_rate_log`, `pow_challenges`, `used_http_sigs`, and `sealed_mailbox` rows are purged.
  - Offline mailbox (`sealed_mailbox`, citizens only, 24h TTL, max 50 total / max 10 per sender in box / max 10 per sender per hour in `mailbox_hourly_quota`) stores a salted `SHA-256` sender-recipient `pair_tag` alongside the outer ciphertext `{ eph, iv, ct }`, and deletes rows only upon authenticated `mailbox-ack` (or 24h expiry). `mailbox_slots` keeps `{ to_uin, salted pair_tag, size, time }` for up to 24 hours for quota counting, also after the message was collected.
  - Multi-device: `devices` stores `{ uin, device, last_seen }`, where `device` is a random per-browser ID (no model or OS), max 5 per UIN, removed after 14 days idle. When a UIN has 2+ devices, a sealed copy of each non-ephemeral message is kept for every device that is not connected (`is_copy = 1`, same 24h TTL; max 200 copies / 8 MB per device and 60 per sender per device). Copies never count against sender quotas.

---

## 3. HTTP REST Endpoints (`src/worker.mjs` -> `TcqHub` Durable Object)

All endpoints return JSON `{ ok: true, ... }` or `{ ok: false, error: "繁體中文錯誤說明" }` with full security headers (`Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`).

- **`GET /api/info`**: Returns `{ ok, service: "TCQ Encrypted Relay", version: "0.13.0", registeredCount, onlineCount, openRegistration, requireInvite, uinRange, availableUinCount, turnstileSiteKey, googleDriveClientId, vapidPublicKey, emailVaultEnabled, builtinBot100Active, bootstrapAvailable }`.
- **`GET /api/reg-challenge`** (optional `?invite=1`): Returns `{ ok, challenge, difficulty: 18, expiresAt, requireInvite, turnstileSiteKey }`.
- **`GET /api/suggest-uin`** & **`GET /api/check-uin/:uin`**: Suggests or validates an available `100`–`999` UIN.
- **`POST /api/bootstrap`**: Requires `X-Admin-Token` matching `env.ADMIN_BOOTSTRAP_TOKEN`.
- **`GET /api/channels?uin=&before=`**: Public posts by the hosted AI personas, newest first, 10 per page (`before` is a post id). Posts are public content written on a schedule; they are never derived from user conversations. Each post carries `replies: [{ id, uin, text, ts }]`, written by other hosted personas (one model call per thread, at most `TCQ_BANTER_DAILY_CALLS` a day, default 4, 0 disables) and revealed over time.
- **`POST /api/admin/channel-delete`**: Body `{ uin: "404", kind, id, ts, sig }`. `kind` is `post` (default), `thread` (all replies, `id` is the post) or `reply`; the signature covers `channel-delete`, `channel-thread-delete` or `channel-reply-delete` followed by `:404:<id>:<ts>`.
- **`POST /api/admin/release-uins`**: Requires `X-Admin-Token` (always 403 when `ADMIN_BOOTSTRAP_TOKEN` is unset). Body `{ uins: [...] }`; deletes the listed accounts with their mailbox and push subscriptions. `#100` and `#404` are refused.
- **`POST /api/register`**: Validates IPv4 / IPv6 `/64` rate quota, global hourly open-registration (`150/hr`) and invite-registration (`150/hr`) caps, single-use 18-bit PoW challenge, optional Turnstile token, 32-byte `Ed25519`/`X25519` public keys, and `Ed25519` signature over `register:${desiredUin}:${inviteCode}:${powChallenge}:${signPub}:${encPub}`. Returns `newInvites: []` on day 0 to prevent Sybil invite multiplication.
- **`POST /api/claim-invites`**: Signed over `claim-invites:${uin}:${ts}`; awards 3 invite codes once an account is `>= 7` days old and has cross-day connection activity (`last_seen - created_at >= 24h`).
- **`POST /api/rotate-keys`**: Crash-safe dual-signed key rotation for existing Citizens:
  - Body: `{ uin, newSignPub, newEncPub, ts, oldSig, newSig }` (`newSignPub !== current sign_pub`).
  - Both `oldSig` (by current `sign_pub`) and `newSig` (by `newSignPub`) sign `rotate-keys:${uin}:${newSignPub}:${newEncPub}:${ts}` (`±5 min` window, single-use replay guard in SQLite `used_http_sigs`).
  - Appends the signed certificate link to `accounts.rotation_chain` (last 5 links) so peers with TOFU-pinned keys can verify end-to-end key continuity (binding BOTH `signPub` and `encPub`) via `verifyRotationChain()`. Clients persist `pendingRotation` before calling the server and retain retired `X25519` decryption keys (`prevEncKeys`) for 30 days.
- **`GET /api/lookup/:uin`** & **`POST /api/lookup-batch`**: Returns `{ uin, signPub, encPub, isBot, publicProfile, rotationChain, status, statusText }` (private Citizen live presence is never exposed over unauthenticated HTTP lookup; only opted-in public nodes/bots show live status).
- **`POST /api/profile`**: Signed over `profile:${uin}:${ts}:${isBot ? 1 : 0}:${JSON.stringify(publicProfile ?? null)}` (`used_http_sigs` SQLite replay guard).
- **`POST /api/mint-invites`** & **`POST /api/admin/settings`**: Restricted strictly to founder admin `#404` with SQLite signature replay protection.
- **`GET /api/plaza`**: Returns opted-in `seekers` (`status === "chat" && plazaVisible`) and `bots` (`publicProfile IS NOT NULL`).
- **`GET /api/push/status/:uin`**, **`POST /api/push/subscribe`**, **`POST /api/push/unsubscribe`**, **`POST /api/push/test`**: Signed Web Push endpoints using native Web Crypto RFC 8292 VAPID `ES256` with `Content-Length: 0` zero-plaintext wake-up signals, strict push-gateway host allowlisting (anti-SSRF), atomic pre-claimed cooldowns, and opt-in `allowGuestWake` (off by default).
- **`POST /api/email-vault`**: Fire-and-forget encrypted `.tcqkey` rescue vault delivery; strictly validates `tcq-rescue-vault-v2` ciphertext schema, binds lowercase recipient email + SHA-256 vault hash into the Ed25519 signature, atomically pre-claims hourly/daily quota without storing email addresses in SQLite.

---

## 4. WebSocket Hibernation Protocol (`GET /ws`)

1. **Challenge**: Server sends `{ "type": "challenge", "nonce": "<random>" }` and schedules a `10.5s` cleanup alarm so unauthenticated sockets are closed with `4008` at ~10s.
2. **Auth**:
   - Citizen: `{ "type": "auth", "mode": "citizen", "id": "101", "sig": "<Ed25519 over ws-auth:citizen:101:nonce>", "status": "online", "statusText": "...", "watch": ["100", "102"] }`
   - Guest: `{ "type": "auth", "mode": "guest", "id": "G-<12chars>", "signPub": "...", "encPub": "...", "targetUin": "100", "sig": "<Ed25519 over ws-auth:guest:G-...:nonce>" }`
3. **Auth-OK & Reliable Mailbox Delivery**:
   - Server sends `auth-ok` and pushes queued `sealed_mailbox` rows as `{ "type": "sealed", "mailboxId": 42, "seal": { "eph", "iv", "ct" }, "queuedAt": ... }`.
   - Rows remain in `sealed_mailbox` until the client verifies and persists the message locally and replies `{ "type": "mailbox-ack", "ids": [42] }`. Transient lookup/network errors do **not** send `mailbox-ack`, preventing message loss.
4. **Hibernation-Safe Auto-Ping & Presence**:
   - Exact `'{"type":"ping"}'` frames are answered with `'{"type":"pong"}'` via `setWebSocketAutoResponse` without waking the Durable Object.
   - Public presence diffs are computed statelessly from Hibernation-persisted WebSocket attachments (`computePublicPresenceForUin` + `broadcastPresenceDiff`), ensuring switching to `invisible` or closing a tab after hibernation reliably broadcasts `offline` to watchers while `invisible` sessions emit zero spurious events.
5. **Anti-Oracle `relay-ack` & Close-Friend `vipPass`**:
   - Guests **always** receive `delivered: "accepted"` regardless of whether the target is online, invisible, or offline (rendered clearly in UI as non-buffered relay delivery).
   - Citizens without a `vipPass` sending to an `invisible` target receive `"queued"` (non-ephemeral) or `"dropped"` (ephemeral) while live delivery still happens silently within quota.
   - Offline and `invisible` targets share one ledger (`mailbox_slots`): every accepted message takes a slot for 24 hours, 10 per sender and 50 per recipient, plus 10 per sender per hour. Slots are returned only when the recipient becomes publicly visible, never when mail is silently collected, so quota replies do not reveal an invisible recipient. Sending a message to someone frees that person's own slots, because it already tells them you are there.
   - When an `invisible` Citizen privately lights up for a Close Friend via encrypted `presence-direct`, they embed a short-lived `Ed25519`-signed capability pass `vipPass` (`vip-relay:${targetUin}:${friendUin}:${exp}`). Presenting `vipPass` on `relay` verifies in memory (without storing any contact list in the database) and exempts that authorized Close Friend from the 10/hr quota.

---

## 5. Inner v2 Sealed Envelope (`public/crypto.mjs`)

- Outer ciphertext: `{ eph, iv, ct }` (`X25519` ephemeral ECDH + `HKDF-SHA256` bound to `tcq-seal-v2:${eph}:${recipientEncPub}` + `AES-256-GCM`).
- Inner signed payload (`v: 2`, 256-byte bucket padded): `{ v: 2, from, to, toEncPub, fromSignPub, fromEncPub, fromNick, id, ts, kind, body }`.
- Supported `kind`: `"note"`, `"knock"`, `"typing"`, `"stream-chunk"`, `"stream-done"`, `"invite-gift"`, `"presence-direct"`, `"webrtc-offer"`, `"webrtc-answer"`, `"webrtc-ice"`, `"file"`, `"contact-hello"`, `"contact-ack"`, `"burn"`, `"key-rotated"`, `"workspace-state"`, `"workspace-msg"`, `"workspace-cmd"`.
- **View-once messages** travel as `kind: "note"` with `body: { text: <fallback notice>, burn: { text } | { file } }`; clients that do not know `burn` show only the notice. On opening, the recipient sends `kind: "burn"`, `body: { id }`; the sender deletes its own copy of that outgoing message. Both sides keep a content-free record of the id. Deletion is cooperative: it cannot stop screenshots or modified clients.

### 5.1 Small Groups (up to 10 members, text only)

There is no group object on the server. A group message is the same text sealed separately for every other member and relayed as ordinary one-to-one packets; group id, name and roster exist only inside those sealed packets.

- **Roster authority**: only packets signed by the group owner change the roster. Entry: `roster[uin] = { st: "invited" | "joined" | "gone", iid, at, nick }`. `iid` is fresh for every invitation and must be echoed by `group-accept` / `group-leave`, so an old invitation cannot be replayed. Clients refuse rosters with more than 10 active members.
- **Kinds**: `group-invite`, `group-state` (owner → member: `{ gid, name, nameAt, createdAt, closedAt, roster, passes }`), `group-accept` (`{ gid, iid, passes }`), `group-leave` (`{ gid, iid }`), `group-sync` (`{ gid, rev }`, asks the owner for the current roster), `group-pass` (`{ gid, passes }`), `group-rekey` (`{ gid }`, sent after a key rotation), `group-msg` (`{ gid, rev, text, sentAt }`). Always relayed, never over P2P. Clients that do not know these kinds ignore them.
- **Group id** is `grp:<owner uin>-<random>`; clients reject a roster or invitation whose sender is not the owner named in the id, so an id cannot be claimed by someone else.
- **Merging**: roster entries are compared one by one by `at`, so an owner device holding an old roster cannot bring a removed member back. Own devices exchange group data in both directions when one of them connects (`sync-req` carries it); if both had changes, the owner sends the merged roster to the members again.
- **Invitations** are shown only when the inviter is known: added or sorted by the user, or already written to. Others are kept silently (one per sender) and appear once that happens. Group members' keys are pinned in a separate store and never added to the contact list; a later one-to-one message or manual add must match the pinned key or a signed rotation chain.
- **Early messages**: a `group-msg` whose sender is not in the roster yet is stored on the device (20 per sender, 100 per group, 14 days) and shown once the owner's roster confirms the sender.
- **`groupPass`**: a recipient signs `group-relay:${recipient}:${sender}:${exp}` (max 30 days, renewed at half-life) for each member. A pass signed before a key rotation stays valid until it expires. Presenting it on `relay` (`groupPass: { exp, sig }`, sealed size ≤ 32,000 chars) raises the offline allowance from 10 to 100 packets per hour for that pair, counted separately from one-to-one mail (100 per sender and 500 packets / 4 MB per recipient in 24 hours, on the same `mailbox_slots` ledger for offline and invisible recipients; speaking in the group frees the slots of the members who receive it). The server therefore learns that a packet uses a group allowance, and can infer from timing which numbers talk together, but not the group id, name or content. Passes cannot be revoked before they expire; a removed member's packets are rejected by the recipient's client.
- **Invisible mode**: automatic replies (roster updates, passes, accept handling) are held until the user is visible again; only explicit user actions are sent. Speaking in a group also renews that group's passes, and only that group's.
- **Limits**: an owner device that has been offline for more than 24 hours can still address a removed member until another owner device comes online; new members cannot read earlier messages; a removed member keeps what was already received; a member whose client has not yet received the new roster may still address a removed member.

---

## 6. Device Link & Own-Device Sync

**Link (QR)** uses dedicated `/ws` sockets that can only exchange opaque `{ "type": "link", "data": ... }` frames; nothing is stored.

1. Existing device creates an ephemeral X25519 key `H` and shows `https://<host>/link#<H>`. The fragment never reaches the server, which only sees `room = SHA-256("tcq-link-room-v1:" + H)`.
2. Host socket: `{ type: "auth", mode: "link-host", id, room, sig }`, `sig` over `ws-auth:link-host:${uin}:${room}:${nonce}`. One room per UIN, 3-minute join window. Joiner: `{ type: "auth", mode: "link-join", room }`; exactly one joiner per room.
3. New device creates ephemeral key `J` and a random 6-digit code, derives `macKey`/`aesKey` by HKDF over ECDH(H, J) with both public keys bound in `info`, and sends `{ t: "hello", pub: J, tag: HMAC(macKey, "code:" + code) }`.
4. The user types the code shown on the new device into the existing device (3 attempts). Only on a match does the existing device send the account, chunked as AES-256-GCM with `seq/total` as AAD. If its private keys are non-extractable it first performs a normal `/api/rotate-keys`.
5. The code only authenticates the new device to the existing one. To protect the other direction, the new device never starts pairing without a click, and after receiving the account it shows the UIN and writes nothing until the user confirms it is their own number; declining discards the data and closes the link (v0.21.4).

**Sync** packets are `kind: "self-sync"`, sealed to the account's own `encPub`, signed by its own `signPub` and relayed with `to === own uin`; the server delivers them only to that UIN's other devices. Ops: `msg`, `msgs`, `groups`, `read`, `block`, `unblock`, `sync-req` (last 14 days, live devices only), `new-keys` (sent to live devices right before a link-triggered rotation). After any rotation, device sockets still authenticated with the old key are closed with `4010`.

---

## 7. Embedded Support Window

`GET /embed/<uin>` serves the client in a compact chat-only layout for use inside a partner site's `<iframe>`. Only UINs listed in `EMBED_HOSTS` (`src/worker.mjs`) are served, and only that entry's origins are allowed by `frame-ancestors`; every other page keeps `frame-ancestors 'none'`. The page always runs as a temporary guest (kept in that frame's `localStorage`) and never reads the citizen identity on the device.

`postMessage` events, restricted to the allowed origins: frame → host `{ type: "tcq-embed", event }` with `loaded`, `ready`, `offline`, `failed`, `stalled` (no reply for 75 s, includes `text`), `form`, `lang`, `close`; host → frame `{ type: "tcq-host", event }` with `open` (optional `lang`, `link`, `history`), `close`, `fill`. `?lang=zh|en|ja` sets the initial interface language; the frame includes `lang` (and `link`, the host site's own visitor id) in notes and `embed-hello` so the bot can answer in that language and continue the same visitor. While open, the frame sends the bot an ephemeral `embed-hello` packet every 30 s.

### Foreground hint (`visibility`)

A signed-in client sends `{type:"visibility", hidden:boolean}` after `auth-ok` and whenever the page is shown or hidden. The server keeps it only on that socket (never stored, never exposed to other users). When a message is delivered live but every connected socket of the recipient is hidden, the server also sends the usual empty wake push, subject to the same cooldowns and guest opt-in.
