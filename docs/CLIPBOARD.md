# Clipboard, paste and the "cmd window" on the device

Applies to Rivet Console 0.1.0-rc.2 and later. Text only (the MeshCentral protocol carries only text: `docs/PROTOCOL.md` section 7).

## What the technician gets

Automatic two-way sync while a remote desktop window is open. On by default (a launch session whose policy turns clipboard off gets no sync at all). The choice is remembered in `prefs.json` (a plain, non-secret file next to the other Console data).

| Trigger | What happens |
|---|---|
| The window gains focus (150 ms debounce) | Your clipboard goes to the device, but only if its text changed since the last sync. |
| You press Ctrl+V on the device | The Console first puts your clipboard on the device (only if changed, wait bounded to 2.5 s), then lets the keystroke through. Keys typed after Ctrl+V wait in order. |
| You press Ctrl+C, Ctrl+X or Ctrl+Insert on the device | About 450 ms later the device clipboard is fetched into yours. |
| The window loses focus | The device clipboard is fetched, but only if you used the keyboard or mouse on the device since the last fetch. |
| Ctrl+Shift+V | Types your clipboard on the device as keystrokes. No clipboard exchange happens at all (see the cmd-window section; this is the workaround). Up to 4096 characters; line breaks become Enter. |

Guards:

- Loop guard: the Console keeps a SHA-256 of the last text both sides are believed to hold. Text it wrote locally and text it sent set that hash, so a push never echoes back as a pull and a pull never echoes back as a push. A pull never overwrites a local clipboard that changed while the request was in flight.
- Size cap: 262,144 characters both ways. An oversize clipboard is reported once, not on every focus.
- View only (chosen or forced by your rights): nothing is sent to the device (the agent would drop it silently). Fetching from the device stays possible.
- Policy: the `clipboard` capability of a launch session decides whether sync exists at all. Turning sync on or off is reported to Rivet as `clipboard_sync_on` / `clipboard_sync_off`, as before.
- Privacy: clipboard text is never logged, never put in an event to the window, never stored. Only hashes live in memory.
- Visible state: the toolbar button "Clipboard sync: on/off" shows the last action ("sent 14:02", "received 14:03") or "problem" (details in the status line). It is also the toggle (Ctrl+Alt+Shift+C). The Clipboard menu still has manual Send / Get buttons.

Every call to the device is an agent audit event (ids 21 and 22; Get is audit-silent with tag 3), and, as below, a visible side effect on Windows. So the Console never polls and only talks to the device on the triggers above.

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

Status: the cause is established from source. The effect of rc.2's reduced call count and of Ctrl+Shift+V on a real Windows agent is **Windows-unverified**.

## Shortcuts

These are handled by the Console window and never sent to the device. Ctrl, Alt and Shift held on the device when one is pressed are released first.

| Keys | Action |
|---|---|
| Ctrl+Shift+V | Type the local clipboard on the device |
| Ctrl+Alt+Shift+F | Fullscreen on/off |
| Ctrl+Alt+Shift+C | Clipboard sync on/off |
| Ctrl+Alt+Shift+D | Disconnect |
| Esc | Closes an open toolbar menu (otherwise goes to the device) |
