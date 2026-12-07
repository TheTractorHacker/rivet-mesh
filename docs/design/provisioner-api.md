# Rivet Mesh provisioner: API reference (v1)

For the Rivet Core team. The provisioner is an **optional** small JSON service that runs next to the unmodified, pinned MeshCentral so that Rivet can set Mesh up with plain HTTP calls instead of manual scripts: technician accounts, device groups, links between them with a rights preset, and Windows agent install links per device group. It is **off unless the operator sets `RIVET_PROVISIONER_SECRET`**. Nothing about MeshCentral or the agent is changed, and nothing changes for anyone who does not turn it on.

Authorization and audit stay with Rivet Core. The provisioner does what an authenticated Rivet call asks, within the narrow limits below, and logs every request (method, route, status, caller address, and for writes the operation, the validated account and group names and the result such as `created=true` or `protected_account`; never secrets, cookies, passwords or bodies). **Rivet Core must also audit each call it makes** (who asked, what, when, outcome): this log is the provisioner's own record, and MeshCentral's own event log only shows the service account, not the Rivet caller.

## 1. Connection and authentication

| | |
|---|---|
| Transport | Plain HTTP on `127.0.0.1:4440` by default. The operator's TLS reverse proxy terminates HTTPS and forwards to it. **The bearer secret must only ever travel over HTTPS between Rivet and that proxy.** |
| Base URL (example) | `https://mesh.example.com/provisioner/v1/...` if the proxy maps a path prefix (strip the prefix before forwarding), or a separate hostname. The service itself serves `/v1/...`. |
| Auth | `Authorization: Bearer <secret>` on every call except `GET /v1/health`. Constant-time comparison. |
| Secret | 32 to 512 printable ASCII characters, at least 12 distinct characters (use `openssl rand -hex 32`). The service refuses to start with a weaker one. |
| Content | Requests with a body must be `Content-Type: application/json` (`415` otherwise), at most **4096 bytes** (`413`). Unknown JSON keys are refused (`400`). |
| Responses | Always JSON. Success: `{"ok":true, ...}`. Failure: `{"ok":false,"error":"<code>"}` and nothing else. `Cache-Control: no-store`. No CORS headers (browsers cannot call it; it is for servers). |
| Caller filter | Only addresses in `RIVET_PROVISIONER_ALLOW` (default: loopback only) get an answer, others get `403`. Behind a proxy the service sees the proxy's address: list the proxy in `RIVET_PROVISIONER_TRUSTED_PROXY` and the service uses the right-most `X-Forwarded-For` entry that is not itself a trusted proxy, so the allow list and the limits apply to the real caller. |
| Limits | Per caller: `RIVET_PROVISIONER_RATE_LIMIT` requests per minute (default 120), then `429` with `Retry-After`. Requests with a wrong or missing secret are counted in a separate bucket: five of them lock **that bucket** out with growing delays (1 s doubling, capped at 15 minutes), after which further bad guesses get `429`. A request that carries the **correct** secret is never affected by that lock-out (it only has the per-minute limit), so an attacker who can reach the service cannot lock out Rivet Core, even when all callers share one address. Behind a reverse proxy set `RIVET_PROVISIONER_TRUSTED_PROXY`, otherwise every caller appears with the proxy's address (the provisioner logs a startup warning when it is unset). Concurrency: at most `RIVET_PROVISIONER_MAX_CONNECTIONS` (default 64) simultaneous connections, and concurrent requests share a single in-flight MeshCentral user list and a single device group list. |
| Idempotency | Every write is safe to retry. `PUT` and `DELETE` look the resource up first and only act when the state differs; same-resource writes are serialised, so two simultaneous `PUT`s of one name cannot create duplicates. |

### Error codes

| HTTP | `error` | Meaning |
|---|---|---|
| 400 | `invalid_path`, `invalid_query`, `invalid_account_name`, `invalid_group_name`, `invalid_json`, `invalid_body`, `unexpected_body`, `invalid_preset`, `invalid_os`, `unsupported_os`, `invalid_expiry` | The request is malformed. Nothing was sent to Mesh. |
| 401 | `unauthorized` | Missing or wrong secret (checked before the route, so unknown paths also give 401). |
| 403 | `forbidden` | Caller address not in the allow list. |
| 404 | `not_found`, `group_not_found`, `account_not_found` | Unknown route, group or account. |
| 405 | `method_not_allowed` | Known path, wrong method (`Allow` header lists the right ones). |
| 409 | `protected_account` | The account is an administrator, the service or bootstrap account, or has site rights the provisioner does not manage. It is never touched. |
| 409 | `group_ambiguous` | Two or more agent device groups already share that name (Mesh allows this). The provisioner refuses to guess; an operator must rename one. |
| 413 | `body_too_large` | Body over 4096 bytes. |
| 415 | `unsupported_media_type` | Body without `application/json`. |
| 429 | `rate_limited` | Too many requests or locked out; see `Retry-After` (seconds). |
| 500 | `internal_error` | Unexpected; details are in the service log only. |
| 502 | `mesh_error` | MeshCentral refused or answered unexpectedly (its text is in the log only). |
| 503 | `mesh_unavailable` | The control connection to MeshCentral is down or signing in failed; retry later. |
| 504 | `mesh_timeout` | MeshCentral did not answer within `RIVET_PROVISIONER_TIMEOUT_MS` (default 15 s). |

## 2. Names

| Kind | Rule | Notes |
|---|---|---|
| Account | `^[a-z0-9][a-z0-9._-]{0,63}$` (lower case) | Rivet's template `rivet-{user_id}` fits, e.g. `rivet-12`. The Mesh user id is `user//<name>`. |
| Group | `^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$`, no trailing space | Percent-encode spaces in the URL (`Acme%20Corp`). Matching is **exact and case-sensitive** (`Acme` and `ACME` are two groups). |

The names `rivet-provisioner` and `rivet-provisioner-boot` are reserved.

## 3. Endpoints

### `GET /v1/health` (no secret)
`200 {"ok":true,"ready":true}`. `ready` is `false` while MeshCentral is still starting or the control connection is down. Reveals nothing else.

### `PUT /v1/accounts/{name}`
Ensures a technician account exists. No body.
- Creates a **non-administrator** account with a random password that MeshCentral generates and nobody sees: it can only be signed in with Rivet's login cookies (the existing flow). Its site rights are `NONEWGROUPS (64)` only: no user management, no new groups, no server administration.
- `201 {"ok":true,"userid":"user//rivet-12","created":true}` on creation, `200 {...,"created":false}` if it already existed.
- The provisioner only ever acts on accounts it can **prove it created**: the account carries the marker `realname` `Rivet technician (provisioned)` (set at creation and returned by MeshCentral) **and** the technician site right `NONEWGROUPS (64)` with no site bit beyond lock / no-new-groups / no-tools (an operator may lock an account by hand). Everything else is `409 protected_account`: administrators, the service and bootstrap accounts, and ordinary human accounts (site rights `0` or unset, for example one made by `create-account.sh`), even if they have the right bit but not the marker. The same rule guards delete, link and unlink. Accounts provisioned by an earlier build without the marker are therefore refused until an operator removes them (or sets the realname in MeshCentral).

### `DELETE /v1/accounts/{name}`
Removes the account (and its links from every device group). `200 {"ok":true,"userid":"user//rivet-12","deleted":true}`; if it does not exist `deleted:false` (still `200`). Same `409 protected_account` rule. There is no "disable" mode on purpose: **a Mesh "locked" account can still open control sessions with a login cookie** (verified by `test/provisioner-integration.js`), so locking would not switch off someone Rivet signs in by cookie. Offboarding is deletion; to stop access without deleting, stop minting cookies in Core.

### `GET /v1/groups`
`200 {"ok":true,"groups":[{"name":"Acme Corp","meshid":"mesh//..."}]}`. Names and ids of the **agent device groups the service account can see** (see section 6), nothing else.

### `PUT /v1/groups/{name}`
Ensures an agent device group of that name exists. No body.
`201 {"ok":true,"meshid":"mesh//...","created":true}` or `200 {...,"created":false}` for the existing one. If several groups already have that name: `409 group_ambiguous`. **Duplicate warning:** the provisioner only sees groups its service account administers. If a human administrator already created a group of the same name by hand in the Mesh web UI, it is invisible here, MeshCentral does not report a name collision on `createmesh`, and the call creates a second group of that name (the provisioner cannot detect this). Create groups through this API only, or add the service account to the hand-made group in MeshCentral first; use unique names, and treat `meshid` rather than the name as identity. Groups are never deleted through this API (that would delete devices).

### `GET /v1/groups/{name}/members`
`200 {"ok":true,"members":[{"account":"rivet-12","preset":"support","rights":1196056}]}`. `preset` is `support`, `view` or `custom` (rights set some other way, for example by an operator in MeshCentral). Includes the service account itself (full group rights, because it created the group).

### `PUT /v1/groups/{name}/members/{account}`
Links the account to the group with a rights preset. Body: `{"preset":"support"}` or `{"preset":"view"}` (nothing else).
`201 {"ok":true,"group":"Acme Corp","account":"rivet-12","preset":"support","rights":1196056,"changed":true}`; `200` with `changed:false` if the account already has exactly that preset; a different preset replaces the old one. After writing, the provisioner **reads the stored rights back** and answers `502 mesh_error` if they differ from the preset.
Errors: `404 group_not_found`, `404 account_not_found` (create the account first), `409 protected_account` (administrators and other unmanaged accounts), `409 group_ambiguous`.

### `DELETE /v1/groups/{name}/members/{account}`
Removes the link. `200 {"ok":true,"group":"Acme Corp","account":"rivet-12","removed":true}`, `removed:false` if there was none. `404 group_not_found` for an unknown group; an unknown account is a no-op.

### `GET /v1/groups/{name}/agent-link?os=windows[&expires_hours=N]`
Returns an invitation link made with MeshCentral's own agent-invitation feature. Rivet's agent portal gives it to the person installing the agent.
`200 {"ok":true,"url":"https://mesh.example.com/agentinvite?c=<token>","expires":"2030-01-01T13:00:00.000Z","expires_hours":1,"meshid":"mesh//..."}`
- `os` is required and only `windows` exists in v1 (`400 unsupported_os` otherwise). `expires_hours` is a whole number 1 to 24 (default 1).
- The `url` is built from the server's public name (`RIVET_MESH_HOSTNAME`, and `RIVET_MESH_ALIAS_PORT` if it is not 443). It is a secret-bearing link: anyone who has it can install an agent into that group until it expires, so hand it only to the intended person and do not log it.
- **What the link does** (tested against the real server): opening it needs no login and shows MeshCentral's install page limited to the **Windows** installers (flags 0, the standard install). The Windows x64 download button fetches the group's own installer: HTTP 200, a PE executable (`MZ`), carrying the group name and the Rivet agent branding. A tampered link gives 404.
- **Expiry:** the link itself is valid for the requested hours. The download button on an opened page uses a short-lived cookie MeshCentral embeds in the page (about 2 minutes, see test result below): if the person waits longer than that on an open page, they reload the same link and click again.
- The link grants only what the stock install page grants: installing an agent into that one group. It cannot sign anyone in or read anything.
- The installer is the stock, per-group MeshCentral agent. Branding and service name come from the server settings (`RIVET_MESH_AGENT_*`), not from this API.

## 4. Rights presets

Bitmasks are MeshCentral's `MESHRIGHT_*` values (meshuser.js of the pinned commit), set on the account's link to the group.

| Preset | Value | Allows | Explicitly never |
|---|---|---|---|
| `support` | `1196056` = `REMOTECONTROL 0x8` + `AGENTCONSOLE 0x10` + `CHATNOTIFY 0x4000` + `REMOTECOMMAND 0x20000` + `DEVICEDETAILS 0x100000` | Remote desktop with keyboard and mouse and clipboard, file manager (device files), terminal, agent console and commands, chat and notifications, device details | Group administration, user management, computer management, power/reset, uninstall, wake-on-LAN, notes |
| `view` | `13633280` = `REMOTEVIEWONLY 0x100` + `NOTERMINAL 0x200` + `NOFILES 0x400` + `NOREGISTRY 0x400000` + `NOSOFTWARE 0x800000` + `DEVICEDETAILS 0x100000` | See the desktop (view-only: no keyboard or mouse), see device details | Remote control, terminal, files, registry, software inventory |

Neither preset ever contains `EDITMESH (1)`, `MANAGEUSERS (2)` or `MANAGECOMPUTERS (4)` (group administration and user management) or the all-rights value `0xFFFFFFFF`; unit tests assert this and the real-server test reads the stored values back. The stored rights were verified; the **runtime behaviour** of each right (for example that `view` really blocks a terminal) follows MeshCentral's documented semantics and was checked against its source, not exercised with a live agent in these tests.

## 5. How it talks to MeshCentral

Only through MeshCentral's own control channel: a WebSocket to `127.0.0.1:<RIVET_MESH_PORT>/control.ashx?moreargs=1` (`wss` in `selfsigned` mode, `ws` in `proxy` mode where MeshCentral itself speaks plain HTTP on loopback), first frame `{"action":"urlargs","args":{"auth":"<cookie>"}}` with a login cookie (AES-256-GCM, same format Rivet's own sign-in uses) minted from `RIVET_MESH_LOGIN_KEY`, a **fresh cookie for every connection**. Actions used, each checked against the pinned `meshuser.js`: `users`, `meshes`, `adduser` (with `randomPassword`), `deleteuser`, `createmesh`, `addmeshuser`, `removemeshuser`, `createInviteLink`. Reconnects with backoff (1 s up to 30 s) and a timeout on every call.

### The service account
- `rivet-provisioner`, one account, signs in with cookies only, random password never shown or stored.
- **Site rights: `MANAGEUSERS (2)` only.** That is the smallest mask that works: it is what `adduser`, `deleteuser` and `users` require, and creating device groups needs no site right at all. Proven by `test/provisioner-integration.js`: every call above succeeds as the service account, and an account without that right (the technicians the provisioner creates, mask 64) is refused `adduser`, `deleteuser`, `users` and `createmesh`. It is **not** a full administrator and cannot change administrators (`deleteuser`/`edituser` on a full administrator need a full administrator; the provisioner also refuses first).
- It becomes the administrator of every device group it creates (that is how Mesh works for the creator); that is what lets it link accounts and mint invitation links. It has **no rights on groups it did not create** unless an operator adds it.

### First start (bootstrap), automatic
MeshCentral's command line can only create accounts with no site rights or full administrators, and an account cannot change its own site rights, so a narrower account needs a helper. On the first start with the provisioner enabled, `scripts/start.js` creates, **while MeshCentral is stopped**, a short-lived administrator `rivet-provisioner-boot` through MeshCentral's own CLI with a throw-away random password hash (no password is known or put on a command line). The provisioner then signs in as it, creates `rivet-provisioner` with exactly the `MANAGEUSERS` right, **deletes the bootstrap administrator** and writes `<data>/provisioner-ready`. It is idempotent and crash-safe (an interrupted first start is finished on the next one, and a leftover bootstrap account is removed). Later starts do not run the CLI and do not create anything. If the service account is ever damaged, delete `<data>/provisioner-ready` and restart.

## 6. Limits and things to know

- **The provisioner only sees groups the service account administers**: groups it created, plus groups an operator added it to. A group an operator created by hand in the Mesh web UI is invisible to it, so `PUT /v1/groups/{name}` would create a second group with that name. Either let Rivet create all groups through this API, or add `rivet-provisioner` to existing groups with full device-group rights first.
- Deleting an account removes it for good; recreating it with `PUT` gives a new account with no group links.
- The login key lives in the provisioner process (it must mint cookies). The narrow service account limits what the **API** can do, not what a compromise of the host could do; keep the login key, `RIVET_PROVISIONER_SECRET` and the data volume protected like any other secret.
- One provisioner per MeshCentral data directory. Only the default domain is supported.
- Not offered in v1: deleting groups, listing accounts, Linux/macOS links, installer flags other than the standard install.

## 7. Enabling it

In `.env` (see `server/.env.example`):

```
RIVET_PROVISIONER_SECRET=<openssl rand -hex 32>
RIVET_PROVISIONER_ALLOW=<Rivet's egress IP or the proxy's IP, CIDR ok>
RIVET_PROVISIONER_TRUSTED_PROXY=<the proxy's IP, if it is not on this machine or you want the real caller checked>
```

Proxy it over HTTPS to `127.0.0.1:4440` (Docker: published as `127.0.0.1:4440`). Check with:

```
curl -s https://mesh.example.com/provisioner/v1/health
curl -s -X PUT -H "Authorization: Bearer $SECRET" https://mesh.example.com/provisioner/v1/accounts/rivet-12
curl -s -X PUT -H "Authorization: Bearer $SECRET" https://mesh.example.com/provisioner/v1/groups/Acme%20Corp
curl -s -X PUT -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" -d '{"preset":"support"}' \
     https://mesh.example.com/provisioner/v1/groups/Acme%20Corp/members/rivet-12
curl -s -H "Authorization: Bearer $SECRET" "https://mesh.example.com/provisioner/v1/groups/Acme%20Corp/agent-link?os=windows"
```

## 8. Suggested Rivet flow

1. Operator enters the provisioner URL and secret once in Rivet (next to the Mesh server URL and login key).
2. When a technician is switched on for the console: `PUT /v1/accounts/rivet-{user_id}`.
3. For each customer or site that gets remote support: `PUT /v1/groups/{customer}`, then `PUT .../members/rivet-{user_id}` with `support` or `view` per Rivet's own role decision.
4. Agent portal: `GET /v1/groups/{customer}/agent-link?os=windows` per download, hand the `url` to the person installing.
5. Offboarding: `DELETE .../members/...` for one customer, `DELETE /v1/accounts/rivet-{user_id}` to remove the technician.

Core stays the authority: the provisioner never decides who should have access; it only applies what Rivet asks and never grants group administration or user management.
