# Changelog

## Unreleased

Feature-parity pass against MeshCentral's own web session UI. The full comparison, with what was skipped and why, is `docs/FEATURE-PARITY.md`. All of it is Windows-unverified (built and tested on Linux). Contract v1.2, `capabilities` booleans and the policy gates are unchanged.

### Remote desktop
- Special keys menu: 22 chords (Alt+Tab, Alt+F4, Alt+Esc, Ctrl+Shift+Esc, Ctrl+Esc, Windows key, Win+D/E/L/M/R/X/Tab/arrows, Esc, Print Screen, Alt+Print Screen, Menu key, Shift+F10) plus Ctrl+Alt+Del. Same chord order and key actions as MeshCentral's own list. Refused while view only.
- Screenshot button: saves the remote screen as a PNG through the native save dialog. Nothing about the image or the path is logged.
- Type text box (up to 2000 characters) types text on the device as keystrokes, without the clipboard.
- Zoom: scale to fit, 50, 75, 100, 125, 150 and 200 percent (scrolls when larger than the window). Swap mouse buttons and reverse mouse wheel options.
- Quality preset, quality, remote scale, frame rate, encoding, zoom and the mouse options are now remembered per device (display choices only; capped at 50 devices).
- Display selector shows each display's resolution when the agent reports it.
- Connection details panel: remote screen size, shown size, frame rate, bitrate (5 s average), data received, round trip, encoding settings, connected time. Round trip (measured every 10 s through the relay, like the web UI) also shows next to the session timer.
- A "View only" badge while input is off; Ctrl+Alt+Del, Special keys and Type text are disabled with it.
- When a session ends the overlay shows a one-line summary: duration, data received, files sent or failed, reconnects. Counts only.

### Terminal
- Toolbar: Copy, Paste, Select all, Clear (local scrollback only), A- / A+ font size. Ctrl+Plus, Ctrl+Minus, Ctrl+0, Ctrl+Shift+A, Ctrl+Shift+K. Font size is remembered.

### Chat
- Unread count in the window title while the window is in the background; a "New messages below" button when a message arrives while scrolled up.

### Files
- Ctrl+A selects everything in the active pane, Esc clears the selection. (Dragging between panes, the transfer queue with Cancel and Retry, conflict prompts, and confirm dialogs for rename and delete already existed.)

### Tests
- New `test/features-unit.js` (27 checks) and `test/renderer-extras-smoke.js` (19 checks); `test/desktop-renderer-smoke.js` grew from 29 to 52 checks.

## 0.1.0-rc.3

Clipboard smoothness release (Windows-unverified until the checklist H1-H13 in `docs/TESTING.md` is run).

### Clipboard (smoother copy and paste with a Windows device; Windows-unverified)
- The local clipboard is watched (every 0.4 s, only while the window is focused, sync is on and the device is connected; your own clipboard only, nothing is logged) and a change is sent to the device in the background (newest text only, one push at a time). Ctrl+V then finds the device already holding the text and goes through at once; it only waits (at most 2.5 s) when a send is still running.
- Copying on the device (Ctrl+C, Ctrl+X, Ctrl+Insert) is fetched with retries at 0.25, 0.7 and 1.5 s until the text is new, instead of one try at 0.45 s.
- An unanswered getclip (empty device clipboard) can no longer delay a paste; automatic fetches give up after 3 s.
- Your newest local copy is never overwritten by a fetch, and leaving the window never replaces a copy that was not sent yet.
- A failed send is not forgotten and not hammered (same text retried by the watcher after 5 s; a paste retries at once). The toolbar shows syncing, sent, received, or "problem: <reason>" and recovers on its own on the next success. Timers are cleared on blur, disconnect, switching sync off and closing.
- The cmd-window flash on the device is still the agent's own behaviour; `docs/CLIPBOARD.md` now records exactly where it comes from, why a server-side patch was not shipped and what to try. New tests: `clipsync-smooth-unit`.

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
