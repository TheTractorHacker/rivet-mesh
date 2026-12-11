# Feature parity with MeshCentral's web session UI

Benchmark: the MeshCentral source pinned by this repo (commit 36730aae, `views/default.handlebars` desktop/terminal panels, `public/scripts/agent-redir-ws-0.1.1.js`, `agents/meshcore.js`), read 2026-12-10. Scope: remote desktop, terminal, files, chat. "Console status" is the state of this branch after the parity pass; everything touching Windows behaviour is Windows-unverified. "Protocol" says whether the wire protocol or existing policy lets the Console do it. Decision: Built (this pass), Existed (before this pass), Skip (and why).

The Console keeps contract v1.2 and the `capabilities` booleans (`clipboard`, `files`) as they are. Nothing below adds a capability, a log line with content, or a new way past view only.

## Remote desktop

| MeshCentral feature | Console status | Protocol / policy | Decision |
|---|---|---|---|
| Connect, Disconnect, auto reconnect | Existed (pill, retry 3x, Disconnect, Esc/shortcuts) | KVM tunnel | Existed |
| Ctrl+Alt+Del | Existed (own button, cmd 10) | Agent command | Existed; also listed first in the new menu |
| Special keys list + Send (Alt+Tab, Win key, Win+L/M/R, Alt+F4, Win+arrows, Shift+F10, Ctrl+W...) | Built: "Special keys" menu, 22 chords + Ctrl+Alt+Del | Key packets (cmd 1) with extended actions, same as Mesh `deskSendKeys` | Built. Chord table lives in `src/desktop/specialkeys.ts`, page gets ids only. Refused while view only. Ctrl+W left out (it is a browser-only convenience) |
| ESC button | Built (menu entry Esc) | Key packet | Built |
| Print Screen key | Built (menu entries Print Screen, Alt+Print Screen) | Key packet | Built |
| Screenshot to file (camera icon) | Built: button, native save dialog, PNG | Local only: canvas to file | Built. Ruling below on gating |
| Quality, scaling, frame rate, encoding | Existed (presets, sliders) | Compression cmd 5 | Existed |
| Remember settings | Built: per device (preset, quality, scale, fps, encoding, zoom, mouse options) | Local prefs | Built. Mesh remembers per browser, not per device |
| Toggle view mode (fit / actual) | Existed | Local | Existed |
| Zoom (Mesh has none beyond fit/actual) | Built: 50, 75, 100, 125, 150, 200 percent, scroll when larger | Local | Built |
| Fullscreen | Existed (button, Ctrl+Alt+Shift+F, state sync) | Local | Existed |
| Multi-monitor selection | Existed (selector with 2+ displays, All displays); Built: shows each display's resolution from the agent's geometry | cmd 11/12/82 | Existed + polish |
| View only / "Input" toggle | Existed; Built: visible "View only" badge and disabled input helpers | Rights bits + local gate | Existed + polish |
| Lock remote input (keyboard/mouse lock) | Existed (`Lock device input`, cmd 87) | Agent command | Existed |
| Clipboard in/out buttons, auto clipboard | Existed (rc.2: automatic sync, indicator; Unreleased: background push of local copies, retried device copies; MeshCentral's own web UI polls the device once a second) | Control channel get/setclip, text only | Existed |
| Clipboard dialog | Existed (menu: send, get, auto) | Same | Existed |
| "Type" dialog (type text on remote) | Built: "Type text" box, 2000 chars. Ctrl+Shift+V (clipboard as keystrokes) existed | Unicode key packets (cmd 85) | Built |
| Latency indicator | Built: round trip every 10 s next to the timer and in Details | In-band `rtt` message on the control channel; the agent echoes it (`agents/meshcore.js` case 'rtt') | Built. Shows nothing if an agent does not answer |
| Session timer | Existed | Local | Existed |
| Bitrate, resolution, fps "connection details" | Built: Details menu (remote and shown size, fps, 5 s bitrate, bytes received, round trip, encoding, uptime) | Local counters | Built (Mesh shows only latency) |
| Session end summary | Built: duration, data received, files sent/failed, reconnects (counts only) | Local | Built (not in Mesh) |
| Swap mouse buttons, reverse mouse wheel | Built (Settings, remembered) | Local transform before sending | Built |
| CAPS / NUM / SCROLL lock indicators | Not built. The session already reports key state (cmd 18) and emits it, but no UI uses it | Protocol supports | Skip this pass: low value without a way to toggle them from the Console; revisit with the on-screen keyboard |
| Remote keyboard map / local keyboard map | Not built | Local VK translation is already layout-independent for printable keys (unicode path) | Skip: the Console sends characters, not scan codes, so the problem the option solves mostly does not occur |
| Rotate left/right | Not built | Local only (canvas rotation) | Skip: needs a rotated mouse mapping and a rotated drawing path; rarely used; risk of wrong clicks on a remote machine |
| Focus mode ("Focus All") | Not built | Mesh-side tile filtering | Skip: not part of the protocol notes in `docs/PROTOCOL.md`, unverified |
| Lock on disconnect | Not built | Agent lock command | Skip: automatic remote action on disconnect is a policy decision for Core, not a Console option |
| Privacy bar / consent flags | Consent text shown while waiting (existed) | Server consent flags | Existed (display only) |
| Recording (server and local .mcrec) | Not built | Server feature + player | Skip: server-side policy and a player; out of scope |
| Run script / run command, Notify (toast), Lock computer, Open URL, Toggle background | Not built | Control-channel actions outside contract v1.2 | Skip: new agent actions the policy layer does not cover. Not added without a Core capability |
| Tools panel (processes, services) | Not built | Control-channel actions | Skip: same reason |
| Power actions, Wake, device Actions menu | Not built | Server actions outside the session | Skip: not session features; Core owns them |
| Guest share, device sharing | Not built | Server feature | Skip |
| Open chat from the desktop | Chat is its own window from the launcher | Chat tunnel | Skip: no desktop-window button; chat is reachable from the Console |
| Multi-user session selector (RDS) | Not built | Agent feature (`p11DeskSessionSelector`) | Skip: unverified without a terminal server |
| Hardware KVM (AMT), RDP | Not built | Other connection types | Skip: Console is MeshAgent desktop only |
| Drop files on the desktop | Existed (rc.2: progress, Cancel, destination) | Separate files tunnel | Existed; Mesh itself only accepts script/text files here |

## Terminal

| MeshCentral feature | Console status | Decision |
|---|---|---|
| Connect / Disconnect / Reconnect | Existed (Reconnect after end) | Existed |
| Copy on select, paste (Ctrl+Shift+C/V) | Existed | Existed |
| Copy, Paste, Select all, Clear buttons | Built (toolbar, Ctrl+Shift+A, Ctrl+Shift+K). Clear empties the local scrollback only | Built |
| Font size | Built: A-, A+, Ctrl+Plus/Minus/0, remembered | Built (Mesh uses browser zoom) |
| Session timer / latency | Not built | Skip: low value in a terminal; the desktop window has them |
| Download console text to a file | Not built | Skip this pass: needs a new save IPC and writes a transcript that can contain secrets to disk. Copy and Select all cover the need |
| CR+LF toggle, F-key emulation, terminal type | Not built | Skip: only useful for non-Windows legacy shells; the agent shell handles Enter |
| Admin / user shell and PowerShell choice | Existed (protocols 1, 6, 8, 9) | Existed |
| Recording | Not built | Skip: as above |

## Files

| MeshCentral feature | Console status | Decision |
|---|---|---|
| Upload, download, new folder, rename, delete | Existed (dual-pane manager) | Existed |
| Drag between panes, drag from the OS | Existed | Existed |
| Transfer queue, progress, Cancel, Retry, Clear finished | Existed | Existed |
| Overwrite conflict prompt (skip / keep both) | Existed | Existed |
| Confirm before delete (folders listed) and rename/new-folder prompts | Existed (in-page dialog) | Existed |
| Select all, clear selection | Built: Ctrl+A, Esc | Built |
| Keyboard: F2 rename, Delete, F5, Backspace, Enter | Existed | Existed |
| Zip download of a folder | Not built | Skip: the agent has no zip command in this protocol version; folders are walked file by file already |
| Large-folder performance | Existed (virtualised list) | Existed |

## Chat

| MeshCentral feature | Console status | Decision |
|---|---|---|
| Text chat with the device user, typing indicator, history | Existed | Existed |
| Copy / save conversation | Existed (Copy transcript) | Existed |
| Unread count when in the background, jump to new messages | Built | Built |
| File send, camera, microphone, notify | Not built | Skip: WebRTC and file side channels are not in the chat protocol in `docs/CHAT.md` |

## Rulings

- Ruling: the screenshot is not gated by the `files` or `clipboard` capability, and it works while view only - it saves what the technician is already looking at, to a place the technician chooses, and sends nothing anywhere - cost if wrong: an operator who wants no local copies of a customer's screen cannot stop it; fix is one capability check in `desktop:screenshot`.
- Ruling: Special keys and Type text are blocked in view only, but not gated by the clipboard capability - they send keystrokes through the normal KVM input path, not through the agent clipboard - cost if wrong: a policy that disables clipboard expects no pasting of text; Type text of a typed-in box is not clipboard content, but a technician could type a pasted string into it.
- Ruling: the round-trip probe uses the in-band `rtt` message Mesh's own UI uses, every 10 s, with no reply required - cost if wrong: an agent or relay that rejects unknown control messages would drop the session; the web UI sends the same message to the same agents, so the risk is the same as Mesh's.
- Ruling: remembered view settings are stored per device id in `prefs.json` next to the window bounds, 50 devices max, sanitised on read and write - cost if wrong: a device id lingers in the file on a shared PC; it holds only display choices.
- Ruling: Special keys use Mesh's wire format (extended actions 3/4 for Alt, Ctrl, Win; plain 0/1 for Shift) - cost if wrong: an agent that treats extended actions differently would see a different modifier; the Mesh web list sends exactly this.
- Ruling: nothing from the skip list was started as a partial feature - half a control-channel action without a policy capability is worse than none - cost if wrong: technicians keep using the web UI for lock, toast, recording and tools.
