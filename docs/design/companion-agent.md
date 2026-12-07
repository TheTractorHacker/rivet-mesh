# Rivet Companion Agent (design, draft 1)

Status: **design only, nothing built.** Goal: add the two remote-support features stock MeshCentral does not have, **audio** and a **blank-screen privacy mode**, without modifying MeshCentral or MeshAgent.

## 1. Why a companion agent

Stock MeshCentral's remote desktop has no audio at all and no way to blank the remote screen (checked in its desktop client and agent source: no audio code; the only "privacy" feature is a bar on the remote screen saying who is connected). Everything else a Splashtop-style client needs already exists and is built into Rivet Console: one-click login from Rivet, clipboard, drag-and-drop, file manager, screen switching, input lock.

Alternatives considered:

| Option | Verdict |
|---|---|
| Replace the MeshAgents with RustDesk | Not a migration: RustDesk is remote control only (no monitoring, scripts or inventory), so the MeshAgent would stay. Deploying RustDesk beside it is possible (its source shows `--silent-install`, `--config`, `--password`, `--get-id`, `--connect <id> --password <pw>` command lines). But open-source RustDesk has no per-technician accounts and no server-side audit (those are its paid tier): the only secret is a per-device password that Rivet would have to store and rotate before every session. That is a weaker security model than Mesh's per-technician accounts, plus a second server to run and AGPL obligations. Rejected as the default. |
| Modify MeshAgent / MeshCentral | Ruled out by the project owner. |
| **Companion agent (this document)** | Small Windows component beside the stock MeshAgent that adds only audio and privacy mode. |

## 2. Scope (deliberately small)

The companion does **not** capture video, move the mouse, or transfer files; the stock MeshAgent keeps doing that. It adds:

1. **Audio**: capture the remote computer's playback audio (WASAPI loopback), encode (Opus), stream to the technician's Rivet Console, play it there. One direction only (remote to technician) in v1. No microphone capture from the remote computer.
2. **Privacy mode**: while a session is active and the technician switches it on, the physical monitors show a black overlay and local keyboard/mouse input is blocked, while the technician still sees the real desktop. Technique: topmost black window per monitor with display affinity "exclude from capture" (Windows 10 version 2004 or later). Blocking local input is **not** done by the companion: the console asks the stock MeshAgent for the input lock it already provides, so the companion contains no keyboard/mouse hooks (see section 5, antivirus). **Open risk:** this only works if the MeshAgent's Windows screen capture honours that flag. Not yet known; must be tested on Windows (see section 8).
3. **Indicator**: the computer always shows that a technician is connected (a small, always-on-top, non-blocking notice with the technician's name and, when privacy mode is on, a line saying the screen is hidden). Not optional.

## 3. Architecture

```mermaid
flowchart LR
  Rivet -->|authorises, issues a token| Console[Rivet Console]
  Console -->|stock Mesh channels: screen, keyboard, files| Mesh[MeshCentral] <--> MA[MeshAgent]
  Console -->|audio + privacy commands, token| Relay[Companion relay<br/>in the Rivet Mesh server]
  Relay <--> Comp[Companion agent<br/>Windows service]
  MA -. installs and updates .-> Comp
```

* **Companion agent**: a small Windows service (.NET, self-contained, x64) running as a limited service account, with a helper process in the signed-in user's session (needed for the overlay and the indicator). It makes an **outbound** connection to the relay; no inbound ports.
* **Companion relay**: a small WebSocket service added to `server/` (next to the provisioner). Pairs the technician's console with the computer's companion for one session. Stateless except for a short-lived pairing table.
* **Installation**: pushed through the existing MeshAgent (stock "run command" / file push), so there is no second manual rollout. Updates the same way. The installer is signed (needs the project's code-signing certificate).
* **Authorisation**: Rivet remains the only authority. The launch/redeem response gains an optional field (for example `companion: { relay, token, features: ["audio","privacy"] }`); the token is single-use, short-lived, and bound to the technician, the device and the session. The agent and the relay refuse anything without a valid token. This requires a Rivet Core change (proposed in `contract-proposal-companion.md` once agreed).

## 4. Non-negotiable controls

* Works only inside a session Rivet authorised; the token is the proof. No token, no audio, no blanking.
* **Always audited**: Rivet records when audio and privacy mode are started and stopped, with the technician's name. "Privacy" hides the screen from bystanders; it never means "not logged".
* **The computer always shows the indicator** while a technician is connected, and says so when the screen is hidden.
* **Fails safe**: on disconnect, crash, agent restart or token expiry the overlay is removed and local input is restored within seconds; a watchdog does it even if the helper dies. The person at the computer can always end it by clicking the indicator or pressing a documented key combination (a standard registered hotkey, not a keyboard hook).
* Privacy mode off by default; each client's policy in Rivet decides whether it may be used at all.
* No microphone capture. Audio is playback only.


## 5. Antivirus and reputation (design constraint)

Blanking a screen, hiding what a remote person does, and streaming audio is exactly what remote-access malware does, so security products will look hard at this program. It is built to look and behave like legitimate management software:

* **Signed.** Every executable and the installer are code-signed with the project's certificate (an EV or Microsoft-hosted signing service gives the best reputation). Unsigned builds are for developer testing only and are never distributed to fleets. The signature publisher name stays constant across releases so reputation accumulates.
* **Documented, ordinary Windows APIs only:** a normal Windows service, WASAPI loopback for audio, a normal window with display affinity for the overlay. **No** process injection, no DLL injection, no API hooking, no keyboard or mouse hooks, no `BlockInput` (input lock comes from the stock MeshAgent), no packing or obfuscation, no anti-debug or anti-VM tricks, no hidden persistence (the service is listed, named "Rivet Companion Agent", with a description and publisher).
* **Visible by design.** It shows the indicator while a technician is connected, logs to a readable local file, and has a normal uninstaller entry in Settings > Apps. Nothing about it tries to hide.
* **No self-modifying behaviour.** No downloading and running code from the internet at runtime. Updates are whole signed packages pushed through the managed agent. No scripting engine, no shell execution.
* **Predictable network behaviour:** one outbound TLS connection to the configured Rivet Mesh server, nothing else.
* **Reproducible and open:** the source is public (GPL-3.0), builds come from tagged GitHub Actions runs, and each release publishes its SHA-256. Anyone, including a security vendor, can verify the binary matches the source.
* **Before every release:** scan the build with the major engines, submit it to Microsoft Defender for analysis and to the other vendors' false-positive channels *before* rollout, and fix whatever heuristic it trips instead of asking for an exception.
* **For managed fleets:** publish the exact publisher name, file hashes and install path so an MSP can allow-list them in the customer's endpoint security product, which is normal practice for management agents.

Honest limit: a new signed program from a new publisher starts with **no reputation**, so SmartScreen and some products may warn for the first weeks or months of downloads even when everything above is done. Plan the rollout (pilot group first) around that.

## 6. Risks

* Windows-only and needs Windows 10 2004+; behaviour on other versions is unknown.
* **Capture compatibility** of the overlay trick (section 2) is unverified.
* Audio on machines with no audio device, remote-session audio drivers (RDP), or protected (DRM) audio may be silent.
* A service that blanks screens and blocks input must never get stuck: the watchdog and the local shortcut are required features, not extras.
* Antivirus: see section 5. A signing certificate is needed before any real rollout.

## 7. Phases

1. **Feasibility on Windows** (needs a Windows 10/11 machine): does the MeshAgent capture honour exclude-from-capture overlays; can the service capture audio on the target images. Go/no-go.
2. **Relay + protocol** (can be built and tested on Linux): pairing, token verification, framing, tests.
3. **Companion agent**: audio first (smaller), then privacy mode with watchdog and indicator.
4. **Console side**: audio playback, a privacy toggle in the session toolbar, status display.
5. **Rivet side** (Core): token field, abilities, audit events, per-client policy.
6. **Hardening**: security review, signed installer, rollout through MeshAgent.

## 8. What we need

* A **Windows 10 or 11 machine or VM** with a signed-in user, to run phase 1 and every later test. Everything that can be built here (relay, protocol, managed code compiled for Windows) will be, but it cannot be run or trusted until it runs on Windows.
* Agreement from Rivet Core on the token field and audit events.
* A code-signing certificate before any real rollout.
