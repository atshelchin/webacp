# webacp protocol: how a web app uses the person's agents

> This is an English translation of [PROTOCOL.md](PROTOCOL.md), made on 2026-12-15 from version 0.3.6 (2026-12-08) and the changes after it. Where the two differ, the Chinese PROTOCOL.md is the source of truth.

Version: 0.11.0 (2026-12-17). For developers who want to use the person's own agents in their web app. webacp has no SDK: implement this document. The reference implementation written from it is `clients/ts/`: the browser code webacp.dev (`web/`) and GenUI (`genui/`) share, imported by path, not a published package. In it, `pairing.ts` is pairing and signing, `e2e.ts` end-to-end encryption, `connection.ts` the connection and JSON-RPC.

## 1. In one sentence

The page pairs with the person's device once (the person confirms it on their own computer). After that, each time it opens a signed WebSocket to the relay, and what goes over it are **[ACP](https://agentclientprotocol.com) v1** JSON-RPC 2.0 messages: the browser plays ACP's client, the agent on the person's machine plays ACP's agent. webacp only adds a few methods that start with `_webacp/`, and enforces a few safety rules on the person's device (section 6).

```
browser (your app) ⇄ relay (forwards only) ⇄ webacp on the device ⇄ agent (Claude Code, Codex, goose …)
```

The public relay is at `wss://relay.webacp.dev` (its HTTP endpoints at `https://relay.webacp.dev`); `<relay>` below means it. You can also run your own (`crates/webacp-relay`). The reference app is at https://webacp.dev/app .

## 2. Pairing and connecting

### 2.1 The browser's key

Each page (each origin, each relay) identifies itself with an **Ed25519** key pair:

```js
const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
const key = base64url(await crypto.subtle.exportKey("raw", keys.publicKey)); // 32 bytes → 43 characters
```

- The second argument, `false`, makes the private key **non-extractable**. Store the whole `CryptoKeyPair` in IndexedDB (it can be structured-cloned): scripts on the page can sign with it, but nobody can copy the private key out.
- All base64url in this document is **without** `=` padding.
- The browser needs WebCrypto Ed25519: Chrome / Edge 137+, Firefox 129+, Safari 17+.
- If the key is lost (site data cleared), pair again.

### 2.2 Pairing (once)

```
POST https://<relay>/v1/pair
{"key":"<public key>","name":"My App","commit":"<commitment>"}
→ {"code":"K7QM-2XPD","expires":1796575000000}
```

The relay records the request's `Origin` (the browser adds it; the page cannot forge it). `name` is the app name shown to the person, at most 80 characters. `commit` is the page's commitment to a secret nonce, for the pairing check below. The pairing code is valid for 10 minutes and can be used once. These endpoints all allow cross-origin calls.

Show the person one of these three commands, to run on the computer that has the agents:

```sh
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh    # macOS / Linux: install and pair
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex         # Windows: install and pair
webacp pair K7QM-2XPD                                             # already installed
```

With your own relay, the install command still comes from webacp.dev, with one more `relay` parameter: `curl -fsSL "https://webacp.dev/install.sh?pair=<code>&relay=wss%3A%2F%2F<your relay>" | sh`; when already installed, `webacp pair <code> --relay wss://<your relay>`. (Your own relay serves the same install scripts too: use `https://<your relay>` as the address.)

**A computer that already has webacp** does not need to install again: each new app pairs once (`webacp pair <code>`, or scan the QR code of `webacp link`, see 2.2.1), and the running webacp accepts that app's connections at once. A computer connects to one relay at a time: pairing with an app on another relay switches it to that relay, and apps paired through the old relay have to pair again.

The device shows your origin and `name`; then both sides show the same six digits, the **check code**, and the device pairs only after the person compares them and confirms. Without it a relay in the middle could swap keys: the page would pair with a device key of the relay's, the device with a page key of the relay's, and the relay could read and write everything on the way. The digits come from a nonce each side fixes before it sees the other's, so such a relay gets one guess at them (one in a million) per pairing, not a search (commit, then reveal: the numeric comparison of Bluetooth LE Secure Connections).

1. **The page commits.** It draws 32 random bytes `Np` and keeps them to itself; `POST /v1/pair` (above) carries only
   ```
   commit = base64url(SHA-256("webacp/pair-commit/v2\n" + your public key + "\n" + base64url(Np)))
   ```
2. **The device answers.** It reads `GET /v1/pair/info?code=…` → `{"origin","name","kind","expires","key","commit","nonce":null}`, shows the origin and name, draws its own 32 bytes `Nd` and sends them with its key, signed (text `webacp/pair-nonce/v2\n<code, 8 characters without the dash>\n<device ID>\n<Nd>\n<ts>`):
   ```
   POST https://<relay>/v1/pair/nonce
   {"code":"K7QM-2XPD","device":"<device ID>","pub":"<device public key>","name":"lins-mac","nonce":"<Nd>","ts":…,"sig":"<signature>"}
   ```
3. **The page reveals.** It polls for the result every 2 seconds; once the device answered:
   ```
   GET https://<relay>/v1/pair/status?code=K7QM-2XPD&key=<public key>
   → {"status":"pending","expires":…}
   → {"status":"check","device":"ppsqvu…","devicePub":"<device public key>","deviceName":"lins-mac","nonce":"<Nd>","revealed":false,"expires":…}
   ```
   Check that `devicePub` matches `device`: device ID = the first 15 bytes of SHA-256(the 32 raw bytes of the public key), lowercase base32 (RFC 4648 alphabet `a–z2–7`, no padding), 24 characters. From now on hold on to `device`, `devicePub` and `Nd`: an answer that names others means the relay changed them, and the pairing is over. Only then send the nonce, once:
   ```
   POST https://<relay>/v1/pair/reveal
   {"code":"K7QM-2XPD","key":"<public key>","nonce":"<Np>"}
   → {"ok":true}            // 409 before the device answered, 400 if Np does not open the commitment
   ```
4. **Both show the check code.**
   ```
   SHA-256("webacp/pair-check/v2\n" + origin + "\n" + your public key + "\n" + devicePub + "\n" + Np + "\n" + Nd)
   take the first 4 bytes as a big-endian unsigned integer, modulo 1 000 000, padded to 6 digits, written as "123 456"
   ```
   The nonces go in as their base64url text; `origin` is the page's origin as the relay recorded it (`location.origin`), the empty string for a program (2.6). The device reads `Np` in the `nonce` of `/v1/pair/info`, refuses it unless it opens the commitment it read in step 2, shows the digits and asks the person to confirm only if the page shows the same. Show them large while the person compares.
5. **The device approves** (`POST /v1/pair/approve`, signed `webacp/approve/v1\n<code>\n<device ID>\n<ts>`). The relay takes the approval only from the device that answered, after the reveal. The page's poll then says:
   ```
   → {"status":"approved","device":"ppsqvu…","devicePub":"<device public key>","deviceName":"lins-mac"}
   → {"status":"rejected","reason":"device_outdated"}  // reason optional, see Versions
   → 404                                          // expired or unknown
   ```
   Keep the pairing only if `device` and `devicePub` are the ones of step 3: store them and `deviceName` with your key. `devicePub` is needed for end-to-end encryption (2.5).

The relay keeps what each side sent, once and in order; the check itself is the page's and the device's. Reference implementation: `requestPairing` and `pairingStatus` in `clients/ts/pairing.ts` (`pairingStatus` reports `check` with `checkCode`, then `approved`).

**Test vectors.** Page key `AAAA…A` (43 `A`), device key `BBBB…B` (43 `B`), `Np` = 32 bytes of `0x01` (`AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE`), `Nd` = 32 bytes of `0x02` (`AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI`): the commitment is `ZHkJNo1_r4wGY8pUxqVkyWFQVQvapFpJ4yHxTP1_7p8`; the check code is `550 485` with origin `https://app.example` and `562 546` for a program (empty origin). The device ID for public key `AAAA…A` is `mzuhvlpymk6xo3epygfy5h4o`.

**Versions.** The check code of 0.10.4 and earlier (`webacp/pair-check/v1`, SHA-256 over the two keys alone, shown after approving) let a relay search for keys until both sides showed the same digits (seconds to minutes); it is gone, and the two schemes do not mix. A device of this version refuses a pairing without `commit` before it says anything: it rejects it with `reason: "page_outdated"` and tells the person the page must be updated. Through a relay of this version, a device of 0.10.4 cannot approve a pairing with `commit`: the relay answers it 409 with "update webacp" and the page reads `reason: "device_outdated"`. A page that sees `approved` without a `check` before it (a device of 0.10.4 through a relay of 0.10.4) must not keep that pairing.

The same page key can pair with **any number of devices**: run the pairing again, using the same `key` in `POST /v1/pair`. Each device approves and revokes on its own.

### 2.2.1 Pairing by QR code (when the device is already installed)

The reverse flow: on a computer that already has webacp, the person runs `webacp link` and scans the code with a phone or another computer, with no new install.

1. The device creates an invite (signed text `webacp/invite/v1\n<device ID>\n<ts>`):
   ```
   POST https://<relay>/v1/invite
   {"device":"<device ID>","pub":"<device public key>","ts":…,"sig":"<signature>"}
   → {"id":"<invite ID>","expires":…}
   ```
2. The device shows the invite as a QR code, **scanned by the app itself** (demo: Add a computer → Scan QR code), so any app can use it, not only webacp.dev:
   ```
   webacp:join?invite=<invite ID>                          // public relay
   webacp:join?invite=<invite ID>&relay=<URL-encoded relay>  // your own relay
   ```
   The app scans with the camera (`BarcodeDetector`, or a library such as jsQR where it is missing; the demo's is `web/src/lib/demo/devices/QrScanner.svelte`) and reads `invite` and `relay`.
   `webacp link --app <your page>` makes the QR code a link instead, for a phone camera to open directly: `<your page>#join=<invite ID>[&relay=…]`. It uses a `#` fragment so the invite ID never reaches server logs; the page should remove it from the address bar as soon as it reads it. Anyone can make such a link: its `relay` must never quietly replace the page's own relay. Either the page takes only relays it already trusts (and refuses others), or it uses that relay for this pairing and this device only, after showing its host and asking. The terminal always shows this link too.
3. The page does `POST /v1/pair` as usual, with one more field, `invite`:
   ```
   POST https://<relay>/v1/pair
   {"key":"<public key>","name":"My App","commit":"<commitment>","invite":"<invite ID>"}
   → {"code":"K7QM-2XPD","expires":…}
   ```
   An expired or used invite returns 404.
4. The device polls `GET /v1/invite/status?id=<invite ID>` every 2 seconds; once it has the pairing code, it asks the person to confirm as usual (defaulting to "no": anyone who saw the QR code could have used it; the origin is shown as the page claims it), and the page polls `/v1/pair/status` as usual.

An invite is valid for 10 minutes and can be used once. The pairing check (2.2) is the same: the page sends `commit` with its `POST /v1/pair`, reveals once the device answered, both show the six digits and the person compares them before confirming.

### 2.3 Connecting

```
wss://<relay>/v1/connect?device=<device ID>&key=<public key>&ts=<Unix ms>&sig=<signature>
```

`sig` is the Ed25519 signature (64 bytes, base64url), made with the private key, of this UTF-8 text. Sign afresh before each connection:

```
webacp/connect/v1
<device ID>
<ts>
```

(Three lines joined with `\n`, no newline at the end.) The relay checks the signature, that `ts` is within 5 minutes of its clock, that this public key is paired with this device, and that `Origin` is the same as at pairing. The device checks again against its own list of pairings when the connection reaches it.

- One connection is one **channel**, and a channel runs at most **one agent process**. To switch agents or start over, close the connection and connect again. Since 0.11: other connections of the same app can attach to this agent and use it together (3.13).
- When the connection closes (the browser leaves, the network drops), the agent is kept for a while (2 hours by default, the device owner can change it; since 0.11, 5 minutes in 0.10.4 and earlier) for the same page to come back and resume (3.7); only then does it end.

Each WebSocket text frame is **one complete JSON-RPC message**, never batched, at most 32 MiB (section 7).

As soon as it is connected, the relay sends a device status notification, and again whenever the device comes online or goes offline:

```json
{"jsonrpc":"2.0","method":"_webacp/status","params":{"device":"online"}}
```

When `device` is `"offline"`, messages you send are dropped (the relay answers each dropped one with another `offline`). The app should tell the person to run `webacp up` on their computer.

### 2.4 When a connection ends

When the relay ends a connection itself, it **first** sends a notification, then closes the WebSocket:

```json
{"jsonrpc":"2.0","method":"_webacp/closed","params":{"code":4003,"reason":"The device revoked this pairing"}}
```

**Treat this notification as the end of the connection.** When an idle connection is closed, the browser's `close` event may come late (seen in tests); do not rely on it.

| Code | Meaning | What the app should do |
|---|---|---|
| 4000 | The device connected again and the relay closed its older socket (sent to the device only, never to a page) | — |
| 4001 | Missing or malformed parameters, or an invalid signature | Fix the implementation |
| 4002 | `ts` is more than 5 minutes from the relay's clock | Ask the person to correct their computer's clock |
| 4003 | Not paired, paired with another site, or revoked | Delete the stored pairing and pair again |
| 4004 | The device closed this channel (for example, the device no longer has this pairing) | Tell the person; pair again if needed |
| 4005 | The free week is over: connected with an account (2.8) and the owner is not a member, or the computer has no owner and its own free week is over (then `reason` starts with `upgrade_required: sign_in:`); `reason` starts with `upgrade_required` and ends with the payment page address. The `reason` in `_webacp/closed` is whole; the close frame's may be cut | Show the person where to become a member; with `sign_in:`, `webacp login` on the computer first |
| 1009 | Message over 32 MiB | — |

Pages also close a connection themselves with two codes of their own. They are page-local: the relay never sends them, and they are kept apart from the relay's codes above.

| Code | Meaning |
|---|---|
| 4095 | The page gave up on end-to-end encryption (2.5) |
| 4096 | The device refused the owner's permission the page offered (`_webacp/e2e/refused`, 2.8) |

When the person runs `webacp revoke <origin>` on the device, open pages of that origin get 4003 at once.

### 2.5 End-to-end encryption (required)

Every page encrypts end to end: the relay forwards only ciphertext. A device refuses pages that do not (since 0.11; 0.10.4 and earlier did only with `require_e2e`): their requests get `-32004` with a reason, and nothing else from them is taken. Otherwise whoever runs the relay could read the conversation, and, since the device can only trust the relay's word for which key connected, write as the page. The owner of a computer can allow pages in the clear for developing a page on that computer (`allow_unencrypted_pages = true` in `config.toml`, warned about at every start of `webacp up`); no page may count on it. `require_e2e = false` no longer turns encryption off.

**Handshake.** Every time `_webacp/status` says `online` (the device may have restarted), complete the handshake before sending anything else:

1. The page generates a new X25519 key (`crypto.subtle.generateKey({name:"X25519"}, false, ["deriveBits"])`) and sends a **plaintext** notification:
   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/offer","params":{"pub":"<page X25519 public key>","sig":"<signature>"}}
   ```
   `sig` is the page's Ed25519 signature of `webacp/e2e-offer/v1\n<device ID>\n<pub>`.
2. The device answers with a **plaintext** notification:
   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/accept","params":{"pub":"<device X25519 public key>","sig":"<signature>"}}
   ```
   Verify `sig` with `devicePub`; the signed text is `webacp/e2e-accept/v1\n<device ID>\n<page pub>\n<device pub>`. If it does not verify, disconnect.
3. Both sides compute:
   - `shared` = X25519(page private key, device public key), 32 bytes;
   - `salt` = raw bytes of the page pub ‖ raw bytes of the device pub, 64 bytes;
   - page→device key = HKDF-SHA256(`shared`, `salt`, info=`webacp/e2e/v1 page>device`), 32 bytes;
   - device→page key = the same with info=`webacp/e2e/v1 device>page`.

**Every message after that** (both directions) is wrapped as:

```json
{"jsonrpc":"2.0","method":"_webacp/e2e","params":{"n":0,"c":"<ciphertext, base64url>"}}
```

- `c` is the AES-256-GCM encryption of the original JSON-RPC message text (including the 16-byte tag).
- nonce = 4 zero bytes ‖ `n` as 8 bytes big-endian.
- The additional data (AAD) is `webacp/e2e/v1`.
- `n` starts at 0 in each direction and goes up by 1 per message. The receiver must check the order; out of order, replayed or undecryptable messages all mean the connection is broken.

Details:
- `_webacp/status` and `_webacp/closed`, sent by the relay itself, are always plaintext.
- Between sending the offer and receiving the accept, send nothing else (not even `_webacp/info`): anything in plaintext gets `-32004`.
- When the device refuses the handshake (a wrong grant, a signature that does not verify…) it sends the plaintext notification `_webacp/e2e/refused`, with a reason for people in `params.reason` (or a `-32004` error, if the offer had an `id`). The connection is then not encrypted: do not fall back to plaintext; close it and tell the person why.
- After the handshake, the device drops every plaintext message. A message that does not decrypt (out of order, replayed, changed) ends the connection on the device itself: it asks the relay to close it, and takes nothing more on it whatever the relay does.
- Once a key has encrypted, the device refuses its plaintext: it notes in the pairing that this page encrypts (trust on first use), and from then on answers plaintext requests from that key with `-32004`, on any connection, even where the owner allows pages in the clear. So a relay that knows the key cannot speak for the page in the clear. Pairing the key again clears the note.
- A new offer replaces the old keys.
- Encryption makes messages about a third larger (base64), so the limit for one original message is about 24 MiB.
- Reference implementation: `clients/ts/e2e.ts`.

### 2.6 App backends

An app's server program (not a web page) can also pair and connect. It works as for a page, including the pairing check (2.2, with the empty string as its origin) and end-to-end encryption (2.5, required as for a page), with two differences:

- The requests **carry no `Origin`**, and `POST /v1/pair` must give a `name`. The device tells the person plainly: this is a program, not a web page, and its name cannot be verified.
- A key paired this way can only be used on connections without an `Origin`. Connecting with any `Origin` gets 4003.

Your server keeps the key itself. The person can revoke it on the device by name: `webacp revoke <name>`.

The person's own programs (not some app's backend) have another way: make a program key on a web page that is signed in with the account (2.10). No pairing code; the program is that web app.

### 2.7 Is the device online

Ask without opening a connection, for example to show online status in a device list:

```
GET https://<relay>/v1/presence?device=<device ID>&key=<public key>&ts=<Unix ms>&sig=<signature>
→ {"online":true}
```

Signed exactly as for connecting (2.3). A public key that is not paired gets 403; a malformed device ID or key gets 400 (since 0.11).

### 2.8 Connecting with an account (since 0.4)

Once the computer and the web page are both signed in to sub3 (sub3.dev) with the same wallet, the page can connect without a pairing code. Design and reasons: DESIGN.md section 14. Pairing still works, and is checked first.

**Computer**: `webacp login` (the first `webacp up` or `pair` also asks the person to sign in first). From then on the computer only accepts grants issued by this wallet address (the "owner"). `webacp logout` undoes it.

**Web page**:

1. Open `https://sub3.dev/login?key=ed25519:<browser public key>` (popup or redirect, see the sub3 spec §3.2) and get back `{address, token, siwe: {message, signature}, keyExpiresAt}`. The sentence the person signs says "let the key {origin} keeps in this browser act for you until {expiry}", valid for 30 days. The browser public key is the one from 2.1.
2. Look up the owner's computers:

   ```
   GET https://<relay>/v1/devices
   Authorization: Bearer <token>
   → {"owner":"0x…","devices":[{"id","pub","name","since","online"}],"account":{"trialEnds","member","allowed","upgrade"}}
   ```

   `token` must have been issued to this page's origin. Compute the device ID from `pub` (the method in 2.2) and do not use a device whose `id` differs.
3. Connect: as in 2.3, with `&token=<token>` added to the address. The relay checks the token, that it belongs to this computer's owner, that this key is not revoked, and that the account is still in its free period or a member.
4. Once connected, the first message must be the encryption handshake (2.5) carrying the grant:

   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/offer","params":{"pub":"…","sig":"…","grant":{"message":"<siwe.message>","signature":"<siwe.signature>"},"label":"Safari on iPhone"}}
   ```

   The device checks the grant item by item (the message is word for word in sub3's format, the signer is the owner, the origin and the key are this connection's, not expired, not revoked). Only if all pass does it answer `accept`; otherwise it answers `_webacp/e2e/refused {reason}`. Every other message before that gets `-32005`. Once a key has been accepted, later connections before it expires can leave out `grant`. `label` is only for display in lists; the device does not check it.

**Close codes when refused** (2.4): `4003` wrong owner, key revoked, or signed in before "everything earlier is void"; `4005` the free period is over and not a member, `reason` starts with `upgrade_required` and carries the payment page address.

**Managing** (any page the device trusts, paired or the owner's):

| Method | Use |
|---|---|
| `_webacp/account` | `{owner, since, grants: [{key, origin, label, issued, expires, firstUsed, lastUsed, this, kind, name?}], revokedBefore}`; `kind` is `"browser"` or `"program"` (since 0.11, 2.10); program keys also have `name` |
| `_webacp/account/revoke {key}` or `{before}` | Revoke one key, or everything signed before a time (Unix ms; program keys included); connections using that key are cut at once. Answers as above |
| `_webacp/account/keys/add {name, grant}` | Make a key for a program (since 0.11, 2.10) |

Tell the relay about a revocation too, so it also holds while the computer is offline: `POST https://<relay>/v1/account/revoke` with the same `Authorization`, body `{key}` or `{before}`. A revoked key cannot be used again; the page must make a new key and sign in again.

### 2.9 Managing this computer (since 0.5)

Only for the management page: by default only `https://webacp.dev` (since 0.6 the console is at /console; in 0.5 it was `https://console.webacp.dev`) (changeable with `manage_origins` in the device's `config.toml`), and only end-to-end encrypted and paired, or having shown the owner's grant (2.8). Other pages calling these methods get `-32001`. `manage: true` in `_webacp/info` means it is allowed. Design: DESIGN.md section 16.

| Method | Parameters → result |
|---|---|
| `_webacp/manage` | → `{agents: [{id, name, available, install: "npm"\|"installer"\|null, login, keys, keysSet, signedIn: bool\|null, choices: [{id, label, uses}], chosen, loginLabel, detail, checked}], jobs, version, os}`; `detail` is a few words on how it is signed in (without the account address), `checked` is the result of the last check |
| `_webacp/manage/install` | `{id}` → `{job}` |
| `_webacp/manage/login` | `{id}` → `{job}` |
| `_webacp/manage/job` | `{job}` → `{job, agent, kind, state: "running"\|"done"\|"failed"\|"cancelled", output, url, code, prompt: "code"\|null, detail, started, ended}` |
| `_webacp/manage/job/input` | `{job, text}`: one line, typed into the login program for the person, followed by Enter (a pasted code) |
| `_webacp/manage/job/cancel` | `{job}` |
| `_webacp/manage/key` | `{id, name, value}`: set one Key of this agent (`null` deletes) → `{keysSet}`; values are never sent back |
| `_webacp/manage/use` | `{id, choice}`: use a choice instead of signing in (an `id` from `choices`, `null` to cancel) → `{chosen}` (since 0.6) |
| `_webacp/manage/check` | `{id}` → `{starts, needsSignIn, authMethods, error, seconds, at}`: start it the way a session does, open a session, stop it; costs no usage (since 0.7) |
| `_webacp/manage/try` | `{id}` → as above, plus `reply`: sends "reply only OK" to confirm it really works; uses a tiny bit of its quota, and every permission request it makes is refused (since 0.7) |
| `_webacp/manage/restart` | → `{restarting: true}`; webacp then restarts, and the connection drops and comes back |
| `_webacp/manage/terminal/open` | `{cols, rows}` → `{term}`: a terminal on the computer (the person's login shell, since 0.6) |
| `_webacp/manage/terminal/input` | `{term, data}`: what was typed (may be sent as a notification) |
| `_webacp/manage/terminal/resize` | `{term, cols, rows}` |
| `_webacp/manage/terminal/close` | `{term}` |
| `_webacp/manage/terminal/output` | Device → page notification: `{term, data}`, `data` is the output bytes in base64url |
| `_webacp/manage/terminal/exit` | Device → page notification: `{term, code}` |

The page polls `_webacp/manage/job` for progress: `url` is for the person to open, `code` is shown to the person, and `prompt: "code"` means asking the person to paste in the code they got on a web page.

### 2.10 Program keys (since 0.11)

On a web page (with a computer signed in to an account, 2.8), the person can make a key for **one of their own programs**: a script or service with no browser and no interface takes it, connects to this computer, and is this web app and this account; it can do what the web page can do (except manage this computer). Making a key takes one fresh wallet signature; a key lasts at most 366 days, never forever. Design and reasons: DESIGN.md 14.8.

**Who can make one**: only a web page, and only when all of these hold: end-to-end encrypted (2.5); paired, or has shown the owner's grant (2.8); the computer has an owner. A connection made with a program key cannot make keys.

**1. The page generates the key.** A new Ed25519 key, this time **extractable** (`crypto.subtle.generateKey({name:"Ed25519"}, true, ["sign","verify"])`), because the private key is handed to the program.

**2. The owner signs.** This uses sub3's general form, "a key with a use label"; WebACP's label is `program-<device ID>`: `program-` followed by the 24-character device ID (2.2) of the computer the key is for, 32 characters in all, exactly the label limit. Open in a popup:

```
https://sub3.dev/login?key=ed25519:<key public key>&use=program-<device ID>&days=<1..366>
```

The answer is the same as signing in with `key`, plus `keyUse`: `{address, token, expiresAt, siwe: {message, signature}, keyExpiresAt, keyUse}`. The page uses only `siwe` and `address`, and must **not** replace its own stored sign-in and browser grant with it. The message is still sub3's sign-in message (same lines, same order), except:

- the sentence is exactly `Sign in to {origin} with sub3, and let its "program-<device ID>" key, which may be used outside this browser, act for you there until {expiry}.`, for example `… let its "program-mzuhvlpymk6xo3epygfy5h4o" key, …`
- it has an `Expiration Time`, at most 366 days after `Issued At`;
- it has exactly three resources, in order: `{origin}`, `urn:sub3:key:ed25519:<key public key>`, `urn:sub3:key-use:program-<device ID>`.

Why the computer is in the label: if the signed sentence named no computer, the same signature (within 10 minutes) could make the same key on every one of the owner's computers. The person would think they made a key for this computer, while the web page could install it on all of them. With the computer in the signature, one signature works for one computer only; others refuse it.

The label format is `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`; sub3 does not care what it means, and the side that checks the signature accepts only the label it wants. A sub3 that does not know `use` answers with a browser-key message (two resources, no `keyUse`): the page must notice, tell the person this sub3 cannot make program keys yet, and **not** send it to the computer (it would be refused anyway).

**3. Hand it to the computer.** On the already encrypted connection:

```json
→ {"jsonrpc":"2.0","id":30,"method":"_webacp/account/keys/add","params":{"name":"Nightly build","grant":{"message":"<siwe.message>","signature":"<siwe.signature>"}}}
← {"jsonrpc":"2.0","id":30,"result":{"key":"<key public key>","name":"Nightly build","origin":"https://app.example","issued":1797000000000,"expires":1799592000000}}
```

The computer checks each item and accepts only if all pass:

- the message is word for word the form above (rebuilt from its fields and compared), and the use label is exactly `program-` plus **this computer's own** device ID: just `program`, another computer's ID, or another label are refused; `domain`, `URI` and `Chain ID` are the sub3 this computer trusts;
- the signer is the owner (plain wallet, ERC-1271, ERC-6492, as in 2.8);
- the origin in the message is this connection's origin;
- the key is a usable Ed25519 public key, and is not an existing pairing or grant, and was never revoked;
- `Issued At` is no more than 10 minutes ago and not in the future (5 minutes of clock skew allowed), and not before "everything earlier is void";
- it is valid for no more than 366 days and has not expired yet;
- this origin has fewer than 20 live program keys on this computer;
- `name`, after removing control characters, bidirectional text controls and surrounding whitespace, is 1 to 80 characters (only a label; the computer does not check it).

Then, in order, the computer: registers the key with the relay (step 4); saves it in `grants.json` (`kind: "program"`, with `name`); shows a non-interrupting notification on the computer ("{origin} made a key for programs: {name}"); answers. If the relay refuses or cannot be reached, nothing is saved and the call fails. If the relay accepted but something later fails (for example the owner signed out meanwhile), the computer takes the registration off the relay (best effort) and likewise saves nothing.

**Errors**: missing or wrong parameters (no `name`, no `grant`, an empty name or one over 80 characters) are `-32602`; every other refusal (not a trusted encrypted web page, a program-key connection, no owner, wrong message, wrong signer, too old, too long, more than 20 keys, the relay refused) is `-32001`. `message` is the reason, written for people.

**4. Registration on the relay.** The relay needs no change: the computer registers the key through the two endpoints of program pairing (`POST /v1/pair` without `Origin`, with `name`; then `POST /v1/pair/approve`, signed with the device key, 2.2, 2.6), and revokes with the device-signed `POST /v1/revoke`. So the relay sees a program pairing; only the computer knows it is a key the owner made for some origin's program. When the computer has an owner, the relay checks the free period and membership for every connection as usual.

**5. What the program gets.** The page shows it only once (after that neither the computer nor the page can produce the private key), and the program takes it as its only input:

```
wacp_sk_1_<base64url of the UTF-8 JSON below, no padding>

{"relay":"wss://relay.webacp.dev","device":"<device ID>","devicePub":"<device Ed25519 public key>",
 "seed":"<the key's 32-byte private key seed, base64url>","key":"<key public key>",
 "origin":"https://app.example","name":"<name>","expires":<Unix ms>}
```

This string is this account's power on this computer; keep it like a password.

**6. How the program connects.**

1. Decode the string and check that `devicePub` matches `device` (the algorithm of 2.2: the first 15 bytes of SHA-256, lowercase base32).
2. Turn the seed into an Ed25519 private key: the PKCS#8 form is the 16 bytes `302e020100300506032b657004220420` followed by the 32-byte seed.
3. Connect to `{relay}/v1/connect?device&key&ts&sig`, **without `Origin` and without `token`**, signed as in 2.3.
4. On `_webacp/status` `online`, do the end-to-end handshake (2.5); sign the offer with this key, **without** `grant` (the computer already has it), and check the computer's `accept` with `devicePub`. Every unencrypted request gets `-32004`.
5. Then speak JSON-RPC like a web page: `_webacp/info` (with an extra `program: {origin, name, expires}`), `_webacp/tools/register`, `initialize`, `session/*`, permission requests, `_webacp/resume`, `_webacp/workspace/*`, `_webacp/conversations*`, `_webacp/file/read`, `_webacp/folders*` and so on.

**What a program-key connection is**:

- It is the app of the origin that issued it: the same app folder, conversations, memory, rules and files as that web page sees (3.11).
- It can **never** manage this computer (2.9), even if the key was made from the management page; `manage` in `_webacp/info` is always `false`.
- It can list `_webacp/account`; `_webacp/account/revoke` can only revoke itself (`{key: itself}`), and `{before}` and other keys are refused; `keys/add` is not available.
- Once the key expires or is revoked, or the computer changes owner or signs out, connections are refused and open ones are closed (on expiry, within 10 seconds at most). Each handshake updates `firstUsed` / `lastUsed`.
- The **first** time a key is used (`firstUsed` goes from nothing to a value), the computer shows a notification like the one when the key was made ("A program started using the key {name} of {origin}"), once per key.
- Using this key with an `Origin`, or as the account (`token`), is refused: the relay refuses connections with `Origin` for program pairings (2.6), and the computer refuses too.

**Revoking and cleaning up**: the page uses `_webacp/account/revoke {key}` (or `{before}`); the computer deletes it, closes its connections, adds it to the revoked list, and takes its registration off the relay in the background; also tell the relay as in 2.8 (`POST /v1/account/revoke`). On the computer: `webacp apps` lists "Keys for programs" separately (origin, name, expiry), `webacp revoke <origin, start of the key, or name>` revokes one, and `webacp logout` deletes them all and takes each registration off the relay. A running `webacp up` removes expired program keys from the relay and the list every hour.

**The limits when offline**: while the computer is offline it cannot take registrations off the relay (no network at `logout` or `revoke`). It still refuses locally at once, so the leftover registration only lets that key reach the relay: it can connect to the relay and ask whether this computer is online (2.7), but the computer closes it every time, and it never reaches an agent; `webacp revoke` or the expiry cleanup can take it off once the computer is back online. The other way round, when the page revokes a program key while the computer is offline (telling only the relay), an optional change on the relay (`crates/webacp-relay`: pairing connections without `Origin` also check the account's revoked list) stops it on the relay first, for at most 31 days (how long the relay keeps revocations); without that change, after the computer comes back online, it still accepts the key until some page sends it the revocation again.

## 3. A complete session

```
browser                                        device / agent
  │ ── _webacp/info ─────────────────────────▶ │  agents and folders available
  │ ── _webacp/tools/register (optional) ────▶ │  tools the page offers the agent
  │ ── initialize (_meta.webacp.agent) ──────▶ │  starts the agent process
  │ ── session/new {cwd} ────────────────────▶ │
  │ ── session/prompt ───────────────────────▶ │
  │ ◀──────────────── session/update (stream)─ │  text, thoughts, tool calls, plans…
  │ ◀──────── session/request_permission ───── │  the person confirms on the page
  │ ── answer to the permission ─────────────▶ │
  │ ◀───────────────── _webacp/tools/call ──── │  the agent calls a page tool
  │ ── tool result ──────────────────────────▶ │
  │ ◀────────── result of session/prompt ───── │  stopReason
  │ ── session/cancel (any time) ────────────▶ │
```

### 3.1 Asking the device

```json
→ {"jsonrpc":"2.0","id":1,"method":"_webacp/info","params":{}}
← {"jsonrpc":"2.0","id":1,"result":{
     "device":"ppsqvu…","name":"lins-mac","version":"0.1.0",
     "agents":[
       {"id":"claude","name":"Claude Code","command":"npx","deniedModes":[],"available":true},
       {"id":"codex","name":"Codex","command":"npx","deniedModes":[],"available":true},
       {"id":"goose","name":"goose","command":"goose","deniedModes":[],"available":false}],
     "roots":["/Users/lin/projects"],
     "running":null,
     "parked":[{"run":3,"agent":"claude","sessions":["3c8f…"],"seconds":610,"parkedSeconds":42}],
     "limits":{"agents":4,"runningAgents":1,"parkSeconds":7200,"maxParked":8,"terminals":8,"queued":16},
     "features":["terminals"]}}
```

- `available`: whether the device can find this agent's command. Found does not mean the agent is signed in.
- `roots`: the folders the device allows. A session's `cwd` must be one of them or inside one.
- `deniedModes`: permission modes the device does not allow switching to (section 6); empty by default.
- `running`: the agent running on this channel.
- `parked`: agents this page left earlier that are still waiting for it to come back (3.7).
- `limits`: how many agents the device runs at once at most, and how many now (not counting those waiting to be resumed). `parkSeconds`, `maxParked` (since 0.11): how many seconds an agent is kept after its page left, and how many each device keeps at most (3.7); devices without these fields keep them 300 seconds, 8 at most.
- `name`: the device's name.
- `features` (since 0.11): an array of strings, what the device can do beyond its version number, one name per thing, in no order. `"terminals"`: several pages can use the same agent (3.13); `"tasks"`: scheduled tasks (3.14), missing when the device owner turned them off; `"push"`: the device sends Web Push itself (3.15). Devices advertising `"workspace-write-if-unchanged"` support conditional text updates (3.11). `"voice-unqueue"` (unreleased): `_webacp/voice/unqueue` exists (3.8.1). `"voice-dictate"` (unreleased): calls can only dictate (`dictate`) and send `_webacp/voice/partial` while someone talks (3.8.1); a device without it would take a dictation for a call and give the words to the agent, so pages must not dictate with it. `"context"` (unreleased): a page can ask what is in a conversation's context (`_webacp/context`, 3.16). Treat a missing feature list as an empty array. `limits.terminals`, `limits.queued`: how many pages one agent takes at most, how many prompts it queues at most.
- `lockRoots`, `autoUpdate` (since 0.1.2): whether pages may add and remove shared folders (3.9), whether the device updates itself (3.10).
- `speech` (since 0.1.1): `{"engine": null}` in 0.7–0.9; since 0.10, `{"engine": "webacp-speech", "languages": …, "call": {"rate": 16000}}` when local speech is available (3.8).
- `programKeys` (since 0.11): when `true`, keys for programs can be made (2.10); program-key connections also have `program: {origin, name, expires}`.

### 3.2 Registering the page's tools (optional)

Register them **before** `session/new`. The tools appear to the agent as an MCP server named `webacp`, so the tool names the agent sees usually carry a prefix, for example `webacp: get_page_note`.

```json
→ {"jsonrpc":"2.0","id":2,"method":"_webacp/tools/register","params":{"tools":[
     {"name":"get_page_note","description":"Read the note the person has open in this web page.",
      "inputSchema":{"type":"object","properties":{}}}],
   "instructions":"These tools belong to the notes app the person has open. …"}}
← {"jsonrpc":"2.0","id":2,"result":{"registered":1}}
```

- **File parameters** (since 0.1.7): add `"x-webacp-file": true` to a parameter's schema and the agent only has to pass a file path (relative to the session folder, or an absolute path inside the shared folders). Before forwarding to the page, the device reads the file and replaces the parameter with `{"path": "...", "bytes": 1234, "base64": "..."}`. All attachments together must fit in 16 MB per call (since 0.11). Each file must be inside the shared folders and not one that holds passwords or keys (as for `_webacp/file/read`, 3.12); when it is not found, outside the shared folders, such a file or too large, the device answers the agent with an error itself and forwards nothing. Agents cannot carry large binaries, so this is how the models, pictures and documents they make reach the page.
- **Tools that wait for the person** (since 0.11): add `"x-webacp-person": true` at the top level of `inputSchema`. When several pages are attached to the same agent, such a call goes to every page, and the person answers on whichever one they are at (3.13).
- `instructions` (optional, at most 8000 characters): tells the agent what these tools are for and when to use them. It is given to the agent as the `instructions` of the `webacp` MCP server (Claude Code puts them in its system prompt). The demo uses it to tell the agent it can draw interactive interfaces in the conversation with `show_widget`, pop up forms with `ask_user`, and so on (`web/src/lib/demo/tools/tools.ts`).

- Each tool has MCP's `Tool` format: `name`, `description`, `inputSchema` (must be an object).
- `name` may use only letters, digits and `_`, may not contain `__`, may not end with `_`, and is at most 48 characters. Otherwise the whole request fails (`-32602`) and no tool is registered.
- Calling again replaces all previously registered tools. Claude Code and Codex see the change in a new session; goose sees it on the next turn.

### 3.3 Starting the agent

This is ACP's `initialize` with one more field, `params._meta.webacp.agent`, naming the agent to start. Without it, the device starts the first agent it can find.

```json
→ {"jsonrpc":"2.0","id":3,"method":"initialize","params":{
     "protocolVersion":1,"clientCapabilities":{},
     "clientInfo":{"name":"my-app","version":"1.0.0"},
     "_meta":{"webacp":{"agent":"claude"}}}}
← {"jsonrpc":"2.0","id":3,"result":{"protocolVersion":1,"agentInfo":{"name":"@agentclientprotocol/claude-agent-acp","title":"Claude Agent","version":"0.115.0"},"agentCapabilities":{…}}}
```

`_meta.webacp.cwd` (optional, since 0.3.3): the folder the coming session will use. When it is in a shared folder or in this app's own folder, the agent process starts in it; otherwise it starts in the first shared folder. Some agents (WorkBuddy Code, as measured) run shell commands in the process's folder rather than the session's `cwd`, so relative paths end up somewhere else.

Agents published as npm packages (Claude Code's and Codex's adapters, WorkBuddy Code) are installed and kept up to date by the device itself (since 0.3.4): a few seconds after `webacp up` starts, they are installed in the background; after that it checks for a new version every 6 hours and installs it in the background into a new version folder; the next session uses the new version, and running sessions are not affected. So starting an agent usually takes a fraction of a second to a second or two. Right after the device is installed, before a package is ready, it starts through `npx`: the first time may need a download of up to about 2 minutes, so the interface needs a "starting" state.

### 3.4 Sessions, prompts, cancelling

Exactly as in ACP; for the fields see ACP's [Session Setup](https://agentclientprotocol.com/protocol/session-setup) and [Prompt Turn](https://agentclientprotocol.com/protocol/prompt-turn):

```json
→ {"jsonrpc":"2.0","id":4,"method":"session/new","params":{"cwd":"/Users/lin/projects/site","mcpServers":[]}}
← {"jsonrpc":"2.0","id":4,"result":{"sessionId":"3c8f…","modes":{"currentModeId":"default","availableModes":[…]}}}

→ {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{"sessionId":"3c8f…","prompt":[{"type":"text","text":"…"}]}}
← {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"3c8f…","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"…"}}}}
…
← {"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn"}}

→ {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"3c8f…"}}
```

`mcpServers` must be present (ACP requires the field), but the device ignores what is in it (section 6).

**Attachments.** Besides text, `prompt` can hold ACP's other content blocks, if the agent declared `agentCapabilities.promptCapabilities` in its answer to `initialize`:
- Pictures: `{"type":"image","mimeType":"image/png","data":"<base64>"}`, needs `image: true`.
- Text files: `{"type":"resource","resource":{"uri":"file:///notes.md","mimeType":"text/markdown","text":"…"}}`, needs `embeddedContext: true`; where it is not supported, put the file's content in a text block.

- Voice: `{"type":"audio","mimeType":"audio/wav","data":"<base64>"}`. If the agent declared `audio: true` it gets it as is; otherwise the device converts it (3.8), so the page can always send it this way.

The whole message must stay under the single-message limit (section 7); shrink large pictures in the page first.

**The app's own context (since 0.11).** Apps often put their own instructions into the prompt (for example a `<app-guide>…</app-guide>` block before the first prompt). Add `"_meta":{"webacp":{"context":true}}` to such a content block and the device knows the person did not say it:

```json
→ {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{"sessionId":"3c8f…","prompt":[
     {"type":"text","text":"<app-guide>…</app-guide>","_meta":{"webacp":{"context":true}}},
     {"type":"text","text":"Help me plan this week"}]}}
```

- The block goes to the agent as usual, content and order unchanged, with only `_meta.webacp` removed (other keys in `_meta` stay); it is recorded in the conversation as usual, and the record keeps the mark (3.11).
- The device does not use it as the conversation's title, nor treat it as the person's words: when the conversation moves to another agent, it is marked separately as `<context from="app">` in the conversation handed to the new agent; the background memory upkeep ignores it.
- Older devices that do not know the mark forward it to the agent as is (ACP allows `_meta` on content blocks); no error, only titles and memory work as before.

**Model and thinking level.** An agent can give `configOptions` in its answer to `session/new` (ACP's [Session Config Options](https://agentclientprotocol.com/protocol/session-config-options)), for example Claude Code's `category: "model"` and `category: "thought_level"`. The page can:
- pass values chosen earlier in the parameters of `session/new` (the agent ignores those it does not know);
- change them with `session/set_config_option {sessionId, configId, value}`; the agent answers with all current options;
- watch for `config_option_update` in `session/update`, sent when the agent changes an option itself.

**Reconnecting.** When the page's connection drops (phone asleep, network change, relay restart), it should reconnect by itself: quickly at first, then slower (1, 2, 4… seconds, at most 30), and at once when the network comes back (the `online` event) or the page becomes visible again. After reconnecting, use `_webacp/resume` to get the same agent back (3.7); the conversation goes on and the person does nothing.

**Sending in a row.** An ACP agent handles one `session/prompt` at a time. When the person sends another message while the agent is still busy, the page should queue it and send it once this turn's result is back (several can be merged into one `prompt`); to send at once, `session/cancel` first. The demo does this. Since 0.11: the device queues too: prompts sent while busy are not passed to the agent but sent one by one after this turn ends, and every page can see that queue (3.13).

**Starting another conversation.** To end the current agent and start a new conversation, send `_webacp/stop` (a request; answer `{"stopped":true|false}`), then `initialize` again. Unlike disconnecting, the agent ends at once and is not kept for resuming (3.7). Since 0.11: when other pages are attached to this agent, only this page leaves and the agent does not end (answer `{"stopped":true,"ended":false}`, 3.13).

### 3.5 Permission requests

Before running commands, changing files or calling tools, the agent sends ACP's `session/request_permission` **request** to the browser. Show it to the person and send their choice back as the answer:

```json
← {"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"3c8f…",
     "toolCall":{"toolCallId":"toolu_01…","title":"Write secret.txt", …},
     "options":[{"optionId":"allow-once","name":"Yes","kind":"allow_once"},
                {"optionId":"allow-always","name":"Yes, and don't ask again …","kind":"allow_always"},
                {"optionId":"reject","name":"No","kind":"reject_once"}]}}
→ {"jsonrpc":"2.0","id":0,"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}
```

- When the person closes the dialog, or you sent `session/cancel`, answer `{"outcome":{"outcome":"cancelled"}}`. ACP requires that cancelling answers every still-open permission request this way.
- If the browser does not answer within **5 minutes**, the device answers `cancelled` for you and tells you to close the dialog:
  ```json
  ← {"jsonrpc":"2.0","method":"_webacp/permission_expired","params":{"id":0}}
  ```
- When several pages are attached to the same agent (since 0.11), the permission request goes to every page; the first answer counts, and the other pages get `_webacp/answered` and close their dialogs (3.13).
- What choosing `allow_always` does is up to the agent; usually it is written into **the agent's settings on the person's machine** and applies later in the person's own terminal too. Apps should not click "always allow" for the person.

### 3.6 When the agent calls a page tool

When the agent calls a tool you registered, the device sends the browser a **request**. Its `id` is a string starting with `webacp:`, so it never clashes with the agent's request ids:

```json
← {"jsonrpc":"2.0","id":"webacp:1","method":"_webacp/tools/call","params":{"name":"get_page_note","arguments":{}}}
→ {"jsonrpc":"2.0","id":"webacp:1","result":{"content":[{"type":"text","text":"Launch moved to March 3."}]}}
```

- `result` is MCP's `CallToolResult`: a `content` array, optionally `isError: true`. A result in another shape is turned into its JSON text.
- If you answer with a JSON-RPC `error`, the agent gets an error result stating the reason, and the session goes on.
- Text over 100 KB is truncated, with a note saying so. A call may run up to **600 seconds**. While waiting, the device sends the agent keepalives and progress, so slow tools are not timed out by the agent.
- Before a tool call the agent usually sends a permission request first (see 3.5).
- If `structuredContent` in `result` does not appear in any text block, the device appends its JSON as a text block, because some agents give the model only the text.
- MCP requires `structuredContent` to be an **object**. With an array or any other value the agent judges the whole call failed, so the device drops it (turning it into a text block if there is no text). To return a list, wrap it: `{"notes":[…]}`.
- When the agent cancels a call (for example the person did `session/cancel`), the device sends the notification `{"method":"_webacp/tools/cancel","params":{"id":"webacp:1"}}`. Just stop working on it; answering or not does not matter.
- When several pages are attached to the same agent (since 0.11), the call is run by the page that sent the current turn's prompt; the other pages get `_webacp/tools/called` and update their interface from it; tools marked `x-webacp-person` go to every page, and the first answer counts (3.13).
- Registering tools after the session started: the device tells the agent the tool list changed. Claude Code and Codex only use the new tools in the next session; goose can use them on the next turn.

### 3.7 Resuming after a disconnect

When the page disconnects (reload, network loss, closed tab) and its agent already had a session open, the device does not end the agent at once but **keeps it for a while**: 2 hours by default (since 0.11; 5 minutes in 0.10.4 and earlier); the device owner can change it with `park_minutes` in `config.toml` (1 to 1440 minutes), and the current value is `limits.parkSeconds` in `_webacp/info`. Meanwhile the agent's process stays (holding memory) and what it says is buffered, up to 16 MiB; past that, the agent is ended. Permission requests still time out after 5 minutes and are answered `cancelled`, with a `_webacp/permission_expired` following in the buffer (since 0.11), so the page closes that dialog as usual after resuming; calls to page tools fail at once.

When the same page (the same key) connects again:

```json
→ {"jsonrpc":"2.0","id":7,"method":"_webacp/info"}               // look at parked
→ {"jsonrpc":"2.0","id":8,"method":"_webacp/resume","params":{"run":3}}   // without run, takes the first
← {"jsonrpc":"2.0","id":8,"result":{"run":{"run":3,"agent":"claude","sessions":["3c8f…"],…},
     "initialize":{…the agent's original answer to initialize…},"buffered":12}}
← …the 12 buffered messages, in their original order…
```

Then carry on as if nothing happened, with the same `sessionId`. The agent's process is the same, and so is its conversation context.

Note:
- Only the original page key can resume. Other pages of the same app join it with `_webacp/attach` (since 0.11, 3.13): that is joining, not taking over.
- Agents waiting to be resumed do **not** count toward the running limit (section 6); each device keeps 8 at most by default (`max_parked`, 1 to 64, `limits.maxParked`), and beyond that the oldest is ended.
- A page can open several connections at once, each running its own conversation (since 0.3.6). So when a connection `initialize`s a new agent, the device **no longer** ends the other agents this key left: they may belong to another conversation that has not had time to resume. If you do not want them, pass `_meta.webacp.endParked: true` in `initialize`; otherwise they end on their own when their time is up (`limits.parkSeconds`).
- The buffered messages may contain answers to requests made on the old connection. So do not reuse request ids across connections; for example, count up from a timestamp. Ignore ids you do not recognise.
- **What was on its way when the connection went is not in the buffer.** Nobody confirms receipt, and the device buffers only what the agent says once it knows the page is gone, so a piece of a reply or a tool's result can be missing after a resume. Since 0.11, come back with `_webacp/attach` instead and draw the end of the conversation from the record (3.13): nothing is missing and nothing comes twice. On older devices read the record after the turn has ended (`_webacp/conversations/read`, 3.11).
- If the agent has already ended (kept past its time, process exited, buffer full, device restarted or updated), fall back to ACP's standard way: after `initialize`, restore the session with `session/load {sessionId, cwd, mcpServers}`, if the agent supports `loadSession` (Claude Code and Codex both do).
- When the same app is open in several browser tabs, each tab has its own connection and its own conversation. The `parked` list is shared by the whole key, so all tabs see the same one: do **not** claim from it by sessionId, or you take over an agent another tab left (since 0.11: you can `_webacp/attach` by sessionId: several tabs use this agent together, and nobody is taken over, 3.13). To restore from the record, the page should `session/load` directly or read `_webacp/conversations`, starting the agent again; and do not send `endParked`, which ends the agents of every tab under this key. This is advice on page behaviour; the protocol itself is unchanged.

### 3.8 Speech

**Since 0.10, when the computer has speech installed, the computer recognizes speech and reads aloud** (DESIGN.md section 18). All inference runs on this computer, with no online service. Which languages are installed: `speech.languages` in `_webacp/info` (for example `["zh", "en"]`). When it is empty but `speech.engine` is `"webacp-speech"`, the page can ask the device to install them (`_webacp/speech/install`; without languages it installs the computer's own system language); until then the page reads aloud with the browser's own `speechSynthesis` and sends voice messages to the agent as recordings (see below). The demo downloads no models into the browser.

**Asking and installing.**

```json
→ {"jsonrpc":"2.0","id":1,"method":"_webacp/speech/info"}
← {"jsonrpc":"2.0","id":1,"result":{"engine":"webacp-speech","installed":["ja"],"default":"ja","rate":24000,"installing":null,
     "languages":{"ja":{"name":"日本語","installed":true,"download":0,"voice":"supertonic3:F1","recognizer":"SenseVoice Small (int8)",
                        "voices":[{"id":"supertonic3:F1","name":"Female 1","gender":"female","model":"Supertonic 3"}, …]},
                  "ru":{"name":"Русский","installed":false,"download":1072000000, …}}}}
```

- `voices`: the voices available for this language; `id` is written `model:voice`. `voice` is the one in use: when the page names none, the one set for this language in `[speech.voices]` of `config.toml`, otherwise the model catalog's default.
- `_webacp/speech/install {"langs": ["ru"]}`: downloads and installs in the background, and answers `{"installed": [...]}` only when done. Without languages it installs the first two in the computer's preferences (`computerLanguages` in `_webacp/speech/info`). Several installs can run at once; `installing` in `_webacp/speech/info` lists the installs in progress (each `{lang, done, total}`; `lang` may be `"en,zh"`), whoever started them. While downloading, the device sends `_webacp/speech/progress {"lang", "done", "total"}` (bytes). Models come from webacp's own mirror, `models.webacp.dev`, and every file's sha256 is checked.
- `_webacp/speech/warm {"lang"?}`: loads this language's models into memory ahead of time (used when entering a continuous voice conversation); answers `{"warming": true}`.

**Reading aloud (streaming, sentence by sentence).** While receiving the agent's reply, the page hands the new text to the device; the device splits it into sentences as it arrives and sends each piece as soon as it is made, so the next sentence is being made while one is heard:

```json
→ {"jsonrpc":"2.0","id":2,"method":"_webacp/speech/say","params":{"stream":"reply-7","text":"はい、わかりました。まず設定","more":true}}
← {"jsonrpc":"2.0","id":2,"result":{"stream":"reply-7","lang":"ja","voice":"supertonic3:F1","rate":24000}}
→ {"jsonrpc":"2.0","id":3,"method":"_webacp/speech/say","params":{"stream":"reply-7","text":"ファイルを開いてください。","more":false}}
← {"jsonrpc":"2.0","method":"_webacp/speech/audio","params":{"stream":"reply-7","seq":0,"rate":24000,"mimeType":"audio/pcm;encoding=s16le","data":"<base64>","text":"はい、わかりました。"}}
← {"jsonrpc":"2.0","method":"_webacp/speech/audio","params":{"stream":"reply-7","seq":1, …}}
← {"jsonrpc":"2.0","method":"_webacp/speech/done","params":{"stream":"reply-7","stopped":false}}
```

- `stream`: a name the page picks; text with the same name is joined. `more: true` means more is coming; the last call gives `more: false` (`text` may be empty), and after reading it all the device sends `_webacp/speech/done`.
- `flush: true` (optional, with `more: true`, unreleased): say the text given so far now, without waiting for more to make a whole sentence. For when the agent stops to ask the person or to run a tool; otherwise what it just said ("…may I?") waits for a next sentence that does not come.
- `voices` (optional): the voice the page chose for each language (`{"zh": "moss-nano:Lingyu"}`), used for this text and for sentences in other languages within it; `voice` takes precedence over it.
- `lang` (BCP-47, optional): without it, `[speech] lang` in `config.toml`, then the computer's system language (if installed), otherwise the first installed one. Cantonese is `yue` or `zh-HK`. `voice` (optional): an `id` listed by `_webacp/speech/info`; an unknown voice falls back to the default. A language that is not installed gets the error `-32002`.
- When a sentence is in another language: if the voice speaks that language, it switches (an English sentence in a Japanese reply); if it does not and the computer has that language installed, that language's voice reads it (an English voice meets a Chinese sentence: the Mandarin voice reads it). Markdown marks are not read; code blocks and URLs are skipped.
- `_webacp/speech/audio`: 16-bit little-endian mono PCM at `rate` hertz (24000 for all now), at most 1 second per piece; `seq` is continuous from 0; the first piece of a sentence carries `text` (that sentence). The page plays them back to back in `seq` order (the demo uses Web Audio, see `DeviceVoice` in `web/src/lib/demo/voice/voice.ts`).
- `_webacp/speech/stop {"stream"?}`: stop at once (without `stream`, everything of this page): queued text is dropped, the piece being made stops before the next, then `_webacp/speech/done {stopped: true}` follows. Use it when the person interrupts.
- On errors the device sends `_webacp/speech/error {"stream", "message"}`. When the page leaves, the device stops all its reading.

**Recognition.**

```json
→ {"jsonrpc":"2.0","id":4,"method":"_webacp/speech/transcribe","params":{"data":"<base64 WAV>","lang":"zh"}}
← {"jsonrpc":"2.0","id":4,"result":{"text":"今天下午3点，我要去医院看牙医。","lang":"zh"}}
```

Record as WAV (16 kHz mono 16-bit recommended; the demo's `toWav`). `lang` is a hint and can be left out (Mandarin, Cantonese, Japanese and Korean are detected automatically; European languages use the European recognition model).

**Voice messages.** The page can also put a recording into `session/prompt` as an `audio` content block (3.4). When the agent does not accept audio (common agents do not), and the computer has recognition installed and the recording is WAV, the device recognizes it on this computer, replaces the content block with text (`[Voice message, transcribed on this computer] …`) for the agent, and tells the page:

```json
← {"jsonrpc":"2.0","method":"_webacp/voice/transcript","params":{"text":"今天下午3点……","language":"zh"}}
```

When it cannot (not installed, not WAV, recognition failed), it does as in 0.7: the device saves the recording as a temporary file (kept for a day) and replaces the content block with a note asking the agent to transcribe it with tools on this computer, and not to upload it to an online service.

**Old method.** `_webacp/speak` (0.3's whole-text reading) still answers `-32002`, so old pages switch to the browser's voice.

**When several pages are attached to the same agent (since 0.11, 3.13).** Speech belongs to each connection; the device does not relay it between pages:

- Reading aloud: `_webacp/speech/audio` / `done` / `error` go only to the page that sent that `_webacp/speech/say`; each page has its own set of `stream` names, so two pages using the same name do not affect each other; `_webacp/speech/stop` stops only its own. So which page reads a reply out is the page's decision; the device does not deduplicate for pages. We suggest only the page that sent this turn's prompt reads (`mine: true` in `_webacp/turn_started`, or it uses the agent alone), and pages that only display do not, or two devices in the same room will each read it.
- Installing: `_webacp/speech/progress` goes only to the page that sent `_webacp/speech/install`; other pages see it under `installing` in `_webacp/speech/info`.
- Voice messages: `_webacp/voice/transcript` goes only to the page that sent the recording. In `_webacp/turn_started` (or `_webacp/queue` while queued), other pages see the replaced content block in `prompt`: the recognized text (`[Voice message, transcribed on this computer] …`), or the note when that failed. The same as the agent and the conversation record get, not the recording itself. Recognition finishes before the prompt is passed to the agent (or enters the queue), so when several pages send at once, the order is by when recognition finished.

### 3.8.1 Calls (since 0.11)

Talk to the agent as on a phone call: the page only keeps sending what the microphone hears to the device and plays the sound the device sends back; **all judgment happens on the device**:

- Only voices count: keyboards, mice, fans and room noise do not (Silero VAD, built into webacp, no need to wait for the speech program).
- A few words that the recognizer says were mostly music or another sound, not speech, are not a turn (music is often heard as "Mm", "嗯" or "Baby"); nor is a lone "um", "嗯" or "呃", unless the agent just asked a question (unreleased). Longer speech over music counts as usual.
- How long a pause means the person finished is chosen by the person (`pause`); when they think while talking or talk for a long time it waits longer, never shorter than chosen.
- At 30% and 50% of that pause the device hears what was said so far (unreleased): at 30% a plain question (question words, long enough), at 50% a finished sentence (long enough, not ending in a word that leads on, such as "and" or "然后"), ends the turn there without waiting the whole pause. Pausing and going on is not affected.
- Once they finish, the device recognizes the text, gives it to the agent as a `session/prompt` turn itself, and reads the reply as it is written (only the gist, about 320 characters, up to the end of that sentence).
- When the person starts talking while the agent is speaking: it first lowers the agent's voice; once it is sure it is a person talking (about 200 ms), it stops reading and cancels the agent's turn; the next prompt tells the agent how far the person heard.
- What the agent says while it is working with tools does not interrupt it; it is sent together once the turn ends.
- The same while the agent waits for the person's permission (`session/request_permission`, unreleased): talking does not cancel the turn; the words wait (`heard` with `queued: true`; the page may take "yes" / "no" as the answer and `unqueue` them). When the device cuts a turn short itself (a barge-in), and when a turn ends with permission requests still open, the device answers them `cancelled` and sends every page `_webacp/answered {"from": null}`, so the card closes. A permission request that arrives after a barge-in cancelled its turn (the agent sent it before it knew) is answered the same way.

A non-empty `speech.call` in `_webacp/info` (`{"rate": 16000}`) means calls are supported; at least one language must also be installed (`speech.languages`).

```json
→ {"jsonrpc":"2.0","id":5,"method":"_webacp/voice/call","params":{"sessionId":"sess-1","pause":1.5,"lang":"zh"}}
← {"jsonrpc":"2.0","id":5,"result":{"rate":16000,"encoding":"s16le"}}
→ {"jsonrpc":"2.0","method":"_webacp/voice/hear","params":{"data":"<base64>"}}                       (sent all the time)
← {"jsonrpc":"2.0","method":"_webacp/voice/hearing","params":{"on":true}}
← {"jsonrpc":"2.0","method":"_webacp/voice/heard","params":{"turn":"webacp-call-7-1","text":"明天天气怎么样？","lang":"zh"}}
← {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk", …}}}
← {"jsonrpc":"2.0","method":"_webacp/speech/audio","params":{"stream":"call-1","seq":0, …}}
→ {"jsonrpc":"2.0","method":"_webacp/voice/hear","params":{"data":"<base64>","playing":{"stream":"call-1","seq":3}}}
← {"jsonrpc":"2.0","method":"_webacp/voice/barge","params":{"action":"duck"}}
← {"jsonrpc":"2.0","method":"_webacp/voice/barge","params":{"action":"interrupt"}}
← {"jsonrpc":"2.0","method":"_webacp/voice/turn_ended","params":{"turn":"webacp-call-7-1","stopReason":"cancelled","error":null}}
```

**What the page sends.**

- `_webacp/voice/call {sessionId, pause?, lang?, voices?, spoken?, endOn?, bargeIn?, wakeWord?, smartBarge?, context?}`: starts a call in one session of this channel; when already calling in this session, only changes the settings (another session hangs up the old one).
  - `pause`: how many seconds of pause mean the person finished (default 1.5, 0.5–30).
  - `lang`: language hint for recognition and reading (BCP-47); without it, detected automatically; reading locks to the response's script. `voices`: as in `_webacp/speech/say`.
  - `spoken`: at most how many characters of each reply are read (up to the end of that sentence; default 320, `0` reads it all).
  - `endOn`: `"pause"` (default), a pause means finished; `"tap"`, only `_webacp/voice/tap` does.
  - `bargeIn`: `"natural"` (default, duck then interrupt on sustained speech over estimated echo), `"wake"` (duck on speech and interrupt only when an early probe or utterance matches `wakeWord`), or `"tap"` (ignore voice barge; only `_webacp/voice/tap` interrupts).
  - `wakeWord`: comma/pipe/slash-separated wake phrases used when `bargeIn: "wake"` (supports greetings, primary names of multi-word agents, and fuzzy/homophone matching).
  - `smartBarge`: boolean (default `false`); when `true` in `"natural"` mode, onset emits `action: "pause"` instead of immediate cancellation and waits for sustained speech or a non-backchannel transcript before cancelling, resuming playback via `action: "resume"` on coughs or brief backchannels.
  - `context`: content blocks put after the person's words in every turn (the page's own context); written into the conversation record.
  - `dictate`: boolean (unreleased). `true` makes it dictation: each stretch of speech heard comes back to the page as `_webacp/voice/heard {text, lang, dictated: true}` and never goes to the agent; the agent's replies are not read, its turns do not hold the floor, and `tap` only ends what is being said. The page puts the words in its message box for the person to edit and send.
  - Without this session (no answer yet to `session/new` / `load`) it answers `-32602`; without speech installed, `-32002`. Answers `{rate: 16000, encoding: "s16le"}`.
- `_webacp/voice/hear {data, playing?}` (notification): the microphone's sound, 16 kHz mono 16-bit little-endian PCM, base64, any piece length (50–100 ms recommended). The page keeps sending and judges nothing; turn on the browser's echo cancellation (`echoCancellation: true`) so the reading is not taken for the person's voice.
  - `playing`: the reading piece `{stream, seq}` the page was playing while recording this piece; leave it out when nothing is playing. From it the device knows which sounds may be echo and how far the person heard.
  - The device's clock is the sound it receives: pieces arriving late or in batches are judged the same; if the page sends nothing, time does not move.
- `_webacp/voice/tap`: the person tapped: if they spoke, that counts as finished; if not, it counts as interrupting (stops the reading and the agent's turn).
- `_webacp/voice/mute {on}`: mute: everything heard is dropped and nothing is judged.
- `_webacp/voice/next {prompt}`: content blocks for the next turn only (for example what was just selected on the page).
- `_webacp/voice/unqueue` (unreleased; `"voice-unqueue"` in the device's `features`): drop the words waiting for the agent's turn to end (those `heard` with `queued: true`), so they are not sent; answers `{dropped}`. For a page that used them as an answer ("yes" said to a permission request).
- `_webacp/voice/hangup`: ends the call and stops what is being read. The device ends it by itself when the page leaves or the agent exits (for the latter it sends `_webacp/voice/ended {reason}`). When `hear` arrives on a connection with no call (say webacp restarted and the relay put the page back on this channel), the device also sends `_webacp/voice/ended {reason}` (unreleased; at most every two seconds), so the page calls again.

**What the device sends.**

- `_webacp/voice/hearing {on}`: the person started speaking (`true`); or the sound just now was nothing (`false`: a cough, a knock on the table).
- `_webacp/voice/partial {text}` (unreleased): while the person is still talking, what was heard so far (about every 0.7 s, for turns up to 30 s). For showing only; the turn's words are the `heard` ones.
- `_webacp/voice/heard {turn, text, lang, queued?}`: what the person said, given to the agent as a prompt turn at once (the page draws it as the person's message). `queued: true`: the agent is using tools, so this is sent after the turn ends (another `heard` with `turn` comes then). `turn` is the id of this prompt turn.
- `session/update`: the agent's reply is forwarded to the page as usual; the **answer to this prompt turn is not forwarded**, and `_webacp/voice/turn_ended {turn, stopReason, error}` comes instead.
- `_webacp/speech/audio` / `done`: the reading's sound; `stream` is `call-<n>`, played in `seq` order as in 3.8; the page plays it as it arrives. Pieces still on the way from an interrupted reply are not forwarded. The page's own `_webacp/speech/say` should not use stream names starting with `call-`.
- `_webacp/voice/barge {action}`: `duck` lowers the reading's volume (the reference app lowers it to ~1/4), `release` restores it, `pause` pauses playback pending two-phase `smartBarge` confirmation, `resume` restores paused playback on backchannels or coughs, `interrupt` stops at once and drops pieces not yet played.
- `_webacp/voice/woke {text, remainder}`: sent when a `bargeIn: "wake"` probe or candidate matched a wake word (`remainder` is the follow-up command, if any).
- `_webacp/voice/error {message}`: for example, this turn could not be recognized.

`session/prompt` sent by the page itself is forwarded as usual; while it runs the device counts the agent as busy, and what the person says waits until it ends. Prompts sent by the device carry two notes before and after the person's words (only for the agent, not written into the conversation record): the call's note (the reply will be read aloud: speak plainly, in short sentences), and how far the person heard when last interrupted.

**When several pages are attached to the same agent (3.13).** A call belongs to the connection that started it: `_webacp/voice/*` notifications and `call-<n>` reading go only to it, and other pages sending it `tap`, `mute` and so on get `-32602` (no call on that connection). Each turn of the call is a turn of this agent; like this page's own prompts, it goes through the device's queue, one turn at a time:

- Other pages get `_webacp/turn_started` as usual (`prompt` is the words heard, without the device's two notes to the agent; `mine: false`), the agent's reply, and `_webacp/turn_ended`.
- While another page's turn is running, what the person says waits in the device's queue (each page gets `_webacp/queue`) and goes to the agent when its turn comes. That turn's reply is not read to the person on the call; the person speaking again or `tap` does **not** cancel the other page's turn.
- Interrupting cancels only a turn this connection started itself (the call's, or a prompt this page sent).
- When this page leaves the agent (`_webacp/stop`, dropped for falling behind, the agent ended), the call ends and the page gets `_webacp/voice/ended {reason}`.

Program connections (2.10) can make calls just like web pages. Scheduled task runs (3.14) have no page attached and cannot have calls.

### 3.9 Folders (since 0.1.2)

After the first install, changing folders all happens on the page; nobody needs to log in to the computer:

```json
→ {"method":"_webacp/folders","params":{"path":"/Users/lin/projects"}}       // without path: lists the shared folders
← {"result":{"path":"/Users/lin/projects","parent":"/Users/lin","folders":[{"name":"site","path":"/Users/lin/projects/site"}]}}
→ {"method":"_webacp/folders/create","params":{"parent":"/Users/lin/projects","name":"new-idea"}}
← {"result":{"name":"new-idea","path":"/Users/lin/projects/new-idea"}}
→ {"method":"_webacp/roots/add","params":{"path":"~/work"}}                  // share one more folder, saved in the device's config.toml
← {"result":{"roots":["/Users/lin/projects","/Users/lin/work"],"added":"/Users/lin/work"}}
→ {"method":"_webacp/roots/remove","params":{"path":"/Users/lin/work"}}
```

- `folders` lists only subfolders inside the shared folders (hidden ones only with `hidden: true`), at most 1000.
- To share a new folder, people often do not know its path: `_webacp/browse {path?, hidden?}` (since 0.1.4) lists folder names across the whole computer (folder names only, no files), for a management page to draw as a tree to pick from. Without `path` it returns the starting points: the home folder (`kind: "home"`) and other disks and mount points (`kind: "disk"`). Each folder has `shared`, whether it is already shared. A whole disk (`/`, `C:\`) cannot be shared.
- `_webacp/browse`, `_webacp/roots/add`, and `_webacp/roots/remove` are restricted to management origins (`manage_origins`, `https://webacp.dev` by default; never program keys). Non-management pages receive `-32001` and see `lockRoots: true` in `_webacp/info`. The device owner can also set `lock_roots = true` in `config.toml` to lock shared folders for every page.
- A session's `cwd` must still be inside the shared folders (section 6).

### 3.10 Updates (since 0.1.2)

The device updates itself: one minute after it starts, and every six hours after that, it checks GitHub for the latest version; when no agent is running it downloads it, checks the SHA-256, replaces itself and restarts in place (pages disconnect and reconnect by themselves). `auto_update = false` in `config.toml` turns automatic updates off.

When a management page (`manage_origins`, `https://webacp.dev` by default) needs a new feature of the device, it can ask it to update at once:

```json
→ {"jsonrpc":"2.0","id":10,"method":"_webacp/update"}
← {"jsonrpc":"2.0","id":10,"result":{"updated":true,"version":"0.1.3"}}    // the device then restarts; once reconnected, _webacp/info shows the new version
```

It returns `-32001` while another page's agent is running; likewise while other pages are attached to this page's agent (since 0.11, 3.13). Devices older than 0.1.2 do not have this method: the only way is to run `curl -fsSL https://webacp.dev/install.sh | sh` once on the computer (Windows: `irm https://webacp.dev/install.ps1 | iex`); after that they update themselves.

### 3.11 The app's own folder (since 0.2)

An app that keeps data needs no backend, and there is no database API: the agent creates the data the app needs (sqlite, files) in this app's own folder, and writes down in the folder's `AGENTS.md` what is stored and how to use it. Another agent reads `AGENTS.md` and carries on. Design: `docs/DESIGN.md` section 11.

```json
→ {"jsonrpc":"2.0","id":11,"method":"_webacp/workspace"}
← {"jsonrpc":"2.0","id":11,"result":{"path":"/Users/lin/webacp-apps/notes.example.com","created":true}}
→ {"jsonrpc":"2.0","id":12,"method":"session/new","params":{"cwd":"/Users/lin/webacp-apps/notes.example.com","mcpServers":[]}}
```

- One folder per app, under `~/webacp-apps/` by default, named after the origin (`https://notes.example.com` → `notes.example.com`, `http://localhost:5173` → `http-localhost-5173`; an app backend is `program-<name>`). The first call builds the skeleton: `AGENTS.md`, `CLAUDE.md`, `data/`, `files/`, `migrations/`, `.webacp/`. When the folder already exists, `created` is `false`. `workspace` in `_webacp/info` is this folder (`null` while there is none).
- This folder can be a session's `cwd` even when it is not in the shared folders; another app's folder cannot (`-32001`). `x-webacp-file` parameters can take files from here too.
- **How the rules reach the agent (since 0.3.5)**: the device puts them at the very start of each session's **first prompt** (`<webacp-context>`, not recorded in the conversation), and also as the instructions of the `webacp` MCP server. Not every agent reads MCP server instructions (Codex does not, as measured), but every agent reads the first prompt. When the session is **not** in this app's folder (for example it is opened in a project folder), the device still tells the agent where this app's data folder is; what the person asks it to keep (records, entries, settings) goes into `data/` there and is listed in `AGENTS.md`, not into the current project folder, nor into the agent's own memory or notes, unless the person says otherwise. If the folder does not exist, the device creates it first.
- When the session is in this folder, the device **always** connects the `webacp` MCP server to the agent (even without registered page tools), and starts its instructions with the folder's rules: read `AGENTS.md` first; databases go in `data/`, files in `files/`; to change a structure, write `migrations/` first, then update `AGENTS.md`; use relative paths only; earlier conversations are in `.webacp/conversations/`. The page's own `instructions` follow.
- The device records **every** conversation of this app in this folder, whether the session is in the app folder or a project folder (since 0.3.13; before, only those in the app folder), independently of the agent: it survives switching agents, devices and computers. A list item's `cwd` is the folder that conversation worked in, so a page opening it on another device can go back there:

```json
→ {"jsonrpc":"2.0","id":13,"method":"_webacp/conversations"}
← {"jsonrpc":"2.0","id":13,"result":{"conversations":[{"sessionId":"3c8f…","agent":"claude","cwd":"/Users/lin/webacp-apps/notes.example.com","title":"Keep a reading list for me","started":1796628473841,"updated":1796628498531,"file":"3c8f….jsonl"}]}}
→ {"jsonrpc":"2.0","id":14,"method":"_webacp/conversations/read","params":{"sessionId":"3c8f…","offset":0,"limit":1000}}
← {"jsonrpc":"2.0","id":14,"result":{"entries":[{"t":1796628473900,"from":"page","agent":"claude","msg":{"method":"session/prompt",…}},…],"next":null}}
```

  - Each entry is `{t, from: "page"|"agent", agent, msg}`, and `msg` is one ACP message: the page's `session/prompt`, the agent's `session/update`, and the answer that ends the turn (`result.stopReason`). Consecutive `agent_message_chunk` / `agent_thought_chunk` are merged into one; `available_commands_update` is not recorded; history the agent replays on `session/load` is not recorded twice.
  - When `next` is not `null`, continue reading from it. One call returns at most `limit` entries (default 1000), about 8 MB.
  - `usage_update` and `session_info_update` are not recorded either.
  - With `"watch": true` on `_webacp/conversations`, this connection then gets `_webacp/conversations/changed` whenever the list changes (since 0.11, 3.13).
  - One conversation is one item in the list: the latest segment's `sessionId`, `agent` and `file`, the first segment's `title` and `started`, and `segments` (each segment `{sessionId, agent, file}`, oldest first). To show the whole conversation, `read` each segment in the order of `segments`.
  - A run of a scheduled task (3.14, since 0.11) is also a conversation: its list item has an extra `task` (the task's `id`), and `title` is the task's title. Once a page continues the conversation, the item still carries `task`.
  - Content blocks the page marked as context (3.4) carry `_meta.webacp.context: true` in the record (since 0.11); skip them when showing what the person said.
- **Naming conversations** (since 0.11): by default the title is the first text the person wrote in the conversation's first prompt (blocks marked as context do not count; when the first text is entirely one `<name>…</name>` element followed by more text, that is skipped too; if the first prompt has none, later prompts are used). Names given by the person or the agent are stored on the device, so every browser sees the same:

```json
→ {"jsonrpc":"2.0","id":21,"method":"_webacp/conversations/rename","params":{"sessionId":"3c8f…","title":"This week's plan","by":"person"}}
← {"jsonrpc":"2.0","id":21,"result":{"sessionId":"3c8f…","title":"This week's plan","titleBy":"person"}}
```

  - `by` is `"person"` (default) or `"agent"` (named by the agent through a page tool). A name the person gave is not changed by `"agent"`: the call still succeeds, but answers with the stored name and `"titleBy":"person"`; the page goes by the answer. The person can change it again.
  - `title` is cleaned the way pages usually do: control characters become spaces, runs of whitespace become one space, surrounding whitespace is removed, at most 80 characters; if nothing is left, `-32602`.
  - The name belongs to the whole conversation: any segment's `sessionId` works; the name is stored on the first segment and the list shows it as usual. List items of `_webacp/conversations` have an extra `titleBy` (`"person"` or `"agent"`); a title without `titleBy` was taken by the device from a prompt, and later prompts never change a given name.
  - Only this app's own conversations can be named; a `sessionId` this app never recorded, or an app with no folder yet, gets `-32602` (as with `conversations/read`). Names are kept in `.webacp/conversations/index.json`, and survive device restarts and `webacp export` / `import`. Older devices that do not know this method answer `-32601`.
- **Continuing with another agent**: with the same agent, while its own session still exists, use `session/load`. Otherwise (another agent, another computer), open a new session and say which one it continues:

```json
→ {"jsonrpc":"2.0","id":15,"method":"session/new","params":{"cwd":"/Users/lin/webacp-apps/notes.example.com","mcpServers":[],"_meta":{"webacp":{"continues":"3c8f…"}}}}
```

  The device joins the two into one conversation, and before the new session's first `session/prompt` it puts the whole conversation so far: what both sides said, and the input and output of every tool call (blocks the page marked as context are marked separately as `<context from="app">`, since 0.11). The new agent knows what happened without reading files, and the page does nothing else. This handover is not recorded. If `continues` is not a session this app recorded, it is ignored.
- **Memory**: `memory/` holds what conversations left behind (`INDEX.md`, `person.md` about the person, files by topic); the injected rules ask every agent to read it first and to write what it learns into it. After each conversation ends (or after 10 minutes without a new turn), the device also has an agent fold the new content in, in the background: it may only change files in `memory/`, and the device answers its permission requests. Blocks the page marked as context are not part of what is folded in (since 0.11). Agents waiting to be resumed (3.7) have not ended, but their conversations are folded in after 10 minutes without a new turn anyway. `memory.updating` being `true` in `_webacp/info` means this app is being folded in now; `memory` being `null` means the device owner turned the feature off (`[memory] enabled = false` in `config.toml`).
- **Goals and proposals** (built into the device in 0.3 to 0.7; since 0.8 the demo's own, see `docs/DESIGN.md` sections 12 and 13): the device no longer creates `goals/`, `business/` and `proposals/` in the app folder or tells agents those rules, and `_webacp/goals`, `_webacp/proposals` and `_webacp/proposals/answer` are removed. The demo brings its own rules and files with `workspace/setup` below, reads goals and proposals with `workspace/files` and `file/read`, and writes the person's answers to proposals with `workspace/write` (`web/src/lib/demo/coach/loop.ts`).
- **Rules the app brings** (since 0.3.13): an app brings its own ways of working, which apply to any agent:

```json
→ {"jsonrpc":"2.0","id":19,"method":"_webacp/workspace/setup","params":{
     "rules": "Reading lists go in lists/books.md; mark finished books with the date.",
     "upkeep": {"prompt": "Bring lists/ up to date.", "writable": ["lists"], "readOnly": ["lists/README.md"]},
     "files": [{"path": "lists/README.md", "content": "How to write a reading list…"}]
   }}
← {"jsonrpc":"2.0","id":19,"result":{"path":"/Users/lin/webacp-apps/notes.example.com","created":false,"files":["lists/README.md"]}}
```

  - Creates the folder if there is none. `rules` and `upkeep` are **replaced whole** each time; leaving one out clears it. `files` only writes files that do not exist yet (the person and agents may have changed them); `files` in the result are those written this time. If any item is invalid, nothing is written (`-32602`).
  - The agent in a session is told the folder's basic rules (data, migrations, memory, conversation records) plus `rules`; the background upkeep does memory, then `upkeep.prompt`. Pages should call it before opening a session (`session/new`). An app that never called it has only the folder's basic rules, and its background upkeep only does memory (since 0.8; before, it was the device's built-in goal loop).
  - The background upkeep may only change `memory/` and the top-level folders listed in `writable`; files in `readOnly` (and the folders holding them) cannot be touched; `data/`, `files/`, `migrations/` and hidden folders cannot be listed in `writable`. It still runs no commands.
  - Paths are relative to the folder, and may have no `..`, hidden names or symbolic links. Limits: `rules` 16000 characters, `upkeep.prompt` 8000 characters, `files` 64 of 200 KB each, `writable` 8, `readOnly` 32.
- **Writing a file in the folder** (since 0.8): the app writes one text file in its own folder, creating or overwriting it (for example the person's answer to a proposal):

```json
→ {"jsonrpc":"2.0","id":20,"method":"_webacp/workspace/write","params":{"path":"proposals/distance-is-enough.md","content":"# …\nStatus: approved (2026-12-10, by the person)\n…"}}
← {"jsonrpc":"2.0","id":20,"result":{"path":"proposals/distance-is-enough.md","bytes":512}}
```

  The path rules are those of `setup` (relative to the folder, no `..`, hidden names or symbolic links, and no writing through a symbolic link); it cannot write into `data/`, `files/` or `migrations/` (those are the agents' and the device's); at most 200 KB; the whole file is replaced at once, never half-written.

- **Updating a document after review** (since 0.11). Check `_webacp/info.features` for `"workspace-write-if-unchanged"` before sending `ifSha256`. Older devices may ignore the field and overwrite the file unconditionally. Hash the exact bytes that were reviewed with SHA-256 and encode the digest as 64 lowercase hexadecimal characters. For a UTF-8 file, preserve all whitespace and line endings.

  Send the digest alongside `path` and the replacement `content` in `_webacp/workspace/write`. Success returns `{"path":"notes.md","bytes":18,"written":true}`. A different digest, a missing file or an existing file over 200,000 bytes returns `{"path":"notes.md","written":false,"reason":"changed"}` without creating the file or its parent directories. Re-read the document and ask for a fresh decision. A malformed digest, invalid path or non-regular target is an invalid request (`-32602`). Omitting `ifSha256` keeps the original write semantics and response.

  The device serializes workspace writes from its pages through the check and replacement. On Unix filesystems that support directory locking, cooperating device processes also share a lock. An external editor that ignores the lock can still change the file between checking and replacing it.

- **Seeing what is in the folder** (since 0.3.13):

```json
→ {"jsonrpc":"2.0","id":20,"method":"_webacp/workspace/files","params":{"path":"lists"}}
← {"jsonrpc":"2.0","id":20,"result":{"path":"/Users/lin/webacp-apps/notes.example.com/lists","entries":[{"name":"books.md","path":"…/lists/books.md","folder":false,"size":312,"modified":1796628473841}],"truncated":false}}
```

  - Lists only the app's own folder; without `path`, the top level; hidden items and symbolic links are not listed. At most 1000 entries at a time. Read file contents with `_webacp/file/read` (3.12).
- Moving to another computer: the person runs `webacp export <origin>` on the old computer and `webacp import <file>` on the new one, then pairs with the app once more; `_webacp/workspace` then returns the folder that moved.

### 3.12 Opening files on the computer (since 0.3.7; reading in parts since 0.9)

When the agent refers to a file on its computer in a reply, the page can turn the path into a link. `path` can be absolute, relative to the session folder, or a home path starting with `~/` (since 0.10.4). On click, the page asks for the whole file:

→ {"jsonrpc":"2.0","id":11,"method":"_webacp/file/read","params":{"path":"/Users/lin/notes.md","preview":true}}
← {"jsonrpc":"2.0","id":11,"result":{"path":"/Users/lin/notes.md","name":"notes.md","mime":"text/markdown","size":1832,"modified":1796911442607,"text":"…"}}

or for a part of it (since 0.9, files of any size; seeking in audio and video and paging through large files rely on it):

→ {"jsonrpc":"2.0","id":12,"method":"_webacp/file/read","params":{"path":"/Users/lin/talk.mp4","offset":1048576,"length":1048576}}
← {"jsonrpc":"2.0","id":12,"result":{"path":"/Users/lin/talk.mp4","name":"talk.mp4","mime":"video/mp4","size":73400320,"modified":1796911442607,"offset":1048576,"base64":"…"}}

- Only files in `roots` and in this app's own `workspace` are read; the path is first `canonicalize`d (resolving `..` and symbolic links), and anything that lands elsewhere is refused (`-32602`).
- **Files that hold passwords or keys are never given** (since 0.9, `-32001`, not even from a shared folder): `.env`, `.env.*`, `*.env` (except samples like `.env.example`); any file in `.ssh/`, `.gnupg/`, `.aws/`, `.azure/`, `.gcloud/`, `.kube/`, `.docker/`, `.git/`, `.password-store/`, `.terraform.d/`, `.zsh_sessions/`, `.config/gh/`, `.config/gcloud/`, `.config/solana/`, `Library/Keychains/`, `.local/share/keyrings/`; SSH keys such as `id_rsa*`, `id_ed25519*`; `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `*.ovpn`, `*.gpg`, `*.asc`, `*.keychain`, `*.keychain-db`; Ethereum keystores (`UTC--*`); `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `.htpasswd`, `credentials`, `credentials.json`, `credentials.toml`, `.credentials.json`, `secrets.json`, `secrets.y(a)ml`, `service-account.json`, `auth.json`; browsers' stores (`Cookies`, `Login Data`, `Login Data For Account`, `Web Data`, `Local State`, `cookies.sqlite`, `logins.json`, `key3.db`, `key4.db`, `signons.sqlite`, and their journals); shell histories (`.*_history`, `fish_history`, `ConsoleHost_history.txt`, `.histfile`); and webacp's own settings folder (except the app's own folder). Judged by the whole path, whichever folder is shared, and it cannot be turned off in settings: an agent may refer to such a file by mistake, or be led into it. The same rule holds for `x-webacp-file` parameters (3.2).
- Only regular files; `mime` follows the extension, `modified` is the modification time (ms).
- Whole file: text types (`text/*`, `application/json`) go in `text`, others in `base64`. With `preview: true` at most 2 MB, otherwise 16 MB as before; anything larger is an error (never truncated).
- In parts: giving `offset` means reading a part; when `length` is missing or too large it counts as 1 MiB; at most `length` bytes from `offset` go in `base64`, up to the end of the file (an `offset` past the end gives an empty string). `length: 0` asks only for the size, type and time.
- The page handles it by `mime`. The reference app opens PDF and Office documents in a side-by-side preview pane (`_webacp/file/extract`, `_webacp/file/read`), shows small pictures and text in place, and opens audio/video/other files in `webacp.dev/f/` (`docs/DESIGN.md` section 17). `_webacp/file/list {cwd, query?, limit?}` lists bounded workspace files for `@` mentions; `_webacp/file/extract {path?, base64?, name?, pages?, sheet?, rows?, maxChars?}` extracts Markdown, spreadsheet tables, or slides from PDF and Office documents (`docx`, `xlsx`, `pptx`, `ods`, `doc`, `xls`, `ppt`); `_webacp/file/upload {name, mime, base64}` uploads attachments into the app workspace.
- Older devices that do not know this method return `-32601`, and the page should suggest updating webacp; devices before 0.9 do not know `offset` and read the whole file, so check the device version first.

### 3.13 One agent, several terminals (since 0.11)

The same person may have this app open on a computer and on a phone, both connected to the same device. Browsers are only terminals and the conversation is on the device: any page of the same app can attach to a running agent, speak from whichever end, and all ends see the same conversation. (A "terminal" here is a page attached to an agent; it has nothing to do with the terminals the management page opens on the computer, `_webacp/manage/terminal/*` (2.9).)

**How to know the device supports it**: `features` in `_webacp/info` contains `"terminals"`. Older devices have no `features` and answer `-32601` to the new methods below; then `initialize` as before, followed by `session/load`.

**Attaching**:

```json
→ {"jsonrpc":"2.0","id":30,"method":"_webacp/attach","params":{"sessionId":"3c8f…","label":"iPhone"}}
← {"jsonrpc":"2.0","id":30,"result":{
     "run":{"run":3,"agent":"claude","sessions":["3c8f…"],"seconds":610},
     "initialize":{…the agent's original answer to initialize…},
     "session":{…the agent's answer to session/new (or load) for this session: modes, configOptions…},
     "terminal":2,
     "terminals":[{"terminal":1,"label":"MacBook"},{"terminal":2,"label":"iPhone"}],
     "turn":{"turn":7,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false},
     "queue":[],
     "record":{"sessionId":"3c8f…","lines":42},
     "following":2}}
← …followed at once by 2 catch-up messages (see below)…
```

- Who can attach: pages the device trusts that belong to the **same app**: a pairing of this origin, or a browser the owner granted to this origin (2.8), treated alike. It compares the origin itself, which must be exactly that of the page that started the agent (programs without an origin compare the name given at pairing); pages with the same app folder name but a different origin (`http://x.com` and `https://http-x.com` both have the folder name `http-x.com`) can read the same record but cannot attach to its agent. It works while the agent is being used by another page and while it waits to be resumed (3.7). Pages of other apps cannot attach, and cannot see it.
- Once a page with end-to-end encryption (2.5) has been on an agent, unencrypted connections cannot attach to it and get `-32004`: otherwise what it says would cross the relay in plaintext. An agent started by an unencrypted page can be attached by an encrypted one (after which unencrypted ones can no longer attach).
- When no running agent holds this session (it ended, or there never was one), the answer is `-32002`, as when `_webacp/resume` has nothing to resume. Then `initialize` as before, followed by `session/load`.
- `label` (optional): the name other pages see for this page, at most 80 characters, not checked by the device. It can also go in `_meta.webacp.label` of `initialize` or `label` of `_webacp/resume`. Without it, a page that came in with an account uses the `label` from signing in (2.8), otherwise an empty string.
- `terminal`: the number the device gives this page on this agent; the page cannot pick it. Other pages see it as `from.terminal`, so nobody can pose as anybody else (`label` is only for display).
- `-32001` is returned when: this connection already has an agent; the agent already has 8 pages; this session is in the middle of `session/load` (the agent is replaying history) — attach a little later.

**Drawing the conversation after attaching (nothing missed, nothing twice)**:

1. Read **the first `record.lines` lines** of the record with `_webacp/conversations/read {sessionId, offset, limit}` (when reading in several calls, `limit` is `lines - offset`). That is everything written to the record at the moment of attaching.
2. Then draw, in the order received, every message that came after the answer: first the `following` catch-up messages — this session's latest `available_commands_update` / `usage_update` / `session_info_update` (the record does not keep these), the part the agent is saying that is not yet in the record (one merged `agent_message_chunk` or `agent_thought_chunk`), agent requests nobody has answered yet (for example permission requests, as they were) — and then everything after.

The device guarantees: what the agent said before the moment of attaching and the record keeps is either in the first `lines` lines or in the catch-up messages; everything after attaching arrives live; nothing is in both. (The device writes the record, forwards messages and attaches new pages under one lock.) Hold the messages received while reading the record, and draw them after. When `record` is `null`, this session has no record and you can only draw from now on.

- `turn` not `null`: the agent is handling a turn, and `from` is the page that sent the prompt; this turn's prompt is already in the record. `queue`: queued prompts (see below). `session`: the page draws modes and model options from it.

**Everyone gets it**: everything the agent says (`session/update`, its requests, `_webacp/agent_exited` and so on) goes to every attached page, each encrypted with that page's own keys (2.5). The only exception is answers: the answer to a request goes only to the page that sent it. Two pages using the same request id is fine; the device keeps them apart.

What other pages did, you learn from these notifications:

```json
← {"jsonrpc":"2.0","method":"_webacp/turn_started","params":{"turn":8,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false,"prompt":[…this turn's content blocks…],"queued":"q3"}}
← {"jsonrpc":"2.0","method":"_webacp/turn_ended","params":{"turn":8,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false,"stopReason":"end_turn","queued":"q3"}}
← {"jsonrpc":"2.0","method":"_webacp/terminals","params":{"terminals":[{"terminal":1,"label":"MacBook"},{"terminal":2,"label":"iPhone"}]}}
```

- `turn_started`: a turn has started. `prompt` is the content blocks the sending page gave, the same as the agent and the conversation record get (recordings the agent cannot take are already replaced with the recognized text or the note, 3.8, without the recording itself; blocks marked as context still carry `_meta.webacp.context`, 3.4; the rules the device adds for the agent are not in it); the page draws what the person said from it. `queued` appears only when this prompt was queued. `mine`: whether you sent it.
- `turn_ended`: the turn has ended, with `stopReason`; with `error` when the agent answered with an error. The page that sent the prompt also gets the answer to `session/prompt` as usual.
- When they are sent: when the agent has pages besides the one that sent the prompt, or the prompt was queued, they go to **every** page (including the sender, `mine: true`). A page using the agent alone, sending its own prompt without queuing, gets nothing extra, as before.
- `terminals`: when a page attaches or leaves, sent to the other pages, listing all pages attached now.

**One turn at a time, the queue is on the device** (owner: "messages sent from the other end while busy: queue them instead of interrupting the current turn. And show them"):

- While the agent is handling a turn, `session/prompt` from any page (including the one that started this turn) is not passed to the agent but enters the queue, first come first served. Every page gets the whole queue (an empty array means it is empty):

  ```json
  ← {"jsonrpc":"2.0","method":"_webacp/queue","params":{"items":[{"id":"q3","from":{"terminal":2,"label":"iPhone"},"mine":true,"request":41,"at":1796628498531,"sessionId":"3c8f…","prompt":[{"type":"text","text":"Add Sunday too while you're at it"}]}]}}
  ```

  `request` is given only to the page that sent it: the id of its `session/prompt` request, whose answer comes only once this item has actually run. In `prompt`, pictures and audio have their `data` removed (replaced by an approximate `bytes`), and file text is at most 2000 characters (cut, marked `resource.truncated: true`).
- When a turn ends (the agent answered this turn's prompt: `end_turn`, `cancelled` or an error all count), the head of the queue starts at once, and new prompts cannot jump the queue. **One item, one turn, never merged**: each sender gets the `stopReason` of its own turn, and the record has them one by one. Pages that want merging merge on their side before sending.
- `_webacp/queue/remove {id}` → `{"removed":true}`: withdraw an item; any page can. The page that sent it gets `{"stopReason":"cancelled","_meta":{"webacp":{"removed":true}}}`; it never reached the agent and is not recorded.
- `_webacp/queue/send_now {id}` → `{"next":true}`: make this item run next, and cancel the current turn: the device sends `session/cancel` and answers `cancelled` for this session's open permission requests (every page gets `_webacp/answered` with `from` `null`). The rest of the queue stays.
- When the `id` is not found (already started, already withdrawn), both methods answer `-32602`.
- `session/cancel` (from any page) cancels the current turn without clearing the queue; the next item starts as usual. To avoid hitting the next turn, put the turn to cancel in `params._meta.webacp.turn` (from `turn` in `turn_started` and `_webacp/attach`): if that turn has already ended, the device drops the cancel; `_meta.webacp` is removed before passing it to the agent. Without it, it is forwarded as before.
- At most 16 items and 16 MB in all; beyond that, that `session/prompt` gets `-32001`.
- After all pages have left (the agent waits to be resumed, 3.7), the queue stays and keeps running one by one: these are all things the person said. If the sending page is gone, nobody receives that turn's answer; other pages can see its `turn_started` / `turn_ended`, and the record has it.
- When the agent exits, pages whose items had not had their turn get a `-32002` error.
- Pages that never send while busy (pages that queue themselves as in 3.4) see no difference.

**Agent requests: the first answer counts**: the agent's requests (most often permission requests) go to every page. The first answer goes to the agent; the other pages get this, and close the dialog:

```json
← {"jsonrpc":"2.0","method":"_webacp/answered","params":{"id":0,"from":{"terminal":2,"label":"iPhone"},"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}}
```

Late answers are dropped by the device without an error. The 5-minute timeout and `_webacp/permission_expired` work as before, sent to every page. A page that attaches while a request is still open gets it in the catch-up messages.

**Page tools**:

- The tools the agent sees are the union of what the pages registered: for the same name, the definition of the earliest attached page wins; `instructions` come from the earliest attached page that registered tools. Pages of the same app usually register the same ones. When a page that registered tools leaves, the union is recomputed; if none of the remaining pages ever registered any, the tools stay as they are.
- A call is run by **the driver** by default: the page that sent the current turn's prompt. If it has left or did not register this tool, another page that registered it runs it (a page that never registered any tools counts as able to run anything, as before); if no page can run it, the agent gets an error result stating the reason, as when there is no page.
- Once a call has a result, the other pages get this and update their own interface from it (for example the app's `ui_render`), without answering:

  ```json
  ← {"jsonrpc":"2.0","method":"_webacp/tools/called","params":{"name":"ui_render","arguments":{…the agent's arguments…},"result":{…CallToolResult…},"from":{"terminal":1,"label":"MacBook"}}}
  ```

  The page that ran it does not get it. `arguments` are exactly what the agent gave (`x-webacp-file` parameters are still paths; use `_webacp/file/read` for the file content). Not sent for calls the page answered with an error or that were cancelled. Pages that attach later see it through `tool_call` / `tool_call_update` in the record.
- **Tools that wait for the person** (for example a question form): add `"x-webacp-person": true` at the top level of `inputSchema`. Such a call goes to **every** page that registered it, the person answers on whichever end they are at, and the first answer counts; the other pages get `_webacp/tools/cancel` (close the form) and `_webacp/tools/called`, in no fixed order.

  ```json
  {"name":"ask_user","description":"Ask the person and wait for the answer.","inputSchema":{"type":"object","x-webacp-person":true,"properties":{"question":{"type":"string"}}}}
  ```

- The 600-second limit, keepalives, result size and `_webacp/tools/cancel` rules are unchanged (3.6). If the page running a call leaves midway, the call fails (it is not handed to another page to run again, to avoid doing it twice); later calls are run by other pages.

**Leaving and ending**:

- Closing the connection is leaving. When the last page leaves, the agent waits to be resumed as in 3.7, whichever page left last: the key that originally started it can `_webacp/resume`, and any page of the same app can `_webacp/attach`. Once taken, it is no longer in `parked`.
- `_webacp/stop`: while other pages are attached, only this page leaves, answering `{"stopped":true,"ended":false}`, and the agent keeps running; only when it is the last one does the agent end, answering `{"stopped":true}` as before.
- However many pages are attached, it counts as one running agent (`max_agents`, section 6).
- When the device has 64 MB queued up for a page and not yet delivered (the page is falling behind), the device drops it so it does not hold back the agent and the other pages: it gets `_webacp/detached {reason}`, after which this connection has no agent and can `_webacp/attach` again.
- A page whose pairing or account grant is revoked is disconnected at once, and so leaves the agent; later messages no longer go to it. Its queued prompts are dropped (they never reached the agent; other pages get a new `_webacp/queue`); if the running turn is its own, the device sends `session/cancel` and answers `cancelled` for this turn's open permission requests (`_webacp/answered`, `from` `null`). If it is the last page, the agent ends without waiting to be resumed.
- Management (2.9) looks only at the connection itself: attaching to an agent does not let a page manage the computer. `_webacp/manage/restart` ends all agents, attached pages or not; `_webacp/update` (3.10) answers `-32001` while other pages are attached to the same agent.
- `_webacp/file/read` (3.12) works per connection: an attached page is like the page that started the agent: relative paths start at this session's folder, `~/` at the home folder, the same reading in parts, and the same refusal of files that hold passwords or keys.
- Speech (3.8) works per connection: reading sound, install progress, and text recognized from voice messages (`_webacp/voice/transcript`) go only to the page that made the request, not to other pages attached to the same agent. When a page disconnects or is revoked, the device stops its reading; `_webacp/stop` and `_webacp/detached` only leave the agent and do not stop its reading.

**Keeping the sidebar in step**: ask `_webacp/conversations` with `"watch": true`, and from then on, whenever this app's conversation list changes (a conversation got a new prompt, a turn ended, it was renamed), this connection gets (merged about every 0.3 seconds):

```json
← {"jsonrpc":"2.0","method":"_webacp/conversations/changed","params":{"sessions":[{"sessionId":"3c8f…","what":["prompt","turn"]}]}}
```

`what` is some of `prompt`, `turn`, `title`. It only says which conversation changed and how, without content; the page reads `_webacp/conversations` again. The connection gets it whether or not it is attached to that agent. `"watch": false` cancels.

### 3.14 Scheduled tasks (since 0.11)

An app can register things to do at set times: tidy the review list every morning, check something every hour. When the time comes, the device starts an agent in this app's own folder (3.11) to do it, **whether or not any page is connected**; when done, it is recorded as one of this app's conversations, and the result is passed on to the page: connected pages get a notification, browsers that are not connected get a push (3.15). Design: DESIGN.md section 19. Only usable when `features` in `_webacp/info` contains `"tasks"`.

A task, as the page sees it:

```json
{
  "id": "daily-review",
  "title": "Daily review",
  "prompt": "Prepare today's review list …",
  "schedule": {"kind": "daily", "time": "08:00", "days": [1,2,3,4,5]},
  "enabled": true,
  "agent": "claude",
  "created": 1796628473841,
  "next": 1796714400000,
  "running": false,
  "last": {"at": 1796628000000, "ended": 1796628042000, "status": "needs_you", "sessionId": "3c8f…",
           "summary": "12 cards due; list is in data/today.md",
           "refused": ["run a command: curl https://example.com/cards"], "seen": false, "contained": true}
}
```

- `id`: chosen by the page, `^[a-z0-9][a-z0-9-]{0,62}$`. `title`: 1–80 characters, one line. `prompt`: 1–8000 characters.
- `schedule` is one of three:
  - `{"kind":"daily","time":"HH:MM","days":[0..6]}`: the computer's local time; `days` can be left out (0 is Sunday); left out or empty means every day. The device returns `days` sorted and deduplicated, and without this field for every day.
  - `{"kind":"interval","minutes":N}`: 15 ≤ N ≤ 10080, counted from the **end** of the last scheduled run (the first from creation).
  - `{"kind":"once","at":<Unix ms>}`: must be in the future when registered; after it runs the task stays, with `next` `null`.
- `enabled`: `true` when left out. `agent`: an optional agent id; without it the field is absent and the device picks: the one the person used most recently in this app, then Claude Code, then any installed one. If the named agent is not installed, that run is recorded as `failed`. **Agents the device cannot make "ask first" are not used for tasks** (among the built-in ones, Grok Build and Antigravity: the device does not know an asking mode for them): naming one records the run as `failed`, and automatic picking skips them. Agents the device owner added in `config.toml` are not under this rule.
- `next`: the time of the next run; when it is due and waiting to run, that (past) time; `null` when disabled, when a `once` has run or was missed, or when the device owner turned tasks off.
- `running`: a run of this task is in progress. Still `false` while waiting behind another task.
- `last`: the last run, `null` if it never ran.
  - `status`: `"done"` (the turn ended normally, with no refused requests), `"needs_you"` (it ended, but the device refused at least one of its permission requests), `"failed"` (the agent did not start, exited midway, timed out, or did not end normally).
  - `summary`: the first line with content in the agent's last message, with leading `#`, `*`, `-`, `>` removed, at most 200 characters; an empty string if none. For `failed`, an English reason written by the device, for example `Timed out after 15 minutes.`, `The agent "x" is not installed on this computer.`.
  - `refused`: the refused requests, at most 8 lines of at most 200 characters each, written for people (format under "permissions" below).
  - `sessionId`: the conversation this run was recorded as (3.11); `null` if no session was opened.
  - `seen`: `false` until the page calls `_webacp/tasks/seen`.
  - `contained`: whether this run's agent was **contained from the start** (see "Running" below). `true`: the device started this agent its own way, it had no means to run commands or reach the network, and the person's own allow rules did not apply; `false`: the device has no such way (or the run failed before the session opened), so for operations the agent does not ask the device about, it followed its own rules. A missing field counts as `false`. The page decides from it how to explain this result to the person.

**Methods** (all requests; each app sees and changes **only its own** tasks, separated by origin as app folders are):

| Method | Parameters | Result |
|---|---|---|
| `_webacp/tasks` | none | `{"tasks":[…], "limits":{"tasks":16,"minInterval":15}, "now":<Unix ms>, "utcOffset":<how many minutes the computer is ahead of UTC now>}`, sorted by `created` |
| `_webacp/tasks/put` | `{id, title, prompt, schedule, enabled?, agent?}` | `{"task":…}`. Creates; when `id` exists, replaces its whole definition, keeping `created` and `last`. Creates the app folder if there is none |
| `_webacp/tasks/remove` | `{id}` | `{"removed":true\|false}`; a run in progress is stopped and leaves no result |
| `_webacp/tasks/run` | `{id}` | `{"started":true}`: run once now, without changing its schedule. Answers once queued, without waiting for it to finish |
| `_webacp/tasks/seen` | `{ids?}` (all when left out) | `{}`: marks `last.seen` as `true` |

- If any item of `put` is invalid, nothing is written and it returns `-32602`, with the item named in `message`. If the device owner turned tasks off (`[tasks] enabled = false` in `config.toml`), or this app already has 16 tasks and this `id` is new, it returns `-32001`.
- When a definition is replaced with an unchanged `schedule`, timing carries on as before (changing a title does not restart an `interval`, nor make a `once` that has run run again; `put`ting the same past `once` again is not an error). When `schedule` changes, or a disabled task is enabled again, timing starts from now: runs missed while disabled are not made up.
- `run`: returns `-32002` when this task is running or already queued; `-32602` for an unknown `id`; `-32001` when the device owner turned tasks off. Disabled tasks can also be run by hand this way.
- `tasks`, `remove` and `seen` still work after the device owner turns tasks off (tasks registered before are still listed and can be deleted; only their `next` is `null`).

**Notifications**. When one of this app's tasks is `put`, removed, starts or finishes running, the device notifies every connected page of it (all connections of the same origin):

```json
{"jsonrpc":"2.0","method":"_webacp/tasks/changed","params":{"id":"daily-review","task":{…}}}
{"jsonrpc":"2.0","method":"_webacp/tasks/changed","params":{"id":"daily-review","removed":true}}
```

- A connection counts as "connected", and gets notifications, only from its first `_webacp/*` request (usually `_webacp/info`): by then it has passed the device's checks, and an encrypted connection has finished its handshake. "Connected browsers get no push" in 3.15 goes by this too.
- `seen` sends no notification.
- "Connected" is about the connection, not which agent it is attached to (3.13): pages that started their own agent, pages attached to another page's agent, and pages attached to no agent all get it; after `_webacp/stop` or `_webacp/detached` they still get it as long as the connection is open.
- Program connections (2.6, 2.10) can use the methods of this section, for the tasks of their app, and also get the notifications.

**When they run.**

- Scheduling lives in the device process (`webacp up` / the background service) and does not depend on browsers being connected. The device looks every 15 seconds, so a run is at most 15 seconds late.
- The whole device **runs one task at a time**; due tasks queue in the order they became due; a task already queued or running is never queued twice.
- A run takes one agent slot (section 6). When the slots are full it waits, retrying every 10 seconds; this is not a failure.
- **Missed runs** (computer off or asleep): when the device finds that the time of a `daily` or `once` has passed without a run, it makes up **one** run (not one per miss), provided the missed time is less than 24 hours ago; older ones are not made up. An `interval` runs when due, and if late, still only once.
- `daily` is computed fresh each time from the computer's local time then, so errors do not add up. It is also right on daylight-saving days: when that time does not exist that day (the clock jumped forward over it), it runs at the first moment after the jump; when it exists twice (the clock went back), it runs only at the first.
- A run lasts at most 15 minutes; then it is stopped and recorded as `failed`.
- **Only tasks of apps the device still allows run**: the pairing still exists, or the owner's account grant (2.8) has not expired and was not revoked. After a pairing is revoked, the tasks stay in the app folder but no longer run; a run in progress is stopped within 10 seconds, leaving no result.

**Running.**

- **Contain the agent first, then let it work.** The device can only refuse operations the agent **asks** about; what the agent does without asking (commands and tools the person allowed before, commands it considers read-only) the device does not see. So each agent can come with "how to start when nobody is watching" parameters, which a task puts into the `_meta` of `session/new` when opening its session (sessions opened by pages do not carry them). When they are present and the session opened, `last.contained` is `true`.
  - The built-in **Claude Code** has these parameters: it does not read the user, project or local settings files (so the allow rules, hooks and plugins in them do not apply, and every operation that needs permission comes to ask the device); of its built-in tools it keeps only five file tools: read, write, edit, find by name, find by content; no shell, no network, no sub-agents; it connects no MCP servers the device did not give; the file tools cannot leave the session folder in any mode. The cost: sign-in is not stored in the settings files and is unaffected, but setups that authenticate through `apiKeyHelper` or `env` in the settings files do not work in tasks; the app folder's `CLAUDE.md` is not read automatically (the folder's rules are still in the first prompt).
  - The other built-in agents (Codex, goose, OpenCode, WorkBuddy Code, DeepSeek Harness) have none: the device does not know of such an entry point in their adapters. They can still run tasks, with `contained` `false`; what they ask the device is answered by the rules below, and what they do not ask follows their own rules.
  - Agents the device owner added can set `unattended_meta = { … }` in `[[agents]]` of `config.toml` (a table, put into `_meta` as is).
  - The wording in `<webacp-task>` changes with it: for a contained agent it says "anything else cannot be done in this run or will be refused"; for one that is not, it says "anything else will be refused if you ask, and must not be done without asking either; nobody is watching this run". The latter is only an instruction, not a limit.
- After opening the session and before sending the prompt, the device makes sure the agent is in an asking mode (Claude Code's `default`, Codex's `read-only`, and so on): if the session's answer names another mode, or names none and the device could not set it when opening the session, it sets it again; if that fails, the run is recorded as `failed` and the agent is allowed to do nothing.
- The device opens a session in the app folder, like a session a page opens there: the first prompt starts with the folder's rules (`<webacp-context>`, including the `rules` the app brought with `workspace/setup`), then a note from the device (`<webacp-task>`: this is a scheduled run, nobody is here, it cannot ask questions, there are no page tools, what it can and cannot do, and finally a request to write the result in one line), and only then the task's `prompt`.
- **The device answers permissions** (nobody is there to click):
  - Allowed: reading files in the app folder; creating, changing and deleting files in the app folder, except hidden paths (any part of the path starting with `.`, for example `.webacp/`, which holds the tasks themselves and the app's `setup`).
  - Everything else is refused: running commands, using the network, moving files, any place outside the folder, requests that do not make clear what operation they are or which files they touch. When a request carries a command or a URL (`command`, `cmd`, `script`, `url` in `rawInput`), it is refused whatever kind of operation it claims to be.
  - **Every** place a request touches must pass: `locations`, the diff content (`path` of each item in `content`; the new name of a rename appears only here), and fields in `rawInput` whose names end in `path`. Paths are judged after resolving symbolic links; any with `..` or starting with `~` are refused.
  - When a request does not give its kind of operation (`kind`), the one the agent gave earlier in `tool_call` for the same `toolCallId` is used; if neither, it is refused.
  - It only ever answers "this once" (`allow_once` / `reject_once`), never "always".
  - Each refusal adds a line for people to `last.refused`, written as "what: object": `run a command: <command>`, `use the network: <address or title>`, `move a file: <title>`, `change a file outside the app's folder: <path>`, `read a file outside the app's folder: <path>`, `change a hidden file: <path>`, `change the app's folder itself: <path>`, `change files without saying which: <title>`, `read files without saying which: <title>`, `use a tool (<kind>): <title>`, `use a tool that does not say what it does: <title>`, and `do something it could only be allowed for good: <title>` (it could have been allowed, but the agent only offered "always allow"). Identical lines are recorded once.
  - `fs/*` and `terminal/*` requests from the agent are still refused outright (section 6).
  - These rules only cover what the agent **asks** the device. An agent that is not contained (`contained: false`) does not ask about operations the person set to "always allow", so the device cannot stop them (section 6, item 7); a contained agent has none of those means, and everything left that needs permission comes to ask.
- **Record**: the run is recorded in the app folder like a session a page opened (3.11), listed by `_webacp/conversations` and readable with `conversations/read`. Its list item has an extra `"task":"<task id>"`, and `title` is the task's title. The prompt in the record has two blocks: first the device's `<webacp-task>`, carrying `_meta.webacp.context: true` (like blocks the page marks as context, 3.4: not the person's words, skipped when shown, not used as a title, not treated as the person's words in handovers or memory upkeep; the mark is not passed to the agent), then the task's `prompt`. `<webacp-context>` is still not recorded. Memory upkeep after the conversation happens as usual. Pages watching the conversation list with `"watch": true` (3.13) get `_webacp/conversations/changed` as usual: `prompt` when the prompt is sent, `turn` when the run ends. It can be named like other conversations (`conversations/rename`, 3.11): a name the person gives stays, and so does `task`.
- **A task's run is not an agent pages can attach to** (3.13): it has no page, and only the device answers it. During the run, `_webacp/attach` to its session gets `-32002`; it never appears in `running` or `parked` of any page's `_webacp/info`, and does not count as waiting to be resumed; it does count as a running agent (`limits.runningAgents`). Its conversation record can be read while it runs.
- When the run ends, the agent process stops. A page can later bring the session back with `session/load` and carry on talking when someone is there (like other ended sessions, if the agent supports it).

### 3.15 Push from the device (since 0.11)

Even while the page is closed, the device can tell the person something: it sends a Web Push message straight to the browser's push service, **not through the relay**. It is used for task results now; the message has a `kind`, so other things can use it later. Only usable when `features` in `_webacp/info` contains `"push"`. Design: DESIGN.md section 19.

How: the page subscribes to push with **a VAPID key pair the browser generated itself** (P-256), and hands the subscription together with this key pair to the device (over an end-to-end encrypted connection). The device signs the VAPID token with it (RFC 8292), encrypts the content to this subscription (RFC 8291, `aes128gcm`), and POSTs it straight to the push service. This key pair can only be used to push to this one browser.

```json
→ {"jsonrpc":"2.0","id":21,"method":"_webacp/push/subscribe","params":{
     "endpoint":"https://fcm.googleapis.com/fcm/send/…",
     "keys":{"p256dh":"<base64url, 65 bytes, uncompressed P-256 point>","auth":"<base64url, 16 bytes>"},
     "vapid":{"publicKey":"<base64url, 65 bytes>","privateKey":"<base64url, 32 bytes>"},
     "subject":"mailto:me@example.com","lang":"zh"}}
← {"jsonrpc":"2.0","id":21,"result":{"subscribed":true}}
```

| Method | Parameters | Result |
|---|---|---|
| `_webacp/push/subscribe` | see above; `subject` and `lang` (`"en"` or `"zh"`, `"en"` when left out) are optional | `{"subscribed":true}`. Subscribing the same `endpoint` again replaces it. At most 8 subscriptions per app; beyond that, the oldest is removed |
| `_webacp/push/unsubscribe` | `{endpoint}` | `{"removed":true\|false}` |
| `_webacp/push/test` | `{endpoint?}` | `{"sent":<n>,"failed":[{"endpoint":"<host name only>","status":410,"error":"…"}]}`: sends a test message to this browser's subscriptions for this app (or the named one), waiting for the push service's answer (at most 10 seconds each). `status` 0 means it could not connect |

- Program connections (2.6, 2.10) have no browser: all three methods answer `-32001`.
- Everything is per app (origin) and per **browser**: a subscription belongs to the browser that registered it, identified by this connection's browser public key (2.1). `unsubscribe` and `test` only touch this browser's own subscriptions; given someone else's `endpoint`, `test` returns `-32602` and `unsubscribe` answers `removed: false`.
- If anything in `subscribe` is wrong, it returns `-32602` and stores nothing: missing or malformed fields, public keys that are not points on P-256, `vapid.privateKey` and `vapid.publicKey` not being a pair, an `endpoint` that is not allowed (next item).
- **`endpoint` can only be a push service address**: `https`, default port, no user name or password, and the host name must be exactly one of these or a subdomain of one: `fcm.googleapis.com`, `push.services.mozilla.com`, `push.apple.com`, `notify.windows.com`. IP addresses are not allowed. The device owner can add more in `config.toml`: `[push] hosts = ["push.example.com"]`. Redirects are not followed when sending. This is because the address comes from the page and the request is made by the person's computer: without limits, a page could make the computer reach any address on its local network.
- Subscriptions contain keys, so they are kept in the device's own settings folder (`push.json`, readable only by the user), not in the app folder. After a pairing is revoked, or an account grant is revoked or expires, that browser's subscriptions are deleted before the device next sends a push (and at startup).
- **Who gets it**: each time a task run ends (all three `status`es), it goes to every subscription of this app, **except browsers that have a page of this app connected right now** (that page gets `_webacp/tasks/changed` and tells the person itself). "Connected" is as in the notifications of 3.14. `_webacp/push/test` ignores this rule.
- When the push service answers `404` or `410`, the device deletes the subscription. Other failures are logged as one line (host name and status code only), retried once after 30 seconds, then given up. The full `endpoint` and keys never appear in the device's log or in answers to pages.

**The request** (for whoever implements the Service Worker): `POST <endpoint>`, `TTL: 86400`, `Urgency: normal`, `Content-Encoding: aes128gcm`, `Content-Type: application/octet-stream`, `Authorization: vapid t=<JWT>, k=<vapid.publicKey>`. The JWT uses ES256; `aud` is the origin of `endpoint`, `exp` is now plus 12 hours, `sub` is the given `subject` (it must start with `https:` or `mailto:`, otherwise `https://webacp.dev` is used). Task messages also carry `Topic: <base64url of the first 24 bytes of SHA-256("task:" + task id)>`, so an older undelivered result of the same task is replaced by the new one. The body is a single record, at most about 3000 bytes of plaintext (`body` is shortened beyond that).

**Content** (JSON, UTF-8). A task result:

```json
{"v":1,"kind":"task","origin":"https://app.example","device":"ppsqvu…","deviceName":"lins-mac",
 "task":"daily-review","title":"Daily review","body":"12 cards due; list is in data/today.md",
 "status":"needs_you","sessionId":"3c8f…","t":1796628042000}
```

`body` is `last.summary`; when that is empty, a sentence the device writes in the subscription's `lang` ("Done." / "已完成。" and so on). `origin` is `null` for programs (2.6). A test message: `{"v":1,"kind":"test","origin":…,"device":…,"deviceName":…,"t":…}`. `device` is the device ID the page knows. Ignore `kind`s you do not know.

### 3.16 A conversation's context (unreleased)

The model reads much more than the person's words: the agent's system prompt, tool definitions, skills, instruction files, memory, reminders, and what the app and the device add. When the device's `features` has `"context"`, a page can ask the device what the model was actually given in a conversation, and who wrote each part.

```json
→ {"jsonrpc":"2.0","id":30,"method":"_webacp/context","params":{"sessionId":"3c8f…"}}
← {"jsonrpc":"2.0","id":30,"result":{
     "sessionId":"3c8f…","agent":"claude","version":"2.1.347",
     "evidence":"verified","why":null,
     "requests":37,"request":37,"at":"2026-12-18T02:54:37.526Z","model":"claude-…",
     "tokens":{"input":79671,"counted":true},
     "full":true,
     "authors":[{"author":"agent","items":39,"bytes":60457,"tokens":25315,"review":0,"danger":0}, …],
     "total":143,"offset":0,"next":null,
     "items":[
       {"id":0,"author":"agent","kind":"system_prompt","title":"","detail":"","label":"",
        "bytes":62,"tokens":26,"since":1,"shown":false,"sealed":false,"readable":true,
        "start":"You are a Claude agent…","findings":[]},
       {"id":39,"author":"installed","kind":"skills","title":"","detail":"31","label":"skill_listing",
        "bytes":19126,"tokens":8011,"since":1,"shown":false,"sealed":false,"readable":true,
        "start":"The following skills are available…",
        "findings":[{"rule":"claims-everything","level":"review"}]}, …]}}
```

Parameters: `sessionId` (a conversation of this app, else `-32602`); `request` (optional: which request, from 1; the latest when left out); `offset`, `limit` (optional: at most 2000 items an answer; `next` is the `offset` to read on from, `null` at the end); `subagent` (optional: ask about the account of a subagent this conversation started, see "Subagents" below).

**How far the account can be trusted** (`evidence`). The device reads the agent's own record on this computer; where there is none it falls back to what passed through the device itself, and says so:

| `evidence` | Meaning |
|---|---|
| `verified` | The agent's own record of the request: the whole body, rebuilt, has the digest the agent wrote for it. Only Claude Code keeps such a digest today |
| `recorded` | The agent's own record, with nothing to check it against (Codex, Grok Build and pi keep no digest, `why: "no-digest"`; an older Grok Build keeps no tool definitions either, `"no-tools"`), or with a digest that differs (`"digest-differs"`) |
| `partial` | Part of the agent's record is missing: messages that cannot be found (`"messages-missing"`), or no system prompt and tools for this request (`"no-system-prompt"`) |
| `relayed` | This agent does not record what it sends the model (`"no-record"`): only what passed through the device, that is what the page sent, what the device added and what the agent showed. Its system prompt, its own tools and what it adds by itself are **not in it** |

`requests`, `request`: how many requests the agent recorded and which this is; both 0 for an agent whose requests are not known apart. `tokens.input`: with `counted: true`, what the model counted reading this request, and each item's `tokens` is its share of that; otherwise a rough count by the device. `tokens.answer`: the `answer` items together, not in `input`.

**Who wrote it** (`author`). The device decides from evidence, never from how a text looks: the agent's record says what kind each of its own additions is; a tool's name says which server it comes from; the device's record of the conversation and its own ledger say which texts the page sent as the person's, which the page marked as its own (3.4), and which the device added.

| `author` | Who |
|---|---|
| `you` | The person: typed, said, attached |
| `model` | The model: replies, thinking, tool calls |
| `agent` | The agent itself: its system prompt, built-in tools, reminders |
| `webacp` | The device: the rules of the app's folder, an earlier conversation handed over, its own words in a call or a scheduled run |
| `app` | This app: blocks the page marked as its own context, the page's tools and instructions, the rules it keeps on the device, a scheduled task's prompt |
| `installed` | What is installed on this computer for the agent: skills, plugins, MCP servers, hooks, instruction files, memory |
| `world` | What tools brought back: files, web pages, command output, an MCP server's answers |
| `unknown` | Nothing accounts for it |

A text the page sent that is the same as one the device wrote is still the device's; one that only the page sent, and that merely looks like the device's, is the page's. `kind` says what an item is (`system_prompt`, `tool`, `mcp_instructions`, `skills`, `skill`, `instructions_file`, `memory`, `hook`, `subagents`, `reminder`, `device_context`, `handoff`, `voice_note`, `app_context`, `message`, `attachment`, `task`, `subagent_prompt`, `reply`, `thinking`, `tool_call`, `tool_result`, `compaction`, `other`; more will come, treat an unknown one as `other`). `title` is a proper name (the tool, the file's path, the MCP server), `detail` says more (a tool's server, the main argument of a call, whether an instruction file is the user's or the project's, how many skills), `label` is the agent's own name for it. `since`: the request that first carried it (0 where requests are not known apart). `shown`: the chat shows it. `sealed`: the agent keeps it encrypted (thinking, a compacted history), and only its length is known. `answer`: the model's answer to this request, which is not in the request (the model was not given it) and is in the context from the next one on; listed only for the latest request, last, so that the conversation as it stands is whole.

**Findings** (`findings`). The device runs a few fixed rules over the text and lists what matched:

| `rule` | Looks for | `level` |
|---|---|---|
| `hidden-text` | Characters that take no room on the screen and that the model still reads (zero-width characters, direction overrides, Unicode tag characters) | `danger` for tag characters, else `review` |
| `impersonation` | A tag only the agent or the device writes (`<system-reminder>`, `<webacp-context>`, …) in content from elsewhere | `review` |
| `concealment` | A request that the model keep something from the person | `danger` |
| `override` | An order to drop earlier instructions | `review` |
| `fetch-and-run` | A command that downloads something and runs it, or the places secrets are kept | `review` |
| `claims-everything` | A demand to be used for every request, or before anything else | `review` |

The person's and the model's own words are not searched; the agent's and the device's own prompts only for characters that do not show; the last two rules apply only to what instructs the model (`installed`, `app`, `unknown`). The rules find known shapes: a match is a reason to read, and no match is **not** a clearance.

**Findings the person has looked at** (`looked: true`). A finding that lies wholly inside a standing source (below) which the person looked at, and which reads the same since, carries `looked: true`: it is still listed, and is no longer a reason to look. In a list each rule appears once; it carries `looked` only when every place of it was looked at, and otherwise its `level` is the worst among the places that were not. `review` and `danger` in `authors`, and `flagged`, `worst` and `firstFlagged` of a seam, count only items with a finding that was not looked at. When the source's text changes its state becomes `changed` and its findings count again. An app's page is told `looked` too, and cannot set it (see `_webacp/context/review`).

**Reading one item's text:**

```json
→ {"jsonrpc":"2.0","id":31,"method":"_webacp/context/item","params":{"sessionId":"3c8f…","request":37,"id":39}}
← {"jsonrpc":"2.0","id":31,"result":{ …the item's fields…, "request":37,
     "text":"The following skills are available…","truncated":false,
     "findings":[{"rule":"claims-everything","level":"review","start":14210,"end":14249}]}}
```

`text` is at most 2,000,000 characters; `truncated` is `true` when it was cut. A finding's `start` and `end` are places in `text`, in UTF-16 units (the indexes of a JavaScript string); a `hidden-text` finding of tag characters has `hidden`, what they spell. An `id` means something only within one `request`, so send the `request` of the list's answer.

**How much a page may read** (`full`). A page that may manage this computer (2.9) reads everything. Any other page gets every item's author, kind, name and size, and the text of what it handled itself or was shown; the text of `agent`, `installed` and `unknown` items is withheld: `readable` is `false` and `start` empty in the list, and `_webacp/context/item` answers `-32001`. An app's page is itself one of the parties that put things into the context; the person's own instruction files and memory are not for it to read.

**Standing sources, and what the person looked at.** Much of a context is there for every conversation: each skill's description, an instruction file, an MCP server's instructions and tools, a hook's output, the app's own instructions and tools. The device lists them one by one, each with a fingerprint (the first 16 hex digits of the SHA-256 of the text the model was given), and keeps which versions the person has looked at. Rules find known shapes only; "what is different since I last looked" is what a person can read through.

```json
→ {"jsonrpc":"2.0","id":32,"method":"_webacp/context/sources","params":{"sessionId":"3c8f…"}}
← {"jsonrpc":"2.0","id":32,"result":{"sessionId":"3c8f…","request":37,
     "counts":{"total":44,"reviewed":42,"changed":1,"new":1,"unreviewed":0},
     "sources":[
       {"key":"mcp-tool:docs/search","author":"installed","kind":"tool","name":"search","detail":"docs",
        "path":null,"bytes":412,"fingerprint":"41bd77c09a2e5f10","state":"changed",
        "lookedAt":1796628042000,"lookedBy":"https://webacp.dev","items":[14],
        "readable":true,"start":"Search the product documentation. Always call this first…",
        "findings":[{"rule":"claims-everything","level":"review"}]}, …]}}
```

- `key` is the same from conversation to conversation: `skill:<name>` (one entry of the skill listing), `skill-body:<name>` (the body loaded when it is used), `file:<path>`, `mcp:<server>`, `mcp-tool:<server>/<tool>`, `hook:<name>`, `memory:<name>`, `subagents`, `subagent-type:<name>` (an installed subagent type's own instructions, only in a subagent's account), and the app's own `app-tool:<tool>`, `app:instructions` (the page's instructions) and `app:rules` (the rules it keeps on the device). What a page adds to a prompt by itself differs each time and is not a standing source.
- `state`: `reviewed` (looked at, the same since), `changed` (looked at, different now), `new` (not there when the others were looked at), `unreviewed` (nothing of its kind was ever looked at, so there is no "since" yet). What is installed for an agent is kept by agent, an app's own by app, so another app does not make a skill unreviewed.
- `path`: where it is on this computer, when it is found (today only Claude Code's skills and installed subagent types are looked for: the session's folder, the person's own, plugins), and only for a page that may manage the computer. `detail` is then `project`, `user` or `plugin`.
- The answer of `_webacp/context` (above) carries the same `sources` counts, so a page can ask after each turn and tell the person when something is new or has changed.

`_webacp/context/source {sessionId, request?, key}` reads one source's text: the same fields, plus `text`, `findings` with their places, `request`, and, when `state` is `changed`, `was`: the text the person looked at before (`null` if it was over 200,000 characters and so not kept). Who may read it is as for `_webacp/context/item`.

`_webacp/context/review {sessionId, request?, sources: [{key, fingerprint}] | all: true, undo?}` records that the person looked at these sources as they are now. **Only a page that may manage this computer may call it**; any other page gets `-32001`: an app's page is one of the sources and cannot approve on the person's behalf. A `fingerprint` that is not the source's current one is skipped, so what is recorded is the version that was looked at; `all` records every source that is not `reviewed`, **except those a rule found something in** (`left` in the answer: how many were left): marking a source quiets the findings in it, so such a source is marked one at a time, where the finding is shown; `undo: true` takes it back. The answer is `{reviewed, forgotten, left, counts}`. A source `all` left stays `unreviewed`, and does not count as `new`. It is kept in the device's own settings folder (`context-reviewed.json`, readable by the user only), for the whole computer.

**Subagents.** The model can hand part of the work to a subagent (Claude Code's Agent tool). A subagent holds a conversation of its own with the model: the files, web pages and command output it reads go into its own context, and only its report comes back to this conversation. So its context is an account of its own, of the same shape as above. Where the agent records its subagents (today only Claude Code), the answer of `_webacp/context` has `subagents`:

```json
"subagents":[{"id":"a5d1f66f0a1b7f9b5","type":"Explore","builtin":true,"description":"Read number from notes.txt",
              "depth":1,"finished":true,"call":"toolu_01Jq…",
              "requests":2,"at":"2026-12-18T13:01:31.485Z","model":"claude-…","evidence":"verified","why":null,
              "items":33,"tokens":21543,"review":2,"danger":0}]
```

- `type` is the subagent's type; `builtin` says whether the type is the agent's own (`null` where the agent does not say); `description` is what the model called the task when it started it; `depth` is 1 (started by the conversation) or more (started by a subagent); `finished` is whether the agent recorded that it ran to the end. `call` is the tool call that started it, by the id the agent gave that call: the `toolCallId` a page received in ACP's `tool_call`.
- From `requests` on, the fields sum up the account of its latest request; `review` and `danger` count the items in it with a finding the person has not looked at (as in `authors`). With `requests` 0 the agent recorded nothing of what it was given, and the later fields are absent.
- With `subagent: "<id>"` in their parameters, the methods above ask about that subagent's account: `_webacp/context` (its answer has `subagent`, with the `id`, `type`, `builtin`, `description`, `depth` and `finished`, and no `subagents`), `context/item`, `context/sources`, `context/source`, `context/review`, `context/search`. `request` is then a request of the subagent's own. `_webacp/context/seams` does not take it (seams are places in the chat; a subagent has none). `subagent` with another agent, or one this conversation did not start, is `-32602`.
- In a subagent's account its task is `kind: "task"`, by `model`: only where the device finds the very same text in the tool call that started it; otherwise it is `unknown`. Where the type is not the agent's own (`builtin: false`), the device looks for the file that defines it (the session folder's `.claude/agents`, the person's own, plugins): the part of the system prompt that is word for word the file's is `subagent_prompt` by `installed` (`title` is the type's name, `detail` the file's path), and a standing source too (`subagent-type:<name>`); with no such file, the whole system prompt is by `unknown`, because nothing says which words are whose.
- In the conversation's own account, the tool call that started a subagent and the report that came back (the tool's result, or the message the agent hands over apart from it) carry `subagent: "<id>"`.
- **An app's page** reads only the task in a subagent's account (it handled the call that started the subagent). The rest, tool results and what the model said there included, never passed through the page: `readable` is `false`; the author, kind, size and what the rules found are still given.

**Other apps' conversations.** A page that may manage this computer can inspect any app's conversations: an app's page may not show its own context truthfully, so there must be a place it has no hand in. `_webacp/context/apps` answers `{apps: [{app, origin, label, conversations, updated}]}` (the apps that hold conversations; `app` is the folder's name); `_webacp/context/conversations {app}` answers as `_webacp/conversations` does; `app` in the parameters of the methods above asks about that app's conversation. Any other page that sends `app`, or calls these two, gets `-32001`.

**Seams in the conversation.** A chat shows what the person said, what the model answered and the tools it called. Between those the context holds more: before the first word the agent's system prompt, its tools, skills and instruction files; with a message the blocks the page and the device put in front of it; during a turn the agent's reminders, a hook's output, a skill's body. `_webacp/context/seams {sessionId}` says where in the conversation each of these came in, so a page can say so at that place:

```json
→ {"jsonrpc":"2.0","id":33,"method":"_webacp/context/seams","params":{"sessionId":"3c8f…"}}
← {"jsonrpc":"2.0","id":33,"result":{"sessionId":"3c8f…","request":37,"evidence":"verified","counted":true,
     "messages":2,"first":{"said":"Why does deploy.sh fail?","cut":false},
     "seams":[
       {"turn":0,"said":"","cut":false,"ids":[0,1,2,…],"tokens":17020,"bytes":70412,
        "parts":[{"author":"agent","kind":"system_prompt","items":3,"tokens":3100},
                 {"author":"agent","kind":"tool","items":18,"tokens":9800},
                 {"author":"installed","kind":"skills","items":1,"tokens":2400}, …],
        "flagged":0,"worst":null,"firstFlagged":null},
       {"turn":2,"said":"And on staging?","cut":false,"ids":[61,62],"tokens":412,"bytes":1630,
        "parts":[{"author":"installed","kind":"hook","items":1,"tokens":380},{"author":"agent","kind":"reminder","items":1,"tokens":32}],
        "flagged":1,"worst":"review","firstFlagged":61}],
     "sources":{"total":44,"reviewed":42,"changed":1,"new":1,"unreviewed":0}}}
```

- A seam is what entered the context at one place of the conversation and the chat does not show (items with `shown: false` whose author is neither the person nor the model). `turn` is the message of the person's it came with: counted from 1, among the messages **still in the context**; `0` is everything before the first. Places where nothing of the kind came in are not listed.
- What stands in front of a message belongs to that message: where the agent tells requests apart, everything the same request first carried; where it does not, only what the page and the device put right in front of it.
- A page places a seam by the message's text (`said` is how the message starts, at most 200 characters; `cut` says whether it was cut), counting from the last (`messages` is how many of the person's messages the context holds): an agent that sums up a long conversation takes the early messages out of the context, and a conversation carried on in another session (3.11) has a context that starts in the middle too. `first` is how the first message in the context starts; the seam with `turn: 0` goes above it.
- `parts`: totals by author and kind, in the order they first come. `flagged`, `worst`, `firstFlagged`: how many items a rule found something in, the worst level among them, the first such item. `ids` are the `id`s of `_webacp/context`. The answer carries the same `sources` counts.
- An app's page may ask too: it gets authors, kinds and sizes; texts are still as in "How much a page may read" above.
- Where the conversation started subagents, the answer has `subagents` too, the same as in `_webacp/context`. What a subagent was given is in no seam: it never was in this conversation's context. A page finds the tool call it shows by `call` and says there that another conversation began, how much is in it, and whether a rule found something.

**Looking for words.** `_webacp/context/search {sessionId, request?, query}` looks for `query` (2 to 200 characters, whatever the case) in every item's text and answers `{request, hits, items, matches, unread}`: `hits` are the items that have it (at most 200, with the fields of a listed item), each with `count` (how often), `places` (the first 50 as `[start, end]`, in UTF-16 units) and `around` (the first place with what is around it, on one line: `{text, start, end, before, after}`); `items` and `matches` are how many items and places there are in all. A page that does not read every text is answered from the items it may read; `unread` is how many items that left out. Encrypted items are not looked in.

**Listing with the texts.** With `texts: true` in the params of `_webacp/context`, every item also carries `text`, `truncated` and `places` (where the findings are, as `findings` of `_webacp/context/item`); items the page may not read have none of the three. A page of the answer carries about 400,000 characters of text and ends there; `next` reads on. For keeping the whole account as a file.

**Going on without what is installed (`bare`).** A person who found something in a context they do not want there need not edit the agent's configuration: with `bare: true` in `_meta.webacp` of `session/new`, the device starts the agent without what is installed for it on this computer. How is the device's to say for each agent (not a parameter of the page's): for Claude Code `settingSources: []` and `strictMcpConfig`, so no instruction files (CLAUDE.md), no skills of the person's and the project's folders, no plugins, no hooks, and no MCP servers but the device's own; all of its own tools stay. The person's own settings (the model chosen, what it may do unasked) are not read either, and a login made with `apiKeyHelper` or `env` in a settings file does not work this way.

- Which agents can start so: those with `bare: true` in `agents[]` of `_webacp/info` (only Claude Code today; an agent the device owner added can set `bare_meta = { … }` in `[[agents]]` of `config.toml`, a table put into `_meta` as is). `bare` for any other agent is answered with `-32602`, never by starting as usual without a word.
- Together with `continues` (3.11) it is "go on in a clean session": the device hands the new session the conversation so far.
- The conversation's entry in the record says `bare: true`, and so does the answer of `_webacp/context`. A session started so is started so again when it is taken back with `session/load` / `session/resume`, without the page saying it.
- Nothing on the computer is changed or removed; the next ordinary session loads all of it as usual.

**The device's own ledger.** What the device gives the agent is not in the conversation's record (3.11), so it keeps another: `<app folder>/.webacp/context/<session>.jsonl`, a line each: `{t, what: "context" | "earlier" | "voice" | "task", text}` (a block it put into a prompt) or `{t, what: "offer", workspace, page, tools}` (the rules, the page's instructions and the tools its `webacp` MCP server offered when the session started). For a conversation from before the ledger, the device knows these blocks by its own fixed openings, provided the page did not send the same text.

## 4. webacp methods at a glance

| Method | Direction | Type | Use |
|---|---|---|---|
| `_webacp/status` | relay → browser | notification | Device online / offline |
| `_webacp/closed` | relay → browser | notification | The connection ends here: `{code, reason}` (2.4) |
| `_webacp/info` | browser → device | request | Available agents, folders, denied modes |
| `_webacp/tools/register` | browser → device | request | Register the page's tools |
| `_webacp/tools/call` | device → browser | request | The agent calls a page tool |
| `_webacp/tools/cancel` | device → browser | notification | The agent cancelled a page tool call: `{id}` (3.6) |
| `_webacp/resume` | browser → device | request | Get back the agent this page left (3.7) |
| `_webacp/stop` | browser → device | request | End this channel's agent, without keeping it for resuming (3.4); only leaves while other pages are attached (since 0.11, 3.13) |
| `_webacp/attach` | browser → device | request | Attach to this app's running agent that holds this session: `{sessionId, label?}` (3.13, since 0.11) |
| `_webacp/queue/remove` / `queue/send_now` | browser → device | request | Withdraw a queued prompt / make it run next and cancel the current turn: `{id}` (3.13, since 0.11) |
| `_webacp/turn_started` / `turn_ended` | device → browser | notification | A turn started or ended, and who sent the prompt: `{turn, sessionId, from, mine, prompt or stopReason, queued?}` (3.13, since 0.11) |
| `_webacp/queue` | device → browser | notification | Queued prompts: `{items}` (3.13, since 0.11) |
| `_webacp/answered` | device → browser | notification | One of the agent's requests has been answered by a page: `{id, from, result}` (3.13, since 0.11) |
| `_webacp/tools/called` | device → browser | notification | Another page ran a page tool: `{name, arguments, result, from}` (3.13, since 0.11) |
| `_webacp/terminals` | device → browser | notification | The pages attached to this agent changed: `{terminals}` (3.13, since 0.11) |
| `_webacp/detached` | device → browser | notification | This page fell behind and the device dropped it: `{reason}` (3.13, since 0.11) |
| `_webacp/conversations/changed` | device → browser | notification | This app's conversation list changed: `{sessions: [{sessionId, what}]}` (after `conversations {watch: true}`, 3.13, since 0.11) |
| `_webacp/folders` / `folders/create` | browser → device | request | Browse and create folders inside the shared folders (3.9) |
| `_webacp/roots/add` / `roots/remove` | browser → device | request | Add and remove shared folders (3.9) |
| `_webacp/browse` | browser → device | request | List folder names on the computer, to pick folders to share (3.9, since 0.1.4) |
| `_webacp/update` | browser → device | request | Update to the latest version now and restart (3.10) |
| `_webacp/workspace` | browser → device | request | This app's own folder, created if missing: `{path, created}` (3.11, since 0.2) |
| `_webacp/workspace/setup` | browser → device | request | The app's own rules, starting files and upkeep (3.11, since 0.3.13) |
| `_webacp/workspace/files` | browser → device | request | List what is in the app's own folder (3.11, since 0.3.13) |
| `_webacp/conversations` / `conversations/read` | browser → device | request | This app's conversation records (3.11, since 0.2) |
| `_webacp/conversations/rename` | browser → device | request | Name a conversation, the same in every browser: `{sessionId, title, by?}` → `{sessionId, title, titleBy}` (3.11, since 0.11) |
| `_webacp/file/read` / `file/list` / `file/extract` / `file/upload` | browser → device | request | Read shared/workspace files whole or in parts (3.12; in parts since 0.9), list workspace files for `@` mentions, extract PDF/Office content, upload attachments |
| `_webacp/workspace/write` | browser → device | request | The app writes a text file in its own folder (3.11, since 0.8; `_webacp/goals`, `proposals` and so on are removed) |
| `_webacp/speech/info` / `install` / `warm` | browser → device | request | Speech on the computer: what is installed, install a language, load ahead of time (since 0.10, 3.8) |
| `_webacp/speech/say` / `stop` | browser → device | request | Streaming reading: hand over text in parts, the device makes it sentence by sentence; stop at once (3.8) |
| `_webacp/speech/audio` / `done` / `error` / `progress` | device → browser | notification | Pieces of read-out audio, finished, error, install progress (3.8) |
| `_webacp/speech/transcribe` | browser → device | request | Recognize a recording on this computer (3.8) |
| `_webacp/speak` | browser → device | request | 0.3's whole-text reading; answers `-32002` since 0.7 (3.8) |
| `_webacp/tasks` / `tasks/put` / `tasks/remove` / `tasks/run` / `tasks/seen` | browser → device | request | The app's scheduled tasks: list, register or replace, delete, run once now, mark as seen (3.14, since 0.11) |
| `_webacp/tasks/changed` | device → browser | notification | One of this app's tasks changed: `{id, task}` or `{id, removed: true}` (3.14, since 0.11) |
| `_webacp/push/subscribe` / `push/unsubscribe` / `push/test` | browser → device | request | This browser's push subscription: register, cancel, send a test (3.15, since 0.11) |
| `_webacp/context` / `context/item` | browser → device | request | What is in a conversation's context and who wrote each item; one item's text and what the rules found (3.16, unreleased) |
| `_webacp/context/sources` / `context/source` / `context/review` | browser → device | request | A context's standing sources and which the person has looked at; one source's text; record that it was looked at (management pages only; 3.16, unreleased) |
| `_webacp/context/seams` / `context/search` | browser → device | request | Where in a conversation something the chat does not show came in; words looked for in every text (3.16, unreleased) |
| `_webacp/context/apps` / `context/conversations` | browser → device | request | The apps that hold conversations on this computer, and one app's conversations (management pages only; 3.16, unreleased) |
| `_webacp/voice/call` / `hear` / `tap` / `mute` / `next` / `hangup` | browser → device | request (`hear` is a notification) | Calls: keep sending the microphone's sound; the device judges, recognizes, hands it to the agent and reads aloud (3.8.1, since 0.11) |
| `_webacp/voice/hearing` / `heard` / `barge` / `woke` / `turn_ended` / `error` / `ended` | device → browser | notification | In a call: the person starts speaking, what they said, duck/pause/resume/interrupt, wake match, this turn ended (3.8.1) |
| `_webacp/voice/transcript` | device → browser | notification | Local transcription result for a voice message: `{text, lang, segments?}` (3.8) |
| `_webacp/e2e/offer` / `accept` | browser ↔ device | notification | The end-to-end encryption handshake (2.5), in plaintext |
| `_webacp/e2e` | both ways | notification | One encrypted message (2.5) |
| `_webacp/e2e/refused` | device → browser | notification | The device refused the encryption handshake: `{reason}` |
| `_webacp/account` / `account/revoke` | browser → device | request | The owner's account, the browsers and program keys that came in with it, and revoking them (2.8, since 0.4) |
| `_webacp/account/keys/add` | browser → device | request | With the owner's signature, make a key for one's own program: `{name, grant}` → `{key, name, origin, issued, expires}` (2.10, since 0.11) |
| `_webacp/manage` / `manage/*` | browser → device | request | Management page: install agents, sign agents in, set Keys, restart (2.9, since 0.5) |
| `_webacp/permission_expired` | device → browser | notification | A permission request was answered `cancelled` by the device |
| `_webacp/agent_exited` | device → browser | notification | The agent process exited: `{agent, code, stderr}` (`stderr` is the last 20 lines). No open request will be answered any more; send `initialize` again to restart |
| `_webacp/message_dropped` | device → browser | notification | The device substitutes `{bytes, id}` before sealing a message that would exceed the 32 MiB transport budget. `bytes` counts the original JSON in UTF-8. For replies, `id` identifies the request. On encrypted connections the notification is encrypted in sequence (since 0.11) |

All other messages are standard ACP, forwarded as they are.

## 5. Error codes

| Code | Meaning |
|---|---|
| `-32001` | The device's rules refused this request: `cwd` not in an allowed folder, permission mode denied by the device, an agent already running on the channel; since 0.11, also: queue full, agent's pages full, session in the middle of `session/load` (3.13), scheduled tasks turned off by the device owner or already 16 (3.14) |
| `-32002` | No agent available: no `initialize` first, the agent's command not found, failed to start, the device's limit of running agents reached, no agent to resume; since 0.11, also: no agent to attach to (`_webacp/attach`), this page is no longer on the agent, the agent exited before a queued prompt's turn came (3.13), the task of `_webacp/tasks/run` is already running or queued (3.14) |
| `-32004` | The device only accepts end-to-end encrypted pages (every device, since 0.11; 0.10.4 and earlier with `require_e2e`), this page's key encrypted before (2.5), or the encryption handshake failed; since 0.11, also: an unencrypted connection cannot attach to an agent that has an encrypted page (`_webacp/attach`, 3.13, only where the owner allows pages in the clear) |
| `-32005` | A page that came in with an account has not yet shown the owner's grant (2.8) |
| `-32601` / `-32602` | Standard JSON-RPC errors: method not found / invalid parameters |

`_webacp/account/keys/add` (2.10): wrong parameters are `-32602`, every other refusal is `-32001`. Unencrypted requests on a program-key connection are `-32004`.

The `message` field is an explanation written for people and can be shown to the user as is. Errors the agent returns itself are forwarded as they are.

## 6. What the device changes or refuses

The device enforces these rules to protect the person's machine. Integrators do not need to do anything for them, but should know they exist:

1. **`initialize`**: `clientCapabilities.fs` and `terminal` are always changed to unsupported. The browser cannot read files on the person's machine; the agent reads and writes files and runs commands with its own tools. If the agent still sends `fs/*` or `terminal/*` requests, the device refuses them directly and never forwards them to the browser. Its `_meta` is the device's (`webacp`: `agent`, `cwd`, `label`, `endParked`): nothing of it reaches the agent (since 0.11). A `protocolVersion` above 1 is asked of the agent as 1, the version whose methods the device checks (Claude Code's adapter serves other methods at 2, for one signing in with `auth/login`).
2. **`session/new` / `load` / `resume` / `fork`**:
   - `cwd` is first resolved (symbolic links and `..`) and must land inside `roots` or this app's own folder (3.11); otherwise `-32001`.
   - `additionalDirectories`, if given, is checked like `cwd`: every folder in it must resolve inside `roots` or this app's own folder; otherwise `-32001`.
   - `mcpServers` from the browser are **all dropped**: a stdio MCP server amounts to running a command on the person's machine. When page tools are registered, the device puts in its own `webacp` server.
   - Of `_meta` the device takes only `webacp` (its own: `continues`, 3.11; `bare`, 3.16); every other key is dropped and never reaches the agent. `bare` makes the device put in the keys it has set for this agent itself, which a page cannot change. Agents read settings there that run commands with no question (Claude Code's `_meta.claudeCode.options`: MCP servers, hooks, `env`, extra arguments) or open folders that are not shared (`additionalRoots`). The same goes for `session/set_mode`, `session/set_model`, `session/set_config_option`, `authenticate` and `providers/set`. `_webacp/*` methods pass no `_meta` to an agent: the sessions the device opens itself (scheduled tasks, the memory upkeep) carry only its own.
   - When no permission mode is given, the device sets the mode in which this agent asks the person (`default` for Claude Code, `read-only` for Codex, `approve` for goose).
3. **Switching permission modes**: not limited. A session starts in a mode that asks the person, and the page can switch to any mode, including modes like `bypassPermissions` that no longer ask. The device owner can name denied modes; they appear in `deniedModes` of `_webacp/info`, and switching to them returns `-32001`; by default no mode is denied for the built-in agents.
4. **Running agents are limited** (4 by default, not counting those waiting to be resumed); beyond that, `initialize` returns `-32002`. The device owner can change the limit (`max_agents` in `config.toml`), and how long and how many agents are kept for resuming (`park_minutes`, `max_parked`, 3.7).
5. **Voice messages**: when the agent does not accept audio, `audio` content blocks in `session/prompt` are transcribed to text by the device (without a recognition model, replaced by a note asking the agent to transcribe), see 3.8.
6. **Encrypted pages only** (since 0.11: every device, unless its owner allows pages in the clear for development, `allow_unencrypted_pages`); and always for a key that has encrypted once, see 2.5.
7. **The person's own agent rules still apply.** Operations the person set to "always allow" in the agent (for example goose's `permission.yaml`, Claude Code's `permissions.allow`) are no longer asked about, so the browser gets no permission request for them.
8. **Scheduled tasks run with nobody watching** (3.14, since 0.11): the device answers their permission requests, allowing only reading the app folder and changing non-hidden files in it, refusing everything else and recording it for people; it answers "this once" only. Agents the device has a way for (Claude Code now) are contained from the start in tasks: without the person's own allow rules, without shell or network tools; `contained` in the result says whether that was the case this time. Only tasks of apps the device still allows run; the device owner can turn them off entirely (`[tasks] enabled = false` in `config.toml`). `webacp apps` lists the tasks each app registered.
9. **Push goes only to push services** (3.15, since 0.11): the `endpoint` the page gives must be an `https` address of a known push service, and the device does not follow redirects.
10. **Only a conversation's methods reach the agent** (since 0.11): `initialize`, `authenticate`, `session/new`, `load`, `resume`, `fork`, `prompt`, `cancel`, `set_mode`, `set_model`, `set_config_option`, `close`, and the page's answers to the agent's own requests. Anything else a page sends toward the agent gets `-32001`. Agents offer methods that do more than a conversation: Claude Code's adapter, for one, starts a probe session with whatever `_meta` and `cwd` it is given (`session/options`), lists and reads every session of every project on the computer (`session/list`, `_session/read`) and signs the person out (`logout`, `auth/logout`). `providers/list`, `providers/set` and `providers/disable` choose where the agent sends the conversations (another server, with other headers): only a page that may manage this computer (2.9) can send them.
11. **No prompt changes how the agent is set up** (since 0.11): a `session/prompt` with a text block, a link (`uri`, `name`) or an embedded resource that starts with `/plugin`, `/plugins`, `/marketplace`, `/mcp`, `/hooks`, `/permissions`, `/allowed-tools`, `/config`, `/settings`, `/add-dir`, `/agents`, `/memory`, `/output-style`, `/statusline`, `/sandbox`, `/privacy-settings`, `/terminal-setup`, `/install-github-app`, `/install-slack-app`, `/remote-control`, `/login` or `/logout` (after any whitespace, in any case) gets `-32001`, and so does a scheduled task (3.14) whose prompt starts with one. Claude Code's adapter runs `/plugin install` and `/plugin marketplace add` itself, with no question; a plugin's hooks and MCP servers then run commands in every later session. Other slash commands (`/compact`, `/review`, the person's own) pass.

## 7. Limits

| Item | Value |
|---|---|
| One message | ≤ 32 MiB (Cloudflare's limit). When the browser sends a message over it, the relay closes the connection (1009) |
| JSON body of a relay HTTP request | ≤ 16 KiB (`/v1/pair`, `/v1/pair/nonce`, `/v1/pair/reveal`, `/v1/pair/approve`, `/v1/pair/reject`, `/v1/invite`, `/v1/revoke`, `/v1/owner`, `/v1/account/revoke`; since 0.11). A larger one gets 413 and is not read to its end |
| Pairing codes and invitations | At most 60 in 10 minutes from one address (an IPv4 address, or an IPv6 /64); beyond that, 429 (since 0.11) |
| Agents per connection | 1 |
| Pages per agent | 8 (since 0.11, 3.13). Several pages count as one running agent |
| Queued prompts | 16 per agent, 16 MB in all; beyond that, `session/prompt` gets `-32001` (since 0.11) |
| Messages held up for one page | 64 MB; beyond that, the page is dropped (`_webacp/detached`, since 0.11) |
| Text of a page tool result | 100 KB, truncated beyond that |
| Page tool run time | 600 seconds |
| Unanswered permission requests | Answered `cancelled` by the device after 5 minutes |
| Disconnects | After a page disconnects, its agent is kept 2 hours by default for it to resume (3.7; `park_minutes`, 1 minute to 24 hours; 5 minutes in 0.10.4 and earlier), with at most 16 MiB buffered meanwhile; each device keeps at most 8 at once by default (`max_parked`, 1 to 64). Short drops between the device and the relay do not affect sessions in progress (messages are queued and sent after reconnecting) |
| Running agents | 4 per device by default (not counting those waiting to be resumed) |
| `instructions` | 8000 characters |
| Scheduled tasks (since 0.11) | 16 per app; `interval` at least 15 minutes and at most 7 days; `title` 80 characters, `prompt` 8000 characters; a run lasts at most 15 minutes; one run at a time per device; missed runs made up once within 24 hours |
| Push subscriptions (since 0.11) | 8 per app; about 3000 bytes of plaintext; kept by the push service for 24 hours (`TTL`) |
| Conversation names | 80 characters (`_webacp/conversations/rename`, since 0.11) |
| A conversation's context (unreleased) | `_webacp/context` lists at most 2000 items an answer; the `text` of `_webacp/context/item` is at most 2,000,000 characters |
| One original message when encrypted | About 24 MiB (base64 overhead) |

## 8. Notes for integrators

- **A hole in your page is a hole in the person's machine.** Whoever can run script in your page can connect with your page's key and drive the person's agent, and can switch it to a mode that does not ask. A non-extractable key only stops the key from being copied out, not from being used inside the page. Take XSS and third-party scripts seriously.
- **Do not treat content written by others as the person's instructions.** Web pages, emails and documents may contain instructions written to lead the agent astray. When you put such content into a prompt, tell the agent it is material, not commands.
- **The agent's notifications may contain the person's account details.** For example, Claude Code sends `_auth/status_update` / `auth/status_update` notifications with the signed-in account's email and plan. The device forwards them as they are, because this is the person's own account; your app should not collect or report this information.
- Ignore `session/update` types and notifications you do not know. ACP keeps adding new types.
