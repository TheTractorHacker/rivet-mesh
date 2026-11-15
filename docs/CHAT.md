# Chat (MeshCentral Messenger) - wire protocol and what the end user sees

Source: `~/meshcentral-fork` (MeshCentral 1.3.1). Implementation: `console/src/chat/*`, `console/renderer/chat/*`.
Tests: `console/test/chat-session.js` (protocol), `console/test/chat-electron.js` (window, IPC, hardening).

## 1. Key finding: there is no chat client in the agent

The agent never shows a chat window of its own. "Chat with a device" works like this: the server tells the agent to
**open a URL in the logged-in user's default web browser**, and that URL is the server's own web page `/messenger`
(`views/messenger.handlebars`). The end user therefore chats inside a browser tab; the technician (web UI or this console)
is the other end of a relay. Nothing about this is specific to the web UI: the technician side can be any client that speaks
the same relay protocol, which is what `ChatSession` does.

## 2. End-to-end flow

1. Technician control socket sends `{action:'meshmessenger', nodeid}` (no `userid`)  - `meshuser.js:2174`, `2219-2233`.
   Server checks the device right `MESHRIGHT_CHATNOTIFY` (16384, "Chat / Notify", `meshuser.js:54`, `2223`), builds
   `https://<server name>:<port>/messenger?id=meshmessenger/<enc nodeid>/<enc userid>` (`meshuser.js:2229`; `<enc>` is `encodeURIComponent`,
   so the id has 7 `/`-separated parts once decoded: `meshmessenger`,`node`,`<domain>`,`<hash>`,`user`,`<domain>`,`<name>`)
   and routes `{action:'openUrl', url}` to the agent (`meshuser.js:2232`).
   `userid` in the id is the server's own `user._id` of the technician session, e.g. `user//testadmin`.
2. Agent receives `openUrl` (`agents/meshcore.js:2125-2129`; the `msg`/`type:'openUrl'` form is `meshcore.js:1695-1699`) and calls
   `openUserDesktopUrl(url)` (`meshcore.js:4757`). Only `http://` and `https://` are accepted. The agent answers
   `{action:'openUrl', success}`; the server ignores it (`meshagent.js:1408`), so the technician never learns whether a browser opened.
3. End user's browser loads `/messenger?id=...` (`webserver.js:4029-4078`; no login needed for `node` ids, only user-to-user chats require login, `4045-4054`).
   The page opens `wss://host/meshrelay.ashx?id=<id>` **without authentication** (`messenger.handlebars:752-760`).
4. Technician opens the same relay id **with** authentication: `wss://host/meshrelay.ashx?id=<id>&auth=<cookie>` where `<cookie>` is from
   the control-socket `authcookie` request (same cookie the other tunnels use, `MeshClient.authCookie()`). No `nodeid`, `p=` or `rauth` needed.
5. Relay (`meshrelay.js`): ids beginning `meshmessenger/` are exempt from the "must be authenticated" drop (`:190`), forced to protocol 200 (`:207`,
   `PROTOCOL_MESSENGER = 200` in `meshuser.js:89`), and validated for shape: needs 7 parts and at least one side `user` (`:338-341`).
   The relay holds the first connection **for 15 s** and drops it if no peer arrives (`:656`); at least one side must be authenticated (`:361-368`),
   so two anonymous clients are never paired. User-id matching between the id and the logged-in user is a `TODO` in the server (`:343-345`): any
   `user/...` text is accepted. When the second socket arrives the server sends the **text** frame `c` (or `cr` if the server records chat, `:444`, session
   recording protocol 200) to both sides and from then on forwards frames verbatim.
6. If the server has Firebase push configured and the technician has `CHATNOTIFY`, an unpaired technician socket is not time-limited (`:635-652`)
   and the server stores messages for the absent peer (`pushStoredMessages`, `:304`). Not used by us; our test server has no Firebase.

Modes (`ChatOptions.mode`):
- **auto (default)** = **url** mode. Official mode is never chosen implicitly, even when the user id is known.
- **url**: picks the id itself with a random 96-bit user part (`user//<24 hex>`), and sends `{action:'msg', type:'openUrl', nodeid, url:'<server base>/messenger?id=<id>'}`.
  Needs the Remote Control right (not view-only), not Chat/Notify.
- **official** (only when explicitly requested; needs `userid`, which `MeshClient` learns from the server's `userinfo` message): sends
  `{action:'meshmessenger', nodeid}`, id = `meshmessenger/<enc nodeid>/<enc userid>`. Honors the Chat/Notify right.

Security trade-off: the end-user side of the relay joins WITHOUT authentication, and `meshrelay.js` has a server-side
`TODO: Need to make sure that one of the two sides is the correct user`, i.e. the technician is not bound to the relay id. The official id is
predictable (node id + technician user id), so anyone who knows both can connect first as the "user" and read or impersonate the end user.
The random id of url mode removes that. The cost of url mode is that it needs Remote Control instead of Chat/Notify and that the URL is opened as
a link on the device. Use official mode only on trusted networks or when the Chat/Notify right model is required.

Domains: relay and messenger URLs are built from the server URL's path prefix (`https://host/<domain>` gives `/<domain>/meshrelay.ashx` and
`/<domain>/messenger`); the default domain has no prefix.

## 3. Frames after pairing (all TEXT JSON; unlike agent tunnels, no binary frames)

Defined by `messenger.handlebars` `processMessage` (`:410-440`) and the senders (`:263-264`, `:813-823`):

| frame | direction | meaning |
|---|---|---|
| `{"action":"chat","msg":"<text>"}` | both | one chat message (`:264`, `:432`). The web page sends no length limit; we cap at 8000 chars. |
| `{"action":"outtext","value":true\|false}` | both | typing indicator: sent when the input becomes non-empty/empty (`:813-823`, `:433`). Cleared on receiving a `chat`. |
| `{"ctrlChannel":"102938","type":"ping"\|"pong"}` | relay -> both | keepalive, answer ping with pong (`meshrelay.js:317-325`, only if the server has `agentping`/`agentpong`). |
| `{"ctrlChannel":"102938","type":"image","image":"data:..."}` | relay -> peer | technician avatar for the end-user page (`meshrelay.js:313-318`). Ignored by the console. |
| `{"action":"random"\|"webRtcSdp"\|"webRtcIce"\|"rtcSwitch"\|"videoStop"\|"file*"}` | page extras | WebRTC upgrade, camera/mic and file transfer between the two *web pages*. Ignored: `ChatSession` never sends `random`, so the page never starts WebRTC and everything stays on the relay websocket. |

End of chat: either side closing its websocket. The other side sees the socket close; there is no "bye" frame. After a close the end-user
page shows "Connection closed" and does not reconnect, so a new chat needs a new `meshmessenger` request (new browser tab).

## 4. What the end user sees (and what is not possible)

| OS | Mechanism (`openUserDesktopUrl`, `meshcore.js:4757-4800`) | End user sees |
|---|---|---|
| Windows | scheduled task `MeshChatTask` runs `cmd /C START <url>` as the console-session user | a new tab in their default web browser showing the Messenger page |
| Linux | `gio open <url>` (or `xdg-open`) as the console user with that user's `DISPLAY`/`DBUS`/`WAYLAND_DISPLAY` | same, if a graphical session and a default browser exist |
| macOS | `open <url>` as the console user | same, in the default browser |

Not possible / caveats:
- **No native chat window or tray balloon** from the agent (the agent's `toast`/`messagebox`/`alertbox` are one-way notices, not chat).
- **Nobody logged in** (login screen, headless server): nothing opens (Windows: no console user; Linux: no session env). The technician sees only
  "waiting"; `success:false` is never relayed back. `ChatSession` ends with reason `no-user` after `waitMs` (default 5 min).
- Each request opens **another browser tab**. `askAgain()` therefore exists as an explicit button, never automatic.
- The page must be reachable from the endpoint: its URL uses the server's configured name/port (official mode) or the console's server URL (url mode).
  Not supported by the server in LAN-only mode (`meshuser.js:2217`).
- The end user could close or navigate away at any time; there is no way to force the window to stay open, and typing is only ever visible while connected.
- If the server records sessions, chat text is recorded server-side (`meshrelay.js:444`).

## 5. Timing quirk handled by `ChatSession`

The server holds an unpaired relay 15 s and then only sends a close frame while its read side is paused, so the client socket would sit in
CLOSING for ~30 s. `ChatSession` terminates its socket 16 s after opening (while waiting) and re-joins after 300 ms, without re-asking the device,
until the end user arrives or `waitMs` expires. If the end user arrives first, the server holds *their* socket for 15 s, which our next join pairs with.

## 6. Console API

`ChatSession(client, nodeid, {userid?, mode?:'auto'|'official'|'url', waitMs?, techName?, deviceName?})`
- `open()` -> resolves when the relay accepted us (state `waiting`); can be called again after `ended` (history kept, `reopen`).
- `send(text)` -> `ChatMessage|null`; `setTyping(bool)`; `askAgain()`; `close()`; `history[]` (in memory); `peerTyping`.
- events: `state {state,detail}` (`idle|connecting|waiting|connected|ended`), `message {seq,from:'tech'|'user'|'system',text,ts}`, `typing(bool)`,
  `ended {reason:'peer-closed'|'local'|'no-user'|'network'|'failed', message}`.
- `exportTranscript(session)` -> plain text (header, one line per message `[YYYY-MM-DD HH:MM:SS] Name> text`, multi-line continued with 4 spaces).
- `openChatWindow(device, opts)` / `registerChat(ipcMain, getClient, {onEnded})`; IPC channels are listed in `src/chat/index.ts`.
