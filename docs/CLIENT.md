# Rivet Console: how the client works

Client side of `docs/design/rivet-console-contract.md` (v1.2). This file describes what is built; the contract says what Core must do. Source: `console/src`.

## What it does

The console is a separate, optional desktop app. A technician clicks Launch in Rivet; Rivet opens a `rivetconsole://` link; the console redeems the one-time code at Rivet Core, signs in to MeshCentral with the cookie Core minted for that technician's own Mesh account, and opens the window Core asked for (remote desktop, terminal, admin PowerShell or files). Core decides everything; the console only honours what Core issued. Chat is not launchable in v1. Background Mode does not exist.

## Launch flow (`src/launch/`)

1. **`link.ts`** parses `rivetconsole://connect?v=1&origin=<percent-encoded https origin>&code=<code>` strictly: lowercase scheme, host exactly `connect`, no userinfo/port/fragment/extra path, total length at most 512, printable ASCII only, `v`, `origin`, `code` exactly once and nothing else, `code` is `[A-Za-z0-9_-]{43,86}`, origin is `https://host[:port]` only (no path, not even `/`; no `%` left after one decoding). The host is lowercased and punycode-normalised; the default port 443 is dropped. Wrong `v` gives "Update Rivet Console". The old `kind=&node=` link is refused like any other malformed link.
2. **`origins.ts`** keeps the trusted-origin store (`<userData>/trusted-origins.json`, atomic writes, not secret) and the dialogs. Step (a), before anything is sent: "Allow Rivet at <origin> to open remote sessions?" showing the punycode and Unicode forms. Declining sends nothing.
3. **`redeem.ts`** POSTs `{origin}/api/v1/endpoint_console/redeem` through Electron's `net` (system trust store, no redirects, 10 s timeout, 64 KB cap). The response is validated field by field (node pattern, kind allow-list `desktop|terminal|terminal-ps|files`, `mesh.server` a bare https origin, `mesh.domain` equal to the domains inside the node id and user id, `report.url` on exactly the approved origin, `report.paths` a boolean, `notice` null or `notify`; unknown extra fields ignored, wrong types refused; `mesh.userid` is `user/<mesh.domain>/<name>` with `<name>` 1-128 characters, no control or format characters (any Unicode `Cf`: bidi marks, zero-width, soft hyphen, U+2060-2064...), no `/`, no leading or trailing whitespace; `report.url` is stored as the normalised `URL.href` so the reporter sends exactly what was validated). Core-supplied text shown to the user has controls and every `Cf` character stripped. Errors: 400 is always "expired or already used"; 403 `approval_required` shows Core's message as plain text (control characters stripped, 200 characters); 426 says to update; 429 rate limit; everything else is generic. `expires_in` means "seconds to use this response": if sign-in is not complete in that time the response is discarded.
4. Mesh approval, in two steps after redeem, **each before the console touches the network for that purpose**. Step (b): if (Mesh host, domain) is not pinned for that origin the user is asked, showing the Rivet origin, the Mesh host and the domain; this uses only the strings Core sent, and **no connection of any kind is made to a Core-supplied Mesh host before the user approves it** (declining discards the response and cookie). Step (c): only after (b), the console looks at the Mesh certificate; if it is publicly trusted nothing more is asked, otherwise a further explicit confirmation shows the SHA-384 fingerprint (trust on first use) and a yes pins it. A changed host or domain asks (b) again; a changed certificate asks (c) again ("the certificate has changed"). Before any of this, `redeem.ts` refuses a `mesh.server` that is an IP literal in a loopback, private, link-local (incl. 169.254.169.254 metadata), CGNAT, unspecified, multicast or reserved range, the names `localhost`, `*.localhost` and `metadata.google.internal`, and any port outside 1-65535 (or non-https); only an unpackaged build with the dev flag may use `localhost` (the test Mesh).
5. **`MeshClient.connectWithCookie`** signs in with `{action:'urlargs', args:{auth:<cookie>}}` as the first WebSocket frame (never in the URL or a header). The control connection is then kept open; tunnel credentials come from `authcookie` over it. Non-default Mesh domains use `/<domain>/control.ashx` and `/<domain>/meshrelay.ashx`. The account Mesh signs in must equal `mesh.userid`.
6. **`index.ts` (LaunchManager)** runs the flow, queues links one at a time (second launches reach the running instance through single-instance), opens the window and shows errors. Flood limits (a link can be fired by any web page): at most **5 links accepted per minute** and 5 waiting; the rest are dropped with a log line (first, then every 50th) and a status-line message, never a dialog. At most **one error dialog is open at a time**: while one is open, further errors go to the status line and the log, and only the newest is kept as a single replacement shown after the user dismisses the first. **Queue TTL (decision):** trust dialogs run inside the serial queue and may wait on the user; a queued link older than 60 s when its turn comes is dropped (Core's code is dead by then anyway) with ONE message for all of them ("N launches waited too long behind another prompt and expired"). **`report.ts`** sends audit events. **`banner.ts`** shows the `notify` banner.

Each launch session has its **own `MeshClient`**. Terminal, desktop, files and chat windows resolve their client per window, so a launch session never touches the direct-mode client and the reverse.

## Session lifetime

If the control connection drops, or 55 minutes pass from receipt of the redeem response (the cookie is valid about 58 minutes from minting), the client refuses new tunnels with "Session expired, launch again from Rivet" and never retries with old credentials. Already-open tunnels keep running.

## Event reporting (contract section 5)

Batched, best effort, `Authorization: Bearer <report.token>`; at most 100 events and 28 KB per request, flush every 5 s and at session end, 3 retries with backoff, queue capped at 500 (oldest dropped); 401 stops reporting for the session (so do **403 and 404**, which the contract does not list: a token Core refuses that way will not start working; documented here and tested); 400/413 drop the batch with no blind retry; 429, 5xx and transport errors back off (1 s, 2 s, 4 s) and drop the batch after 3 retries. Events: `session_start`, `session_end`, `file_upload|download|delete|rename|mkdir` (hooked from `files/host.ts` through `setFilesAudit`), `clipboard_sync_on|off`. `path` is included only when `report.paths` is true (control characters removed, 256 characters). Never sent: clipboard text, chat text, file contents, cookies, codes. Reports are supplementary; failure never blocks a session. Only launch sessions report; direct-mode windows report nothing.

## Direct mode (`src/policy.ts`)

Off by default. Off means: only a small status window ("Rivet Console is ready. Launch sessions from Rivet.", version, an administrator note, Help menu with the log folder); the sign-in, credential and device IPC handlers refuse. Turned on only by machine policy: Windows `HKLM\Software\RivetConsole` DWORD `AllowDirectMode` = 1, read by an asynchronous `reg query` with a timeout (absent, error or timeout = off). The only program ever run for this is the fixed path `C:\Windows\System32\reg.exe`, with a fixed environment: **never** a path built from `SystemRoot`, `windir` or `PATH` (a technician controls their own environment and could otherwise point it at a fake `reg.exe` that answers 1). If that file does not exist the answer is OFF. The development flag counts only when the app is not packaged. See `docs/PACKAGING.md`.

**Honest limit (read this):** the install directory is per-user and **user-writable**, so a technician can replace or edit the app itself. The Electron fuses (RunAsNode, NODE_OPTIONS and `--inspect` off; asar integrity validation and only-load-from-asar on) and the fixed `reg.exe` stop casual tampering, but direct-mode enforcement on the technician's own PC is **not tamper-proof**. Real enforcement is Mesh-side: create technicians' Mesh accounts **without a usable password**, so the only way in is a Core-minted cookie.

## Development switches (absent from a packaged build)

| Variable | Effect |
|---|---|
| `RIVET_CONSOLE_DEV=1` | Allows an `http://localhost[:port]` (or 127.0.0.1) Rivet origin and an http report URL on it, and a localhost Mesh host (the test Mesh on 4431). |
| `RIVET_CONSOLE_DIRECT=1` | Turns direct mode on. |
| `RIVET_CONSOLE_TEST_ANSWER=allow\|deny` | Answers the native trust dialogs without UI. `RIVET_CONSOLE_TEST_PROMPT_LOG=<file>` appends each prompt and error as a JSON line. |
| `RIVET_CONSOLE_TEST_LINK_RATE=<n>` | Replaces the 5-links-per-minute cap (the end-to-end suite sends many links in a minute). |

All of this lives in one module, `src/launch/devhooks.ts`, which is **excluded from the package** (`files` negation in `build/electron-builder.config.js`). Callers `require` it lazily inside `try/catch` and only when `!app.isPackaged`; a missing module means "no hooks". `build/verify-package.js` fails if the file, or any of these variable names, is found in `app.asar`. So the hooks are physically absent from a release build, not merely switched off.

## Tests

Prerequisites: `scripts/test-env.sh up` (throwaway MeshCentral on https://localhost:4431, throwaway login cookie key in `~/.cache/bgconsole-test/login-key`), `scripts/test-agent.sh`, Xvfb on :99. Never use port 4430.

```
cd console && npx tsc -p .
node test/launch-unit.js          # link corpus, response validation, origin store, reporter, policy (no server)
node test/launch-hardening.js     # staged Mesh approval (TCP listener sees 0 connections), flood, queue TTL, deadline, reporter retries (no server)
node test/launch-integration.js   # fake Core + real Mesh + agent: trust, redeem, replay, errors, once cookie, domain paths
env -u ELECTRON_RUN_AS_NODE node test/launch-e2e.js   # real Electron: argv link, dialogs via hook, windows, direct off/on
bash test/run-all.sh              # everything, several minutes
```

`test/fake-core.js` is a fake Core over HTTP on localhost with selectable behaviours per code (valid, replay, expired, approval_required, 426, 429, slow, oversize, redirect, malformed, forged report.url, http mesh.server, domain mismatch, user mismatch, notify, report.paths) that mints real `--once` cookies for the throwaway Mesh server. Manual cookie: `MESH_LOGIN_KEY=$(cat ~/.cache/bgconsole-test/login-key) node scripts/mint-test-cookie.js user//testadmin --once`.

## Gaps and honest limits

- Never run on Windows: the registry policy read, the protocol handler and the native dialogs are exercised only on Linux (the policy parser and the flow are unit tested; `reg query` itself is not).
- Cross-IP and reverse-proxy cookie behaviour is unverified (contract section 7).
- The packaged-exe fuse state and the absence of the hook module are checked by `build/verify-package.js` on the unpacked build (Linux, cross-built); whether the signed Windows installer starts with those fuses on was only checked under wine (see PACKAGING.md), not on Windows.
- **Mesh domains with a `dns` setting are not supported.** MeshCentral serves such a domain at the root of its own hostname (`domain.url` is `/`), while the console always reaches a non-default domain by prefixing `/<domain>/` (path-style domain ids only; verified against the MeshCentral source, `webserver.js getDomain`). In v1 a launch for such a domain fails at sign-in, and the console says so plainly ("Rivet Console supports only path-style Mesh domains ... a domain that has its own DNS name is not supported") instead of failing obscurely. Use the default domain or a path-style one. Contract section 6 states the same limit.
- An unlimited number of second-instance processes can still be started by a hostile page (the OS launches them); each hands its link to the running app and exits, and the running app drops all but 5 links per minute without a dialog.
- A `once` cookie that fails its first sign-in is burned; the technician launches again.
- The 60-second `expires_in` also covers the time the user spends in the Mesh-host and certificate dialogs (first-time use can show both); a slow first-time approval means launching again.
- A native dialog cannot be closed by the console, so a trust dialog left open holds the queue; links behind it are dropped as expired after 60 s (see the flood limits above).
