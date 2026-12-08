# Changelog

## 0.1.0-rc.2

Polish release after the first real use of rc.1 (Windows build of 2026-11-15). Windows behaviour is unverified until the maintainer runs the checklist in `docs/TESTING.md` ("rc.2 manual checks").

### Clipboard
- Automatic two-way sync (on by default, remembered): local clipboard to the device on focus and just before Ctrl+V, device clipboard back after Ctrl+C/Ctrl+X and when leaving the window. Debounced, hash-based loop guard, 256K character cap, no sync while view only, never polls, no clipboard text in logs or events. Details: `docs/CLIPBOARD.md`.
- Toolbar indicator and toggle "Clipboard sync: on/off" with the last action.
- Ctrl+Shift+V types the clipboard on the device without using the agent's clipboard (the workaround for the flashing console window; that flash is upstream MeshAgent behaviour, see `docs/CLIPBOARD.md`).

### Files
- Dropping files or folders onto the session now shows where they land on the device and a progress list with Cancel (the drop itself existed in rc.1 but gave no feedback). Failures and policy refusals are shown.

### Session window
- Connection state pill (Connecting, Waiting for consent, Connected, Disconnected) and a session timer.
- Automatic reconnect after an unexpected drop (3 tries: 2 s, 5 s, 10 s) with Reconnect now / Stop trying. Refusals and expired launch sessions are not retried.
- Disconnect button. Shortcuts: Ctrl+Alt+Shift+F fullscreen, Ctrl+Alt+Shift+D disconnect, Ctrl+Alt+Shift+C clipboard sync, Ctrl+Shift+V type clipboard, Esc closes menus. A Shortcuts menu lists them.
- Remembered window size, position and maximised state per device (pulled back onto a connected display).
- Quality presets (Low bandwidth, Balanced, Sharp), keyboard focus outlines, `aria-expanded` on menus, toolbar role.
- Pasted newlines and tabs are typed as Enter and Tab.

### Updates
- Help > Check for updates (and a button on the start window). With no feed (the default), it says so and does nothing else. See `docs/PACKAGING.md`, "Turning updates on".

### Internal
- New tests: `clipsync-unit`, `desktop-wiring-unit`, `polish-unit`, `desktop-renderer-smoke`.
- Version 0.1.0-rc.2.

## 0.1.0-rc.1

First release candidate (Rivet Console and Rivet Mesh server distribution).
