# Clipboard, paste and the "cmd window" on the device

Applies to Rivet Console 0.1.0-rc.2 and later (watcher, background push and copy retries: Unreleased after rc.2; all of it Windows-unverified). Text only (the MeshCentral protocol carries only text: `docs/PROTOCOL.md` section 7).

## What the technician gets

Automatic two-way sync while a remote desktop window is open. On by default (a launch session whose policy turns clipboard off gets no sync at all). The choice is remembered in `prefs.json` (a plain, non-secret file next to the other Console data).

| Trigger | What happens |
|---|---|
| You copy something on your own computer while the session window is focused | The Console notices within about 0.4 s (it reads your own clipboard, which costs the device nothing), waits until the text has been stable for 250 ms, and sends the newest text to the device in the background. By the time you press Ctrl+V the device already holds it. |
| The window gains focus (150 ms debounce) | Your clipboard goes to the device, but only if its text changed since the last sync. After a reconnect this is the one push that re-establishes the sync. |
| You press Ctrl+V on the device | If the device already holds your clipboard (the normal case) the keystroke goes through at once. Otherwise the Console sends it now and waits, at most 2.5 s, then lets the keystroke through. Keys typed after Ctrl+V wait in order. |
| You press Ctrl+C, Ctrl+X or Ctrl+Insert on the device | The device clipboard is fetched 0.25 s later; if it is not new yet, again at 0.7 s and at 1.5 s after the key press (at most 3 calls), stopping at the first new text. |
| The window loses focus | The device clipboard is fetched, but only if you used the keyboard or mouse on the device since the last fetch. Ends a copy-key retry sequence that is still running. |
| Ctrl+Shift+V | Types your clipboard on the device as keystrokes. No clipboard exchange happens at all (see the cmd-window section; this is the workaround). Up to 4096 characters; line breaks become Enter. |

The watcher runs only while the window is focused, sync is on, the device is connected and the window is not view only. It never reads the device. Clipboard text is never logged.

Timings (defaults in `console/src/desktop/clipsync.ts`, `DEFAULT_TIMING`): watch 400 ms, push debounce 250 ms, focus debounce 150 ms, copy pull attempts at 250 / 700 / 1500 ms, paste wait 2500 ms, automatic pull timeout 3 s (manual Get keeps 8 s), retry of a failed push of the same text by the watcher after 5 s.

Guards:

- Pushes and pulls are independent: at most one push and one pull run at a time, a push never waits for a pull. A pull that is still waiting (an empty device clipboard is never answered by the agent) therefore cannot delay a paste. A pull whose request overlapped a push is discarded.
- Coalescing: rapid copies produce one push of the newest text; a copy made while a push is in flight is sent after it, intermediate texts are skipped.
- The technician's newest copy wins: an automatic pull writes your clipboard only if it is still what it was when the trigger fired (the key press or the blur). Leaving the window also never replaces a local copy that has not been sent yet.
- Failures: a failed push or pull leaves the remembered text alone (so it is tried again), the watcher does not retry the same text for 5 s (a paste always tries at once), and the toolbar shows "problem: <reason>" until the next success clears it.
- Loop guard: the Console keeps a SHA-256 of the last text both sides are believed to hold. Text it wrote locally and text it sent set that hash, so a push never echoes back as a pull and a pull never echoes back as a push. A pull never overwrites a local clipboard that changed while the request was in flight.
- Size cap: 262,144 characters both ways. An oversize clipboard is reported once, not on every focus.
- View only (chosen or forced by your rights): nothing is sent to the device (the agent would drop it silently). Fetching from the device stays possible.
- Policy: the `clipboard` capability of a launch session decides whether sync exists at all. Turning sync on or off is reported to Rivet as `clipboard_sync_on` / `clipboard_sync_off`, as before.
- Privacy: clipboard text is never logged, never put in an event to the window, never stored. Only hashes live in memory.
- Visible state: the toolbar button "Clipboard sync: on/off" shows "syncing" while a device call runs, then the last action ("sent 14:02", "received 14:03"), or "problem: device not answering" and the like (details in the status line, cleared by the next success). A call that found nothing new returns the button to its last note. It is also the toggle (Ctrl+Alt+Shift+C). The Clipboard menu still has manual Send / Get buttons.

Every call to the device is an agent audit event (ids 21 and 22; Get is audit-silent with tag 3), and, as below, a visible side effect on Windows. So the Console never polls the device; only your own clipboard is watched, and the device is called only on the triggers above. Background pushing sends every distinct text you copy while the window is focused, even one you never paste: that is one setclip (and, on a service agent, one helper process) per copy. Switch sync off, or use Ctrl+Shift+V, if that is not wanted.

## The window that flashes on the remote device

Reported with rc.1: when pasting, a command-prompt-like window appears on the REMOTE device.

### Verdict: upstream MeshAgent behaviour. Not fixable from this repository. Mitigated, not eliminated.

Evidence (read from the pinned MeshCentral commit `36730aae` and the MeshAgent sources it ships with; none of it could be executed here, the agent binary is Windows-only):

1. The Console sends only `{action:'msg', type:'setclip'|'getclip', nodeid, ...}` on the control socket. It does not open a terminal, run a command or select a shell for clipboard work. Nothing in this repository can make the agent start `cmd`.
2. `agents/meshcore.js` (case `setclip`, around line 1721): when the agent runs as a service on Windows it does not touch the clipboard itself (a service has no access to the user's clipboard). It calls `require('win-dispatcher').dispatch({user, modules:[clip-dispatch], launch:...})` for every set.
3. MeshAgent `modules/win-dispatcher.js`: `dispatch()` creates a Windows scheduled task named `MeshUserTask` that runs the agent's own executable (`process.execPath -b64exec ...`) as the logged-in user, runs it immediately and deletes it. The child's first statement is `require('win-console').hide()`. The agent executable is a console program, so Windows creates a console window for the child, and that window exists until the child hides itself. That is the flash. If the Task Scheduler COM route fails, the fallback runs `powershell.exe` with `SCHTASKS` (also a console).
4. MeshAgent `modules/clipboard.js` (`dispatchRead`, used by `getclip` in service mode): fetches the clipboard by `ScriptContainer.Create({sessionId})`, i.e. another helper process in the user's session per read. Its own comment notes that the web UI's "Automatic Clipboard" sends getclip once per second and used to pile up children.
5. The same messages are what the MeshCentral web UI sends, so the web UI shows the same flash with the same agent.

What the Console now does about it:

- Fewer calls: no polling, push only when the text changed, pull only after a copy key or after real use of the device (before rc.2 the optional auto mode pushed on every focus and pulled on every blur, whether or not anything had changed).
- Ctrl+Shift+V (Clipboard menu: "Type clipboard on device"): types the text through the KVM keyboard channel. That channel does not involve the agent's clipboard code, so it starts no helper process and cannot flash a window. Best option for passwords and short snippets.

What cannot be done here, and what the operator can do:

- Switch clipboard sync off (Ctrl+Alt+Shift+C) and use Ctrl+Shift+V when the flash is unacceptable.
- Update the agent: a newer MeshAgent may create the helper hidden. The agent binaries served by the server come from the pinned MeshCentral commit; moving the pin (`server/package.json`) updates them. We did not verify that any given agent build is flash-free.
- Domain wide kill switch: `domain.clipboardget` / `domain.clipboardset` = false in the server config disables the agent calls for all users (the flash goes away together with the feature). A per-user choice is the in-app toggle.
- A real fix is in MeshAgent (create the child with `CREATE_NO_WINDOW`, or run it as a GUI-subsystem process). That is an upstream change.

Status: the cause is established from source. The effect of rc.2's reduced call count, of the background push and of Ctrl+Shift+V on a real Windows agent is **Windows-unverified**. Note that retrying a pull after a copy key (up to 3 getclip calls) adds helper starts on a service agent when the copy is slow; that trade (a copy that arrives vs. one extra possible flash) is deliberate and **Windows-unverified**.

## What was checked for a fix without touching the agent binary

Sources read: MeshCentral at the pinned commit `36730aae` (`agents/meshcore.js`, `meshcentral.js`, `meshagent.js`) and the MeshAgent `modules/win-dispatcher.js` and `modules/clipboard.js` (master). Nothing was run on Windows.

1. **Where the flash comes from.** `meshcore.js` case `setclip`, Windows service branch, calls `require('win-dispatcher').dispatch(...)`. `win-dispatcher.js` registers a task `MeshUserTask` that runs `process.execPath -b64exec <script>` as the console user; the script starts with `require('win-console').hide()`. The child is the console-subsystem agent executable, so the window exists until that first statement runs. `getclip` (service branch) calls `require('clipboard').dispatchRead()`, which uses the native `ScriptContainer.Create({sessionId})`; whether that creates its child hidden cannot be seen from JavaScript (native code). The reports of a flash are consistent with the setclip path; the getclip path is **unverified**.
2. **`win-dispatcher` and `clipboard` are not in the MeshCentral repository.** They are compiled into the agent binary from the MeshAgent repository. The server cannot replace them. The helper's window flags are set in native code (`win-tasks`/Task Scheduler), which no JavaScript served by the server can change.
3. **What the server CAN replace: `meshcore.js`.** MeshCentral serves the core script to agents, and prefers `<datapath>/meshcore.js` over its own (`meshcentral.js`, "Figure out where meshcore.js is"; it then also reads `<datapath>/modules_meshcore/`, so a copy of that folder must be placed next to it). Agents download a core whose hash differs. In principle a patched core could change the `setclip` branch for Windows to `require('clipboard').dispatchWrite(data.data)` (the same path the non-Windows branch uses; `dispatchWrite` has an explicit `win32` branch that exits the helper after writing) instead of `win-dispatcher`. That might use the same hidden child as `dispatchRead`. **We did not implement it**: (a) it replaces the whole core for every agent of that server, so every later MeshCentral update has to be merged by hand; (b) the Rivet server image is a stock, unmodified MeshCentral (see `server/Dockerfile`), which is a design promise; (c) whether `dispatchWrite` is flash-free, and whether it keeps the reply semantics (`setclip` success is reported when the helper ends), cannot be shown without a Windows agent. To try it: copy `agents/meshcore.js` and `agents/modules_meshcore/` from the pinned commit into the server data folder, change the Windows branch of `case 'setclip'` as above, restart, and watch one device with the checklist H5 below. Ship it only if the flash is gone.
4. **The proper fix is upstream** in MeshAgent: create the `MeshUserTask` child hidden (or as a GUI-subsystem process) and give `ScriptContainer` children `CREATE_NO_WINDOW`. Rivet cannot ship a patched agent binary here.
5. **What the Console does instead:** fewer helper starts per paste (background push means a paste costs no extra call, a repeated paste of the same text costs none), and Ctrl+Shift+V types as keystrokes with no helper process. A setting "Paste mode: clipboard | type" (Ctrl+V sent as typed keystrokes) was considered and **not built**: it would change what Ctrl+V means for every paste (formatting-free only, 4096 character limit, slow for long text, wrong in non-text fields), so it stays an explicit key (Ctrl+Shift+V).

## Known limits

- The agent confirms a `setclip` by message type only, with no request id. A confirmation that arrives after the Console gave up (8 s) can be taken as the answer to the next set, which would mark a text as delivered that is not. Rare (needs a device that answers in more than 8 s); not fixable without a protocol change.
- An empty device clipboard is never answered by the agent. Automatic pulls wait 3 s for nothing and stay silent; they no longer delay a paste, but on a service agent they may still start a helper process.
- If you press Ctrl+C on the device while a push of an older local text is already in flight, the push can land after your copy and replace it on the device. The window is the length of one setclip.
- The right-click menu "Copy" on the device is not detected (the Console cannot tell a context-menu choice from a mouse click). Use Ctrl+C, or Get (Clipboard menu), or leave the window after using it: leaving the window fetches the device clipboard when you used the device.
- Text only, 262,144 characters, no images or files.

## Shortcuts

These are handled by the Console window and never sent to the device. Ctrl, Alt and Shift held on the device when one is pressed are released first.

| Keys | Action |
|---|---|
| Ctrl+Shift+V | Type the local clipboard on the device |
| Ctrl+Alt+Shift+F | Fullscreen on/off |
| Ctrl+Alt+Shift+C | Clipboard sync on/off |
| Ctrl+Alt+Shift+D | Disconnect |
| Esc | Closes an open toolbar menu (otherwise goes to the device) |
