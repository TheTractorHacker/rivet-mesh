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
npm test                      # validation of the configuration renderer
node test/integration.js      # real MeshCentral on port 4441: starts, login key signs a cookie in, forged cookie refused, branding present
```
