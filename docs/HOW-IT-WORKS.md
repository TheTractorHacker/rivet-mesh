# How Rivet Console works

*For IT administrators and technicians who want to know what Rivet Console does, how a session starts without anyone signing in, and what is happening behind the Connect button.*

Rivet Console is a Windows desktop app for remote support. A technician installs it once. After that, clicking **Connect** next to a device in Rivet opens a remote session in the app: no password prompt, no second sign-in, no copying links. In the session the technician gets the screen, mouse and keyboard, **copy and paste both ways, drag-and-drop file transfer, a file manager and a terminal**, in a normal Windows window instead of a browser tab.

It runs on top of [MeshCentral](https://github.com/Ylianst/MeshCentral), the open-source remote management server. MeshCentral and its agent are used **as they are**; nothing in them is modified.

---

## 1. What the technician sees

**Installing (once).** Download `Rivet-Console-Setup.exe` from the [releases page](../../../releases), run it. It installs for the current user only and needs no administrator rights. If the installer is unsigned (pre-releases), Windows SmartScreen will warn: choose *More info*, then *Run anyway*.

**Connecting (every time).**

1. In Rivet, the technician opens a device and clicks **Connect**.
2. The browser asks once whether to open Rivet Console (or does it silently, depending on the browser).
3. The app opens the session window: `<computer name> Connected  fps:<n>`.

There is **no sign-in screen in the app**. The technician already signed in to Rivet, and Rivet is what vouches for them.

**The first time only** the app asks two plain questions before anything is sent anywhere:

1. *Allow Rivet at `rivet.example.com` to open remote sessions?*
2. *Allow the Mesh server `mesh.example.com` for sessions from this Rivet?* (If that server's certificate is not from a public authority, the app also shows its fingerprint to confirm.)

Both answers are remembered per Rivet address. They exist so that a forged link can never point the app at a server the technician did not approve.

**What goes wrong, and what the app says**

| Situation | Message |
|---|---|
| The link was used already, or is older than a minute | *This link has expired or was already used. Launch again from Rivet.* |
| The client needs a manager's approval first | *Approval required:* followed by Rivet's own wording |
| Too many launches in a short time | *Too many attempts. Wait a minute, then launch again from Rivet.* |
| The app is older than Rivet allows | *This version of Rivet Console is too old. ... Update Rivet Console.* |
| Rivet or Mesh is not reachable | *Could not reach Rivet at ... Check your connection and launch again.* |
| The session ran for about 55 minutes | *Session expired, launch again from Rivet.* (Windows already open keep working; a new window needs a new launch.) |
| The computer is off or has no agent connection | The window says it is waiting or that the device is offline |
| Nobody is signed in at the remote computer | *Waiting for a desktop on the device...* (normal, not an error) |

---

## 2. Who does what

```mermaid
flowchart LR
  T[Technician] -->|signs in, clicks Connect| R[Rivet<br/>RivetIT / RivetMSP]
  R -->|one-time link| C[Rivet Console<br/>on the technician's PC]
  C -->|redeems the code, once| R
  C -->|signs in with a short-lived login| M[MeshCentral server]
  M <-->|stock agent connection| A[Remote computer<br/>MeshAgent]
  C -. screen, keyboard, files .-> M
```

| Piece | Job |
|---|---|
| **Rivet** (RivetIT / RivetMSP) | Knows who the technician is and what they may do. Decides whether to allow the session. Keeps the audit log. Hands out the one-time link. |
| **Rivet Console** | The app on the technician's PC. Turns the one-time link into a session and gives the technician the remote screen, clipboard, files and terminal. It only does what Rivet allowed. |
| **MeshCentral server** | The relay. Technicians and agents both connect to it, so no inbound ports need opening on the remote computer. Enforces its own rights (who may see which device group). |
| **MeshAgent** | The small background service on each remote computer. Branded as "Rivet Remote Agent". Installed from your MeshCentral server. |

---

## 3. What happens when you click Connect

```mermaid
sequenceDiagram
  participant T as Technician
  participant R as Rivet
  participant C as Rivet Console
  participant M as MeshCentral
  participant A as Agent (remote PC)

  T->>R: Click Connect on a device
  R->>R: Check the technician's permissions and the client's policy
  R->>R: Create a one-time code (valid 60 s, single use)
  R-->>T: Link: rivetconsole://connect?v=1&origin=...&code=...
  T->>C: Browser opens the app with that link
  C->>C: Check the link; first time: ask the technician to approve the Rivet address
  C->>R: Send the code (once)
  R->>R: Re-check permissions now, mark the code used, write the audit entry
  R-->>C: Session details + a short-lived Mesh login for this technician
  C->>M: Sign in with that login (first message, never in a URL)
  C->>M: Open a desktop / file / terminal channel to the device
  M->>A: Pair the channel with the agent
  A-->>C: Screen, files, terminal (through the server)
```

In words:

1. **Rivet decides.** It checks the technician's role, the client's policy, and that the device is theirs to reach. If anything fails, the technician sees the reason in Rivet and **no code is created**.
2. **The link carries nothing secret and nothing reusable.** It names the Rivet server and holds a random one-time code. It does not contain a password, a session, or which computer to open.
3. **The app asks Rivet to redeem the code.** Rivet accepts it once and only if it is under a minute old. It then checks permissions **again** (the technician may have lost access in the last minute) and records the launch.
4. **Rivet hands over a short-lived Mesh login.** It is for the technician's **own** Mesh account, valid for the session, and MeshCentral accepts it **a single time**. The app signs in with it; every later channel uses credentials issued over that open connection.
5. **The app opens what was authorised** (desktop, files, terminal) and shows it in a window.

This is why nobody types a password in the app: the "who are you" step happened in Rivet, and the app proves it with a code that works exactly once.

---

## 4. Features

| Feature | How it works | Status |
|---|---|---|
| **Remote desktop** | Live screen with mouse, keyboard, Windows key and Ctrl+Alt+Del, scale to fit, fullscreen, quality settings, frame-rate counter in the window title | Built; tested on Linux, not yet on real Windows |
| **Copy and paste text** | Both directions. Text only (the underlying protocol carries only text) | Built; remote-to-local readback not confirmed on a Windows agent |
| **Drag and drop files** | Drop files from Windows Explorer onto the remote desktop window; they upload with progress, cancel, and a size and checksum check | Built; whether a one-click desktop session may use it is a Rivet policy decision (see section 8) |
| **File manager** | Two panes (this PC and the remote computer), drives, rename, delete, new folder, queue with progress and cancel; large folders stay responsive | Built; tested on Linux with a 200 MB round trip |
| **Terminal** | Command shell and PowerShell on the remote computer, resize, copy and paste | Built; tested on Linux, PowerShell not yet on Windows |
| **Chat** | A chat page opens in the remote user's browser | Not part of one-click sessions in version 1 |
| **Reconnect and expiry** | A clear message instead of a hang; new window needs a new launch | Built |

Things this app does **not** do: it is not a hidden or "background" mode (the person at the computer is not kept unaware by the app; whether they are asked or told is a MeshCentral setting for the device group), it does not run on macOS or Linux (version 1 is Windows), and it cannot copy files with Ctrl+C / Ctrl+V between computers (use drag and drop or the file manager).

---

## 5. Why it is safe

* **Rivet decides, the app obeys.** The app never grants itself a right. If Rivet says no, no session starts.
* **One-time everything.** The link's code works once and expires in 60 seconds. The Mesh login works once. A copied or replayed link is useless.
* **Nothing secret in the link.** No password, no session, no list of devices. Someone who sees the link in browser history learns only the Rivet address.
* **The technician approves where the app may connect.** A forged link to a different server is refused until the technician explicitly approves that address.
* **Technicians use their own Mesh accounts.** MeshCentral's own logs name the person, and MeshCentral's own rights still apply on top of Rivet's.
* **Every launch is recorded by Rivet**, including refused ones, with the technician's name. The app also reports what happened during the session (session start and end, file transfers) as supplementary records.
* **The app is hardened:** it validates every field of every response, never follows redirects, never writes the code or login to logs, refuses private and internal server addresses, and limits how fast links can be accepted.
* **No sign-in screen to attack.** Without Rivet, the app has nothing to sign in to by default. The optional "direct mode" (sign in to MeshCentral yourself) is **off** and can only be switched on by a Windows administrator.

---

## 6. Setting it up

**An administrator does this once.**

1. **Run the server.** `server/` in this repository is a ready-made, branded MeshCentral with a hardened container and setup script. See [`server/README.md`](../server/README.md).
2. **Connect Rivet to it.** In Rivet's Mesh settings, enter the server address and the login key that the setup script generated.
3. **Create technician and group accounts.** Today by script; an automatic way for Rivet to do it is being built (see section 8).
4. **Install the agent on each computer.** From your MeshCentral server: *Add Agent* for a device group. The agent appears on the computer as "Rivet Remote Agent".
5. **Give technicians the app.** Link them to the releases page, or use the download button Rivet shows when the app is not installed.

**A technician does this once:** install the app. That is all.

---

## 7. Requirements

* **Technician PC:** Windows 10 or 11, 64-bit. No administrator rights to install.
* **Remote computers:** the MeshAgent (Windows, Linux, macOS) installed from your server.
* **Server:** MeshCentral (this repository ships a pinned, security-checked build and a container), behind a TLS reverse proxy with WebSockets enabled.
* **Rivet:** a Rivet release that includes the console launch feature (see section 8).

---

## 8. Honest status

| | |
|---|---|
| **Built and tested on Linux** against a stand-in for Rivet and a real MeshCentral | one-click launch with no sign-in, trust approvals, replay and expiry handling, hostile-link handling, reporting, desktop, clipboard, file transfer, terminal |
| **Server distribution** | built and tested against the real pinned MeshCentral (login, branding, web pages, read-only container) |
| **Pre-release installer** | published unsigned; builds on GitHub; installs and signs in on Windows in earlier testing |
| **Not yet done** | a full test on Windows 10 and 11 (every feature); a signed installer; the end-to-end flow against a **released** Rivet (Rivet's launch support exists as an unreleased change); automatic account creation by Rivet; the download-or-open helper for Rivet pages |
| **Decision pending with Rivet** | whether a one-click *desktop* session may also upload files by drag and drop. Rivet's permission check for desktop sessions does not cover file transfer today, so the app does not widen it on its own |

---

## 9. Questions people ask

**Do technicians have to log in to the app?** No. They sign in to Rivet as usual; the app trusts the one-time link Rivet gives it.

**What if the technician is not signed in to Rivet?** Then there is no Connect button to click, and no link is created.

**Can someone steal a link and use it?** The code works once and only for 60 seconds, and Rivet checks permissions again when it is used. A leaked old link is dead.

**Does the person at the computer see anything?** That is controlled by MeshCentral's consent settings on the device group (for example, asking permission or showing a notice). Rivet does not override them.

**Can I use my own MeshCentral?** Yes. This is stock MeshCentral. The repository's server distribution is a convenience, not a requirement.

**Why not just use MeshCentral's web page?** The web page works, but it is a browser tab with separate buttons for copying to and from the remote computer and a separate sign-in. The app gives a native window with clipboard and drag and drop, and removes the second sign-in.

---

## 10. Glossary

* **Agent / MeshAgent** — the small service on a remote computer that connects out to the Mesh server.
* **Device group** — a set of computers in MeshCentral that share an installer and rights.
* **One-time code** — the random value in the link; works once, expires in 60 seconds.
* **Direct mode** — an optional, off-by-default mode where the app signs in to MeshCentral itself. Not needed for one-click launches.
* **Redeem** — the app trading the one-time code to Rivet for the session details.

For the exact link format, messages and error codes (for people building the Rivet side), see [`docs/design/rivet-console-contract.md`](design/rivet-console-contract.md). For how the app is built and tested, see [`docs/CLIENT.md`](CLIENT.md).
