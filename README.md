# Rivet Mesh

**Install the app, click Connect, you're on the computer.** No second sign-in.

[![Build](https://github.com/TheTractorHacker/rivet-mesh/actions/workflows/windows-build.yml/badge.svg)](https://github.com/TheTractorHacker/rivet-mesh/actions/workflows/windows-build.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
![Status: pre-release](https://img.shields.io/badge/status-pre--release-orange.svg)

Rivet Mesh is the remote-support stack for the Rivet IT Ops family ([RivetIT](https://github.com/TheTractorHacker/RivetIT) and [RivetMSP](https://github.com/TheTractorHacker/RivetMSP)). It has two parts:

| | |
|---|---|
| **Rivet Console** (`console/`) | The Windows desktop app technicians install once. Click **Connect** in Rivet and the session opens in the app: remote screen, mouse and keyboard, **copy and paste both ways, drag-and-drop file transfer**, a file manager and a terminal, in a native window. Technicians never sign in to the app. |
| **Rivet Mesh server** (`server/`) | A ready-to-run, Rivet-branded, **unmodified** [MeshCentral](https://github.com/Ylianst/MeshCentral): validated configuration, a hardened container and a setup script. The agent on each remote computer is the stock MeshAgent, branded "Rivet Remote Agent". |

> **Status: pre-release.** The installer is **not code-signed** yet and has had limited testing on real Windows (it is tested on Linux against a real MeshCentral). Windows SmartScreen will warn: *More info, then Run anyway*. Verify downloads against `SHA256SUMS.txt` on each release.

## How it works, in one minute

1. A technician signs in to **Rivet** as usual and clicks **Connect** next to a device.
2. Rivet checks what the technician is allowed to do and hands the app a **one-time link** (valid 60 seconds, works once, contains no password).
3. The app trades the link for a short-lived MeshCentral login and opens the session.

The sign-in already happened in Rivet, so the app never asks. **Read the full explanation, with diagrams: [`docs/HOW-IT-WORKS.md`](docs/HOW-IT-WORKS.md).**

## Get started

**Technicians:** download `Rivet-Console-Setup.exe` from the [latest release](../../releases/latest) (pre-releases are listed on the [releases page](../../releases)). It installs for your user, no administrator rights. Then click Connect in Rivet.

**Administrators:** see [`server/README.md`](server/README.md) to run the server, then connect Rivet to it. Install the agent on each computer from your MeshCentral server (*Add Agent*).

Stable download link for Rivet's "Console download URL" setting:
`https://github.com/TheTractorHacker/rivet-mesh/releases/latest/download/Rivet-Console-Setup.exe` (points at the newest non-pre-release version).

## What is in this repository

| Path | What |
|---|---|
| [`console/`](console/) | The Rivet Console (Electron, TypeScript) and its tests |
| [`server/`](server/) | The Rivet Mesh server distribution (pinned MeshCentral, configuration, container, tests) |
| [`docs/HOW-IT-WORKS.md`](docs/HOW-IT-WORKS.md) | How it works, for people |
| [`docs/design/rivet-console-contract.md`](docs/design/rivet-console-contract.md) | The exact link, redeem, cookie and event interface, for people building the Rivet side |
| [`docs/CLIENT.md`](docs/CLIENT.md) | How the console is built and tested |
| [`docs/PACKAGING.md`](docs/PACKAGING.md), [`docs/RELEASING.md`](docs/RELEASING.md) | Building, signing, releasing |
| [`docs/TESTING.md`](docs/TESTING.md) | Manual Windows test plan |
| [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) | Measurements and what could not be measured |

## Design principles

* **MeshCentral is never modified.** Stock server, stock agent; branding and setup are done with MeshCentral's own settings.
* **Rivet decides, the app obeys.** Authorisation and the audit log live in Rivet.
* **One-time everything.** The link's code and the Mesh login each work once.
* **Optional and off by default.** Nobody is forced onto the console; when it is switched off, Rivet and MeshCentral behave exactly as before.
* **Open.** GPL-3.0, public issues, no telemetry.

## Build and test

```
cd server && npm ci --omit=dev --ignore-scripts && npm test && node test/integration.js   # the server distribution
cd ../console && npm ci && npm run build && bash test/run-all.sh                          # the console (needs the throwaway test MeshCentral)
npm run dist:win                                                                         # Windows installer (on Windows, or Linux with wine)
```

Releases are built by GitHub Actions from version tags; see [`docs/RELEASING.md`](docs/RELEASING.md).

## Security

Please report vulnerabilities privately; see [`SECURITY.md`](SECURITY.md). Contributions are welcome: see [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Licence

Rivet Mesh is released under the **GNU General Public License v3.0 only** ([`LICENSE`](LICENSE)). It bundles Electron and other open-source components under their own licences ([`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)). MeshCentral and MeshAgent are Apache-2.0 projects by Ylianst; this repository ships none of their source and is **not affiliated with or endorsed by** the MeshCentral project.
