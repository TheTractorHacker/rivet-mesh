# Rivet Mesh server

A Rivet-branded, **pinned** distribution of [MeshCentral](https://github.com/Ylianst/MeshCentral). It does not modify MeshCentral: it pins an exact version, generates a validated configuration, applies Rivet branding to the web UI and the Windows agent, and ships a hardened container. Technicians connect with the [Rivet Console](../README.md); computers run the (branded) MeshAgent.

MeshCentral: version **1.3.1 plus upstream commit `36730aae`** (the current `master`, two small commits after the 1.3.1 release), pinned by commit and checksum in `package.json` / `package-lock.json`. Why a commit and not the release: see *Security of the pinned dependencies*.

## Quick start (Docker)

```
cd server
./scripts/setup.sh mesh.example.com 10.0.0.5     # your DNS name, and the reverse proxy's IP/CIDR
docker compose up -d --build
./scripts/create-account.sh admin --admin         # first administrator (asks for a password, 12+ characters)
```

`setup.sh` writes `.env` (mode 600) with a freshly generated **login key**. Put a TLS reverse proxy in front: `mesh.example.com:443` to `127.0.0.1:4430`, WebSocket upgrades on, long read timeout (at least 5 minutes). Examples (not tested in this repository; adapt to your proxy):

```
# Caddy
mesh.example.com { reverse_proxy 127.0.0.1:4430 }

# nginx (inside a server block with your certificate)
location / {
  proxy_pass http://127.0.0.1:4430;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_read_timeout 330s;
}
```

Zoraxy, Traefik and others work the same way: forward HTTPS to port 4430 with WebSockets enabled.

### Install from the published image

Tagged releases publish a ready-made image (linux/amd64 only), so nothing is built on your machine:

```
cd server        # or unpack rivet-mesh-server-<version>.tar.gz from the release and cd server
./scripts/setup.sh mesh.example.com 10.0.0.5
RIVET_MESH_IMAGE_TAG=0.1.0 docker compose -f docker-compose.image.yml up -d
./scripts/create-account.sh admin --admin
```

The image is `ghcr.io/thetractorhacker/rivet-mesh-server:<version>`; `:latest` follows the newest plain `vX.Y.Z` release and is never moved by a pre-release (`-rc.N`) tag. Pin an exact version in production. `docker-compose.image.yml` has the same hardening as `docker-compose.yml` (read-only root, tmpfs `/tmp`, no capabilities, `no-new-privileges`, port bound to `127.0.0.1`). The image is tested in CI before it is pushed (starts, becomes healthy, refuses invalid configuration, runs with a read-only root), but build provenance and SBOM attestations are not enabled yet, and arm64 is not published.

## Without Docker

```
cd server && npm ci --omit=dev
cp .env.example .env   # edit it, generate the key with: openssl rand -hex 80
set -a; . ./.env; set +a; npm start
```

## Settings (`.env`)

See `.env.example`; every value is validated at start-up and the server refuses to start on a bad one. Important ones:

| Setting | Meaning |
|---|---|
| `RIVET_MESH_HOSTNAME` | public DNS name (not an IP) |
| `RIVET_MESH_LOGIN_KEY` | 160 hex characters. Rivet uses it to sign technicians in to Mesh. **Keep it secret** |
| `RIVET_MESH_MODE` | `proxy` (default, behind a TLS reverse proxy) or `selfsigned` (testing) |
| `RIVET_MESH_TRUSTED_PROXY` | required in proxy mode: the proxy's IP/CIDR. MeshCentral trusts forwarded client addresses **only** from it |
| `RIVET_MESH_CERT_URL` | `https://<hostname>/`. Needed when the proxy presents its own certificate, otherwise agents are refused ("bad web cert hash") |
| `RIVET_MESH_ALLOW_NEW_ACCOUNTS` | open registration, **off** by default |
| `RIVET_MESH_TITLE`, `_COMPANY`, `_AGENT_NAME`, `_AGENT_SERVICE`, `_AGENT_ICON` | branding |

Secure defaults: no open registration, no Intel AMT listener, no plain-HTTP redirect, framing disabled, container with all capabilities dropped, read-only root filesystem and `no-new-privileges`, port bound to `127.0.0.1`.

## Connect Rivet to it

In Rivet's Mesh settings enter the server `https://mesh.example.com`, the login key from `.env`, and the account template Rivet documents (it uses the technician's numeric user id, e.g. `rivet-{user_id}`). Then create one Mesh account per technician with that name:

```
./scripts/create-account.sh rivet-12
```

Technician accounts get a random password nobody knows: Rivet signs them in with short-lived login cookies, never a password. Operators set each account's Mesh rights and device groups in MeshCentral.

## The Windows agent

MeshCentral builds each agent installer **for one server and one device group** (it carries your server's address and identity), so it cannot be a generic download. In MeshCentral choose *Add Agent* for a device group, or give Rivet's agent portal your server's agent link. Because of the branding settings above, the installed agent appears on the computer as **Rivet Remote Agent** (service `RivetAgent`) with your icon and company name.

## Provisioner API (optional, off by default)

A small JSON service that runs next to MeshCentral so that Rivet (or a script) can set things up with plain HTTP calls instead of manual steps: create and remove technician accounts, create device groups, link an account to a group with a rights preset (`support` or `view`), and mint a Windows agent install link per device group. Full reference with request and response examples and every error code: [`docs/design/provisioner-api.md`](../docs/design/provisioner-api.md).

Turn it on by setting a secret in `.env` (nothing runs and no port opens without it):

```
RIVET_PROVISIONER_SECRET=$(openssl rand -hex 32)      # 32+ random characters, refused if weaker
RIVET_PROVISIONER_ALLOW=203.0.113.10                  # who may call it (IP/CIDR list); default: loopback only
RIVET_PROVISIONER_TRUSTED_PROXY=10.0.0.5              # your proxy, so the allow list and rate limits see the real caller
```

Then restart. It listens on `127.0.0.1:4440` (plain HTTP): put it behind your TLS proxy like MeshCentral itself, for example Caddy `handle_path /provisioner/* { reverse_proxy 127.0.0.1:4440 }`. **The secret must only travel over HTTPS between the caller and the proxy.** With Docker the port is published on `127.0.0.1:4440`.

- It talks to MeshCentral only through MeshCentral's own control channel, as a dedicated service account (`rivet-provisioner`) with **one** site right (manage users), not as an administrator. The account is created automatically on first start (a short-lived bootstrap administrator makes it and is then deleted; no password is ever known or stored). Details and the proof of the minimal right are in the reference.
- Technician accounts it creates are not administrators, have no site rights beyond "no new groups", and get a random password nobody sees: they sign in with Rivet's login cookies only.
- Presets: `support` = remote control, file manager, terminal and agent console, chat/notify, device details; `view` = view-only desktop and device details. Neither can administer a group or manage users.
- It only sees device groups its service account created (or was added to). Groups an operator made by hand in the Mesh web UI are invisible to it, and creating a group of the same name through the API then makes a second group (MeshCentral reports no collision).
- It only changes or deletes accounts it created itself (marker realname plus the technician site right); ordinary accounts are refused with `protected_account`.
- Rivet Core must also audit its calls: the provisioner log records operation, validated names and result, and Mesh's event log shows only the service account.
- Abuse limits: constant-time bearer check, IP allow list, per-caller rate limit and lock-out after repeated wrong secrets, 4 KB JSON-only bodies, strict routes, no CORS, nothing cached, secrets and bodies never logged.
- The agent link is MeshCentral's own invitation link (a page limited to the Windows installers, no login needed, expires after 1 to 24 hours). The page's download button uses a cookie that is valid for about two minutes; reloading the same link gives a new one.

| Setting | Meaning |
|---|---|
| `RIVET_PROVISIONER_SECRET` | enables the provisioner; 32+ random characters |
| `RIVET_PROVISIONER_BIND`, `_PORT` | listen address (default `127.0.0.1`) and port (default `4440`) |
| `RIVET_PROVISIONER_ALLOW` | IP/CIDR list of allowed callers (default `127.0.0.1,::1`) |
| `RIVET_PROVISIONER_TRUSTED_PROXY` | IP/CIDR list of proxies whose `X-Forwarded-For` is believed. **Set it when a reverse proxy is in front** (a startup warning is logged when unset): otherwise all callers share the proxy's address |
| `RIVET_PROVISIONER_MAX_CONNECTIONS` | simultaneous connections (default 64) |
| `RIVET_PROVISIONER_RATE_LIMIT`, `_TIMEOUT_MS` | requests per minute per caller (120), Mesh call timeout (15000) |

## Updating and backups

- Update: bump the pinned `meshcentral` version in `package.json` (and `package-lock.json`), run the tests below, rebuild the image. Keep up with MeshCentral releases for security fixes.
- Backups: MeshCentral writes a daily backup (kept 10 days) into the data volume under `backups/`. Also back up the whole volume, **especially `config.json` / `.env` and the `agentserver-cert-*` files**: agents identify the server by that certificate, and a server without it needs every agent reinstalled.

## Security of the pinned dependencies

`npm audit --omit=dev` reports **0 known vulnerabilities** for this install. That took two steps:

1. **Pin an upstream commit instead of the 1.3.1 release.** The published 1.3.1 hard-codes exact dependency versions inside `meshcentral.js` and reinstalls them at start-up if they differ, so its vulnerable dependencies (`node-forge`, `compression`, `express-handlebars`: 8 advisories, 3 of them high severity) cannot be updated from outside. Upstream's `master` has dropped that list, so the dependencies come from `package.json` and can be overridden. The commit is unmodified upstream code (a macOS installer fix and UI fixes after 1.3.1).
2. **Override the libraries that still had advisories** (`package.json` `overrides`): `qs`, `node-forge` 1.4.3, `express-handlebars` 9.0.6, `glob` 14.0.6, `minimatch` 11.0.8.

Verified by `test/integration.js` on the real server: it starts, the login key signs a cookie in, a forged cookie is refused, the signed-in web pages render (this exercises `express-handlebars`, `glob` and `minimatch`), the branded agent settings are produced, and everything also runs from a **read-only** install directory. Not exercised: MeshCentral features outside that path (for example LDAP, SMTP, MongoDB) are untested with the overridden libraries.

When MeshCentral publishes a release that contains these fixes, move the pin back to that release and drop the overrides it makes unnecessary. To move the pin: update the commit in `package.json`, run `npm install`, run the tests, and check `npm audit`.

## Tests

```
npm ci --omit=dev
npm test                      # unit tests: configuration renderer, provisioner (config, security, API with a fake Mesh, control client, bootstrap)
npm run test:integration      # real MeshCentral: test/integration.js (port 4441), then the provisioner end to end in proxy mode (4442/4443) and selfsigned mode (4444/4445)
node test/integration.js      # real MeshCentral on port 4441: starts, login key signs a cookie in, forged cookie refused, branding present
node test/provisioner-integration.js [proxy|selfsigned]   # PROV_IT_SLOW=1 adds a 2-minute check of the download-cookie lifetime
```
