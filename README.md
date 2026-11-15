# Rivet Mesh

A Rivet-branded, ready-to-deploy [MeshCentral](https://github.com/Ylianst/MeshCentral) remote-support stack for the Rivet IT Ops family (RivetIT, RivetMSP):

- **`server/`: the Rivet Mesh server.** A pinned, unmodified MeshCentral with validated configuration, Rivet branding (web UI and the Windows agent), a hardened container and setup scripts. [Server guide](server/README.md).
- **`console/`: the Rivet Console.** The Windows desktop client. A technician clicks **Connect** in Rivet and it opens that machine directly: no second sign-in, real clipboard, drag-and-drop files, file manager, terminal and chat, in a native window instead of a browser tab.
- The **branded Windows agent** comes from your server (*Add Agent*): each agent installer is generated per server and device group, so it cannot be a generic download.

> **Status: pre-release.** The console installer is **not code-signed** and has had limited testing on real Windows (it is tested on Linux against a throwaway MeshCentral). Expect Windows SmartScreen to warn: *More info, then Run anyway*. Verify downloads against `SHA256SUMS.txt` on the release page.

No custom MeshCentral code is involved: this is stock MeshCentral and the stock agent, configured and branded through MeshCentral's own settings. Nobody is forced onto it: when it is switched off in Rivet, Rivet and MeshCentral behave exactly as before.

## Install the console (technicians)

1. Download `Rivet-Console-Setup.exe` from the [latest release](../../releases/latest) (or a specific version from the releases page).
2. Run it. It installs per user, no administrator rights needed.
3. That is all. When a technician clicks Connect in Rivet, the browser hands the session to the app (`rivetconsole://` link). If the app is not installed, Rivet offers this download.

Stable link for Rivet's settings: `https://github.com/TheTractorHacker/rivet-mesh/releases/latest/download/Rivet-Console-Setup.exe` (points at the newest non-pre-release version).

## How a launch works

1. The technician clicks Connect in Rivet. Rivet checks permissions and creates a **single-use code valid for 60 seconds**.
2. The browser opens `rivetconsole://connect?v=1&origin=<your Rivet URL>&code=<code>`. The link carries no password or session.
3. The console asks you, the first time only, to approve that Rivet address and the Mesh server it names.
4. The console redeems the code with Rivet (one time), receives a short-lived MeshCentral login for that technician's own Mesh account, and opens the session.

Rivet decides who may connect and records every launch in its audit log. The console only does what Rivet issued. The full interface is in [`docs/design/rivet-console-contract.md`](docs/design/rivet-console-contract.md).

## Set up the server (administrators)

See [`server/README.md`](server/README.md): `./scripts/setup.sh mesh.example.com <proxy-ip>`, `docker compose up -d --build`, create accounts, enter the server and login key in Rivet.

## The agent on the controlled computer

Install the agent from **your** server (*Add Agent* for a device group). It appears on the computer as the branded **Rivet Remote Agent**. Rivet's agent portal should link to your server's agent download.

## Direct mode (off by default)

Without Rivet, the console can also sign in to MeshCentral directly and list devices. That mode is **off** by default, so every session starts from a Rivet launch. A Windows administrator can enable it with the machine policy `HKLM\Software\RivetConsole`, DWORD `AllowDirectMode` = 1. It is not a security control (the app files are user-writable); real enforcement is on the Mesh side. Details: [`docs/CLIENT.md`](docs/CLIENT.md).

## Documentation

| | |
|---|---|
| [`server/README.md`](server/README.md) | the server distribution |
| [`docs/CLIENT.md`](docs/CLIENT.md) | how the console works, settings, tests |
| [`docs/design/rivet-console-contract.md`](docs/design/rivet-console-contract.md) | the link, redeem, cookie and event-report interface for Rivet |
| [`docs/PACKAGING.md`](docs/PACKAGING.md), [`docs/RELEASING.md`](docs/RELEASING.md) | building, signing, releasing |
| [`docs/TESTING.md`](docs/TESTING.md) | manual Windows test plan |
| [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) | measurements and what could not be measured |
| [`docs/PROTOCOL.md`](docs/PROTOCOL.md), [`docs/CHAT.md`](docs/CHAT.md) | MeshCentral protocol notes the client relies on |

## Build and test

```
cd server && npm ci --omit=dev && npm test && node test/integration.js    # the server distribution
cd ../console
npm ci
npm run build          # TypeScript
bash test/run-all.sh   # full suite; needs the throwaway test MeshCentral (scripts/test-env.sh)
npm run dist:win       # Windows installer (on Windows, or Linux with wine)
```

## Licence

Rivet Console is released under the **GNU General Public License v3.0 only** (see [`LICENSE`](LICENSE)). It bundles Electron and other open-source components under their own licences; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). MeshCentral and MeshAgent are Apache-2.0 projects by Ylianst; this project reimplements their network protocol, ships none of their code, and is **not affiliated with or endorsed by** the MeshCentral project.
