# Rivet Console ↔ Core contract (v1.2, agreed with Core)

Author: Rivet console maintainers. Audience: the Rivet Core maintainers, who turn it into the RivetIT, RivetMSP and mobile edition work.
Status: v1.1 incorporates Core's review. Remaining open items are listed in section 7. No client code beyond verification spikes has been written against it.
Change log v1.1 → v1.2: Core's own `MeshCookie` output verified against a real MeshCentral (2.4); `once` claim agreed (Core: redeem-minted cookie only, setting to switch it off); direct mode OFF by default (6.1); chat not in v1 (3); single Mesh server per Core install assumed for 1.0.
Change log v1 → v1.1: Core does not provision Mesh accounts or groups (4.3); cookie lifetime is about 58 minutes, `once` claim recommended (2.4); `expires_in` clarified (2.3); `report.paths` and file paths off by default (2.3, 5); node ids and `mesh.domain` for non-default domains (2.3); `approval_required` response (2.3, 3); background not minted in v1, chat needs sign-off (3); report-token lifetime (5); origin pinned to the approved Mesh host and domain (6); fixed routes and three Core settings (2.3, 4).
Console version: 0.1.0 (Windows first). MeshCentral tested: stock 1.3.1.

## 0. Ground rules

- The console is **optional and off by default**. Nothing here changes behaviour for anyone who has not switched it on. Stock MeshCentral keeps working exactly as it does today; the console speaks MeshCentral's own protocol and needs no Mesh fork or plugin for desktop, terminal, files and chat.
- **Core decides authorization. The console only honours what Core issued.** The console never grants, widens or infers a right.
- **No long-lived secret in the link, ever.** The link carries an opaque, single-use, 60-second code.
- The audit log is always on in every mode. "Background" means no end-user prompt, never no logging.
- This document replaces the earlier credential-free `rivetconsole://connect?kind=&node=` shape that exists on the pushed Core branch `feature/background-mode` (commits 83ca680, 8db5d9e). That Core work predates this lane split. It is work product for Core to review, reuse or discard; the console maintainers will not touch Core code.

## 1. Deep link

```
rivetconsole://connect?v=1&origin=<percent-encoded https origin of the Rivet site>&code=<code>
```

| Param | Required | Rules |
|---|---|---|
| `v` | yes | Exactly `1`. Any other value: the console shows "Update Rivet Console" and does nothing else. |
| `origin` | yes | Percent-encoded origin only: `https://host[:port]`. No userinfo, path, query or fragment. Host is lowercased and punycode-normalised before any comparison or display. |
| `code` | yes | base64url, `[A-Za-z0-9_-]{43,86}` (256-bit minimum, produced by Core). |

There are **no other parameters** in v1. An unknown or duplicated parameter makes the console refuse the link. The device, kind and technician are NOT in the link; they come back from Core on redeem, so a link reveals nothing and cannot be edited to ask for something else.

**Console validation, in order (treat the link as hostile):**
1. Scheme is `rivetconsole`; host is exactly `connect`; no path other than `/` or empty; no userinfo, port, or fragment on the rivetconsole URL itself; total length ≤ 512.
2. `v`, `origin`, `code` present exactly once, each matching the rules above.
3. `origin` parses as https, has no credentials/path/query, and is not a bare private-looking mistake (no `javascript:`/`file:`; IP-literal origins only if the user has explicitly approved that exact origin).
4. **Trusted-origin check.** The console redeems only against an origin the user has approved. First launch from a new origin shows a native dialog: *"Allow Rivet at <origin> to open remote sessions?"* showing the punycode and Unicode forms. Approval is stored locally (not secret). Unapproved: nothing is sent anywhere.
5. Redeem over HTTPS with the system trust store (no pinning of Rivet's own cert), no redirects followed, 10 s timeout, response size cap 64 KB.
6. The link and the code are never written to logs, window titles or error text. Only the origin host and a step name are logged.

## 2. Token model

### 2.1 Decision: opaque one-time code redeemed by a call back to Core

Rejected alternative: a signed self-contained token (JWT/Ed25519). Single use needs server state anyway, the client would need a key or trust anchor distributed to every technician PC, and a signed token cannot be re-checked against a revocation at the moment of use. Opaque code + redeem keeps every decision in Core, at the moment of use.

### 2.2 What Core stores per code (the console never sees this)

`sha256(code)` only (never the code), technician user id, target node id (`node//…`), kind, mode, created, **expires = created + 60 s**, `used_at`, session id, hashed client IP. Bound to technician + device + kind + mode.

### 2.3 Mint and redeem

**Mint**: in the existing launch path, after every existing check (session, ability, switches, policy). A denied launch mints nothing and writes the audited Denied row. Core returns `console.url` (the link above, with `origin` taken from Core's configured public base URL, **never from the request Host header**) and `console.fallback_url` (stock Mesh URL).

**Redeem**: `POST {origin}/api/v1/endpoint_console/redeem` (must be reachable from technician PCs over HTTPS). Events: `POST {origin}/api/v1/endpoint_console/events`. Core settings (all off/unset by default): `console_public_url` (https, no path; unset makes launch refuse with `not_configured` at mint), `min_console_version` (empty = not enforced), `console_log_file_paths` (off). Rate limits on redeem: 20 per minute per IP and 10 per minute per technician. No CORS headers (the console is not a browser).

Request (JSON, `Content-Type: application/json`, no other auth: the code is the credential):
```json
{ "code": "<code>", "client": { "app": "rivet-console", "version": "0.1.0", "platform": "win32" } }
```
Success `200`, header `Cache-Control: no-store`:
```json
{
  "ok": true,
  "session_id": "<opaque>",
  "node": "node//<mesh node id>",
  "kind": "desktop|terminal|terminal-ps|files",   // chat only after sign-off (3); background is never returned in v1
  "technician": { "username": "<as in Mesh account template>", "display": "<name>" },
  "mesh": { "server": "https://<mesh host>", "domain": "", "cookie": "<MeshCentral auth cookie>", "userid": "user/<domain>/<name>" },
  "notice": null,
  "expires_in": 180,
  "report": { "url": "<absolute https url>", "token": "<per-session secret>", "paths": false }
}
```
Failure: HTTP `400` with the **same body and status for every cause** (unknown, expired, already used, technician revoked since mint, policy denied at redeem time): `{"ok":false,"error":"invalid_or_expired"}`. Other responses: `403 {"ok":false,"error":"approval_required","message":"…"}` (MSP `approve` policy; only returned for a valid code, so it is no oracle for outsiders; the console shows `message` as untrusted plain text: control characters stripped, capped at 200 characters, never as markup); `429 {"ok":false,"error":"rate_limited"}`; `426 {"ok":false,"error":"client_too_old","min_version":"x.y.z"}` (reveals nothing about the code); `5xx` generic.

**Replay rules (Core):** consume with one atomic conditional update (`used_at IS NULL AND expires_at > now`); a second redeem, even within the TTL, fails identically. Core re-runs ability, switches and policy **at redeem time**, not only at mint, and writes the audit row (Redeemed/Denied).

**Console rules:** validate every field of the response strictly: node id `^node/([A-Za-z0-9_-]{0,32})/[A-Za-z0-9@$_-]{20,100}$` (empty domain is the default, `node//…`), kind from the allow-list, `mesh.server` is `https://` and a bare origin, `expires_in` is the number of seconds the console has to USE this response (Core returns 180, decided 2026-11-12: it covers the first-use Mesh-trust and certificate-fingerprint dialogs; the console caps it at 300; the redeem CODE itself stays valid for 60 s, and the cookie for about 58 minutes with `once`); it is **not** the cookie's lifetime (see 2.4); the console must finish signing in to Mesh within it, otherwise it discards the response; `mesh.domain` matches `^[A-Za-z0-9_-]{0,32}$` and must agree with the domain inside the node id and the user id; `mesh.userid` is validated only as `user/<mesh.domain>/<name>` with `<name>` 1 to 128 characters, no control characters, no leading/trailing whitespace, no `/` (the account-name shape may include a numeric user id; the console never derives or assumes the Mesh account name, never equates `technician.username` or `technician.display` with an identity); after sign-in the server's own `userinfo._id` must equal `mesh.userid`, otherwise the console closes the session and logs a mismatch; `report.url` must have exactly the same origin as the approved origin (never another host); unknown extra fields ignored, wrong types = refuse. The code and cookie live only in memory, are never persisted, and are dropped after use.

### 2.4 The MeshCentral cookie (what Core must mint)

The console signs in to MeshCentral with a MeshCentral auth cookie delivered in the **first WebSocket frame**: connect `wss://<mesh>/control.ashx?moreargs=1`, send `{"action":"urlargs","args":{"auth":"<cookie>"}}` (never in the URL or a header; reverse proxies strip custom headers; verified on this project's proxy).

Cookie requirements for Core's minting (Core already has `MeshCookie`; please confirm):
- Encrypted with the Mesh server's login cookie key; accepted forms are `{userid, domainid}` or `{u:'user//name', a:3}` (webserver.js:~9462-9477).
- **No `ip` claim.** MeshCentral binds a cookie to a client IP only if the cookie carries `ip` (webserver.js:11247). The technician's PC is not the Rivet server, so an `ip` claim would break the flow.
- **No `x` (web-session) claim** (webserver.js:11248 ties it to a logout list).
- Lifetime: Mesh rejects cookies older than 60 minutes (`decodeCookie(…,60)`). Core back-dates the issue time by 120 seconds for clock skew, so a cookie is valid for about **58 minutes** after minting. The console's reconnect rule below depends on this, so Core must NOT shorten it. It is a bearer credential for the technician's Mesh account for that period; it travels over TLS to the code holder once, and Core never stores or logs it.
- **Recommended: include a `once` claim** (a random string). MeshCentral then refuses to accept the same cookie a second time, which cuts the useful life of a leaked cookie to "unused" instead of 58 minutes. The console uses the cookie exactly once, to sign in; every later tunnel uses credentials issued over the open connection (`authcookie`). Cost: a failed first sign-in attempt burns the cookie and the technician launches again.
- For the right person: Core derives the account name from `mesh_account_template` and mints a cookie for an account that **must already exist**. Only the immutable `{user_id}` placeholder is substituted (e.g. account `rivet-12`); a display name is user-editable and must never select a Mesh account, so a template containing `{username}` refuses the launch with `not_configured` until an admin changes it and creates matching Mesh accounts. `technician.username` in the redeem response equals that Mesh account name, NOT the person's login; `technician.display` is the display name, for UI only. Core does not create or change Mesh accounts, groups or rights. Operators create the accounts and device groups and set rights (`NODESKTOP`, `NOFILES`, view-only, etc.) in MeshCentral. Mesh's own logs then show the person and Mesh's rights model applies. Contractors and portal users get no Mesh account and no launch ability.

**Session lifetime consequence:** the console keeps that control connection open and obtains tunnel credentials over it (`authcookie`) for each window. If the control connection drops, or 60 minutes pass from the cookie's issue time, already-open tunnels continue until the agent or relay closes them, but new windows need a fresh launch from Rivet. The console shows "Session expired, launch again from Rivet" and does not retry with a stale cookie.

**Verified (spike `console/test/spike-cookie-login.js`, stock MeshCentral 1.3.1 test server, throwaway data):** with only an auth cookie sent in the `urlargs` first frame (no password, no header) the console signed in as `user//testadmin`, listed devices, requested `authcookie` and opened and used a terminal tunnel to a live agent. A garbage cookie is refused with `noauth`. **Not verified:** use from a genuinely different client IP and through a reverse proxy.

**Update after Core's review.** Core confirmed `MeshCookie::login()` produces exactly `{u:"user/<domain>/<account>", a:3, time}` with no `ip` and no `x` claim, the same form the spike tested. The console maintainers also minted that form with its own independent implementation of MeshCentral's cookie format (`scripts/mint-test-cookie.js`, AES-256-GCM over the JSON, key from the environment) against a test server running a throwaway `loginCookieEncryptionKey`: sign-in, device list and terminal tunnel passed. A cookie with a `once` claim signs in once and is refused the second time (MeshCentral enforces it in `decodeCookie`, meshcentral.js:4008; the table is kept in server RAM, so a Mesh restart forgets it and it is not shared between multiple servers). An `ip` claim test was inconclusive: MeshCentral's default `cookieIpCheck` is `lax` (same /24, or both addresses private/loopback; `none` and `strict` are configurable, webserver.js:11239), and the test ran from loopback. Core's cookies carry no `ip` claim, so this does not affect the design.

**Verified against Core's real output (2026-11-12):** Core minted a cookie with `MeshCookie` (fields `u`, `a:3`, `once`, `time`, no `ip`, no `x`) using the throwaway test key. The console maintainers's sign-in test passed with it (sign-in, device list, terminal tunnel), and a second use of the same cookie was refused (`noauth`). Core adds `once` only to the redeem-minted cookie, never to the stock `fallback_url` cookie (a browser may reload that link), with a setting to switch the claim off for unusual Mesh setups; Core assumes a single Mesh server per install for 1.0 (the `once` table is per-server RAM and is forgotten on a Mesh restart).

## 3. Session kinds

| kind | What the console opens | End-user prompt |
|---|---|---|
| `desktop` | Remote desktop window (KVM tunnel), clipboard sync, drag-and-drop upload | Decided by the Mesh device group's consent flags, enforced by the Mesh server/agent. The console sends no consent override and shows the agent's "waiting for the user" text. |
| `terminal`, `terminal-ps` | Admin shell / admin PowerShell | Same (Mesh consent flags). |
| `files` | Dual-pane file manager | Same. |
| `chat` | **Not in v1 (needs an explicit product decision).** Technician chat window; the agent opens a page in the end user's default browser | The end user sees a browser tab appear |
| `background` | **Never returned by redeem in v1.** The console refuses any kind outside its allow-list. | None by design (Core's gate and audit plumbing stay on its branch, unused) |

**`notice` (Core → console):** `"notify"` makes the console show the technician a visible banner that the client has a notify policy. **The console cannot make an end user see anything.** End-user notification or approval is only real if it is enforced by the Mesh device group's consent flags (server-side, per group, not per launch). **Decided with Core:** Core does not set Mesh consent flags for 1.0. `notify` is a technician-side banner only and Core never describes it as end-user notification. `approve` returns `approval_required` (403) with a message the console shows verbatim as plain text, until an approval flow exists.

### 3.1 `background` (DROPPED, 2026-11-15)

The project owner decided not to build Background Mode (the hidden-desktop, no-end-user-prompt session). The console never requests or accepts the kind `background` (it is outside the console's kind allow-list and is refused if a server ever returns it). There is no device-side component, no `bg_authorization`, and no custom MeshCentral or MeshAgent. The console uses stock MeshCentral and the stock agent. Core's Background Mode plumbing on `feature/background-mode` is unused by the console; whether Core keeps, removes or hides it is Core's decision. If the idea comes back, it starts from a new contract section.

## 4. What the console needs from Core and Mesh

**From Core**
1. Redeem endpoint exactly as in 2.3, public, rate limited, no body logging anywhere (the code is a credential), `no-store`.
2. Event-report endpoint (section 5), authenticated by `report.token`.
3. A MeshCentral cookie minted per 2.4 for the technician's own, already existing Mesh account (name derived from `mesh_account_template` using `{user_id}` only; see 2.4). Operators create Mesh accounts, device groups and rights in MeshCentral; neither Core nor the console does.
4. `fallback_url` (stock Mesh web URL) in the mint response so the edition can offer "Open in browser instead".
5. Minimum-client-version gating via `426` so a broken client can be retired.
6. A written statement of how `notice` / MSP policies map to end-user-visible behaviour (see 3).

**From Mesh (used as is, stock 1.3.1)**
`/control.ashx` (login via `urlargs`, `authcookie`, `meshes`, `nodes`, `msg type tunnel`, `getclip`/`setclip`, `ping`/`pong`), `/meshrelay.ashx` tunnels (protocols 1, 2, 5, 6, 8, 9; messenger id `meshmessenger/…`). Details: `docs/PROTOCOL.md`, `docs/CHAT.md`.

**Error codes the console handles:** `invalid_or_expired`, `rate_limited`, `client_too_old`, Mesh close causes (`noauth`, `expired`, `banned`, `locked`, `notools`, `invalidorigin`, `badtlscert`), tunnel timeout (device offline), consent denied/timeout (agent console message).

## 5. Audit events the console reports

Authoritative evidence is server-side, not the console: Mesh writes relay-log events with the technician's Mesh username when a tunnel pairs and closes, and the agent logs file operations. **Console reports are supplementary** (a client can be offline, killed or modified). Core should reconcile: a redeemed code with no Mesh relay-log within a few minutes is suspicious.

`POST {origin}/api/v1/endpoint_console/events` (= `report.url`) with `Authorization: Bearer <report.token>`. The token is bound to the session and hashed at rest; it is valid until the session ends plus 5 minutes, with a hard cap of 12 hours, so the console sends a final `session_end` promptly. File `path` is **off by default**: the console includes `path` only when the redeem response says `report.paths: true` (Core setting `console_log_file_paths`); Core stores it capped and stripped of control characters. Events are unverified claims; Core writes rows with the technician name from its own session record.

**Events endpoint behaviour (confirmed by Core, 2026-11-12):**
- `200 {"ok":true,"accepted":N}`, N = events Core stored.
- `401 {"ok":false,"error":"unauthorized"}`: identical body for a missing, unknown, wrong-session or expired token. **The console stops reporting for that session on 401** (it also stops on 403 and 404, which Core does not send today).
- `400 {"ok":false,"error":"invalid_request"}`: bad JSON, wrong types, or `session_id` not matching the token. The console drops that batch (no retry).
- `413 {"ok":false,"error":"too_large"}`: over 100 events or 32 KB. The console drops or splits that batch (no blind retry of the same body).
- `429 {"ok":false,"error":"rate_limited"}`: 60 requests per minute per session. The console backs off and retries.
- Unknown and reserved event types (`chat_*`, `background_*`) are dropped silently and not counted in `accepted`.
- Core stamps its own receive time next to the claimed `ts`, strips control characters again, stores `path` only when `console_log_file_paths` is on, and writes one audit row per stored event up to 500 per session, then one "events truncated" row. All rows are marked "reported by console (unverified)".
- Client limits agreed: at most 100 events and 32 KB per request, flush about every 5 s and at session end, 3 retries with backoff, queue capped at 500 events (oldest dropped).
- `notice` is `"notify"` or `null`. Core keeps the cookie back-date at 120 s and the `once` claim on the redeem-minted cookie only.

 JSON batch, best-effort with a small retry queue; failure never blocks the session (for `background`, authorization is the redeem itself, not the report):

```json
{ "session_id":"…", "events":[ { "type":"session_start|session_end|file_upload|file_download|file_delete|file_rename|file_mkdir|chat_start|chat_end|clipboard_sync_on|clipboard_sync_off|background_connect|background_disconnect",
  "ts":"<ISO-8601 UTC>", "kind":"desktop|…", "node":"node//…", "result":"ok|error|cancelled", "bytes":0, "count":0, "path":"<optional, ≤256 chars>" } ] }
```

Never sent: clipboard contents, chat text, file contents, passwords, cookies, codes. Core writes the rows through its audit interface with the technician's real username (from its own record of the session, not from the console's claim) and keeps the audit always on.

## 6. Packaging and trust

- **Installer:** per-user NSIS (no admin), MSI optional; `electron-builder` config in `console/build/`. Built unsigned today on Linux with wine; the Windows CI workflow has never run.
- **Signing:** Rivet-owned code-signing certificate supplied only through CI secrets; a signed build must set the publisher name or the build fails; no certificate or key in any repo.
- **Auto-update:** generic HTTPS feed, off unless configured; the update-feed URL requires signing and publisher verification (fail closed); never silent: the user clicks to download and confirms the restart.
- **URL handler:** registered per user by the installer (`HKCU\Software\Classes\rivetconsole`); single instance, so a second launch hands its link to the running app.
- **The handler refuses:** malformed or extra-parameter links; unknown version; unapproved origin (dialog, nothing sent); an origin whose redeem returns the generic failure (expired, reused, revoked, denied all look the same to the user: "This link has expired or was already used. Launch again from Rivet."); a `mesh.server` that is not https, or whose host and `mesh.domain` differ from the Mesh host and domain the user approved with that origin (the first-use dialog shows the Rivet origin, the Mesh host and the domain, and the console pins the pair). If an admin changes `mesh_url`, users re-approve once; the editions should document this.
### 6.1 Direct mode (default OFF)

The console also has a normal sign-in mode that lists devices straight from MeshCentral with the technician's own Mesh credentials ("direct mode"). Sessions started that way never pass through Core: no launch check, no ability check, no policy, no Core audit row (Mesh's own rights and relay log still apply, and it is no more power than the stock MeshCentral web UI gives that account).
- **Decision: direct mode ships OFF by default and is admin-configurable.** With it off, the console shows no sign-in screen and no device list; it only handles launches from Rivet (redeem flow). Chat, being reachable only through a launch, is therefore gated and audited by Core.
- **How the console reads the setting:** a machine-level policy only an administrator can change: Windows registry `HKLM\Software\RivetConsole` value `AllowDirectMode` (DWORD, 1 = on; default absent = off), plus an environment variable `RIVET_CONSOLE_DIRECT=1` for development builds only. A per-user setting is deliberately not used, so a technician cannot switch it on for themselves.
- **Registry lookup:** the console runs only the fixed path `C:\Windows\System32\reg.exe` with a fixed environment (never a path from `SystemRoot`/`windir`/`PATH`, which the technician controls); missing means OFF.
- **Honest limit:** the console cannot truly enforce this, because it is a client running on the technician's own PC. Real enforcement is on the Mesh side: operators who want to close the door should create technicians' Mesh accounts without a usable password, so the only way in is a Core-minted cookie. The editions' documentation should say so.

- **Mesh domains (v1 limit):** the console reaches a non-default Mesh domain by prefixing `/<domain>/` (`/<domain>/control.ashx`, `/<domain>/meshrelay.ashx`), i.e. **path-style domain ids only**. A MeshCentral domain with a `dns` setting is served at the root of its own hostname and is NOT supported in v1; the console shows a clear message (not an obscure failure) when a non-default domain does not route. Core should keep `mesh.domain` empty or path-style.
- **Mesh approval order:** the Mesh host and domain are approved by the user from the strings Core supplied BEFORE any connection to that host; the certificate is examined only after that, and an explicit fingerprint confirmation follows only if it is not publicly trusted. The console refuses `mesh.server` hosts that are internal IP literals (loopback, private, link-local, metadata, unspecified), `localhost` names and ports outside 1-65535.
- **Flood limits:** at most 5 links accepted per minute, one error dialog at a time, queued links older than 60 s dropped with one message.
- **Diagnostics:** local log `%APPDATA%\bg-console\logs\console.log` (no secrets), Help menu opens the folder.

## 7. Open questions and risks (stated plainly)

**Resolved with Core:** routes, cookie form and lifetime, rate limits, report token lifetime, file paths off by default, `notify`/`approve` semantics, no account provisioning by Core, background deferred (Core leans yes on an Ed25519 `bg_authorization` with a pinned public key, to be decided after the rest is agreed).

**Still open**
1. **Cookie from another client IP through the real reverse proxy:** not run. Core's cookies carry no `ip` claim, so none is expected to be needed. Left unverified until a real run on the staging pair or the beta box; it needs a real run on staging.
2. ~~Background Mode authorization~~: dropped (3.1).
3. **What a technician sees on denial:** at launch Core returns a specific message (switch off, not allowed, `approval_required`; device visibility denials stay generic) and the editions show it verbatim; at redeem the console only gets the generic failure, except `approval_required`.

**Decided:** chat is not in v1 launches (it opens a browser tab on the end user's computer, the technician is not told whether it opened, and it needs a signed-in user). Direct mode off by default (6.1).

**Risks / not verified**
- **Windows is barely tested.** Only the installer start, sign-in and device list were seen on a real Windows PC. Remote desktop, files, chat, terminal, drag-and-drop, clipboard and the link handler have not been confirmed on Windows. The first desktop attempt exposed two real bugs (0x0 screen size, and a main-process freeze from a synchronous drive probe); both are fixed but not yet confirmed on Windows.
- The cookie cross-IP behaviour is proven on a direct stock server; it still has to be proven through your reverse proxy (client IP as the server sees it).
- Chat opens a page in the end user's browser; it needs a logged-in user, and the technician is not told if it opened.
- Clipboard is text only; the Linux test agent could not verify readback.
- Protocol drift: tested on 1.3.1 only; the protocol is internal and undocumented.
- Background Mode: not built; section 3.1 is a plan, not a result.
- **Licence:** MeshCentral and MeshAgent are Apache-2.0. The console reimplements the protocol and ships no Mesh code (xterm.js is MIT, vendored). If we later ship a Mesh fork, plugin or modified agent for the Q2 2027 alternative, we must keep licence and NOTICE files, state our changes, and avoid implying endorsement or using the MeshCentral name or marks as ours. Apache-2.0 is compatible with distributing alongside GPL-3.0 Rivet code.
- Q2 2027 "own Mesh": the console talks to the server through one `MeshClient` interface so a replacement server can slot in without rewriting the windows.

## 8. Acceptance (joint with Core)

- Link, redeem and cookie sign-in work end to end against a fake Core and the test Mesh server (automated); then against real Core on a staging host (manual).
- Replay, expiry, wrong origin, unapproved origin, revoked technician and the generic-failure sameness are tested.
- Switch off: nothing is minted; Rivet behaves exactly as today.
- A manual Windows 10 and 11 plan is in `docs/PACKAGING.md` and will be extended per kind once Core's side exists.
