# MeshCentral 1.3.1 wire protocol notes for the Electron console

All file refs are relative to the MeshCentral repo root (the fork at v1.3.1, `package.json` version confirmed).
Source of truth is static reading only; nothing was run against a live server. See RISKS.md for unverified items.
Abbreviations: WS=webserver.js, MU=meshuser.js, MR=meshrelay.js, MC=agents/meshcore.js, AD=public/scripts/agent-desktop-0.0.2.js, AR=public/scripts/agent-redir-ws-0.1.1.js, DH=views/default.handlebars.

## 1. Overview

```
 Electron main process (Node ws)                MeshCentral server                    Agent on device
 ------------------------------                 ------------------                    ---------------
  control socket  --wss /control.ashx-->  [auth, JSON cmds, events]
        |  {action:'authcookie'}  ->  cookie, rcookie
        |  {action:'msg',type:'tunnel',  ------------------------------route-------->  dials back:
        |    value:'*/meshrelay.ashx?p=N&nodeid&id=T&rauth=rcookie'}                    wss /meshrelay.ashx?...&rauth
  tunnel socket   --wss /meshrelay.ashx?browser=1&p=N&nodeid&id=T&auth=cookie-->  [pair by id, 15 s timeout]
        |<-- text 'c' (or 'cr' if recording) ------------------------------------>
        |--- optional {type:'options',...} (text) ; then "N" (text) ------------->  agent picks module by N
        |<==== N=1 terminal bytes | N=2 KVM binary | N=5 files JSON+binary =====>
  clipboard: NOT on tunnel; {action:'msg',type:'getclip'|'setclip'} on the control socket
  audit: server emits relaylog events on pair/close; agent logs file ops via MeshServerLogEx
```

Renderer UI should talk to the main process over IPC; all sockets live in main (no Origin header, can set headers).

## 2. Recommended auth flow (Electron console)

1. Run sockets in the Electron main process. No `Origin` header passes `CheckWebServerOriginName` (WS:6842). A renderer WebSocket sends Origin and must match the server name/`domain.dns`/`domain.allowedorigin` (WS:7642-7646).
2. URL: `wss://mesh.example.com/control.ashx` (default domain; `/<domainid>/control.ashx` otherwise). Route at WS:7639. If domain `loginkey` is set, `?key=` is required (WS:7647). `?moreargs=1` plus a first frame `{"action":"urlargs","args":{...}}` keeps secrets out of the URL (WS:11150).
3. Server identity: pin the SHA-384 cert hash on first run (user confirms). `serverinfo.tlshash` (MU:666) arrives only after auth, so is not a first-trust source. Optional inner auth (`x-meshauth: *`, WS:9116) verifies the server before sending credentials but needs the hash known beforehand.
4. First login (interactive): header `x-meshauth: b64(user),b64(pass)[,b64(token)]` (WS:9491; client example meshctrl.js:1395). On `{"action":"close","cause":"noauth","msg":"tokenrequired",...}` prompt the user and reconnect with the token as third part (send `**email**`/`**sms**`/`**msg**` to trigger code delivery). Each 2FA attempt is a new socket.
5. Provision a login token: `{action:'createLoginToken',name,expire(minutes,0=never),responseid}` (MU:5439) returns `tokenUser` (`~t:...`) and `tokenPass` (shown once). Store in OS keychain (safeStorage). Never store the account password or the 80-byte LoginCookieEncryptionKey.
6. Later launches: `x-meshauth: b64(tokenUser),b64(tokenPass)`. Token logins skip 2FA (WS:1093-1100, 1120-1124); token resolution at WS:610-632. On failure delete token, redo step 4.
7. Tunnel credentials: on the live control socket send `{action:'authcookie'}`; reply `{cookie, rcookie}` (MU:6740-6747). `cookie` (60 min, bound to client IP and session) goes in `auth=` on the relay URL; `rcookie` (240 min) goes in `rauth=` inside the tunnel `value`. Request a fresh pair per tunnel or every 30 min, on the same connection that will use them. Query-string `auth=` decoding is at WS:9463; `checkAuthCookie` WS:11246.
8. Reconnect policy: treat close causes `banned`, `locked`, `noauth`, `expired`, `notools`, `invalidorigin` as terminal until user acts; reconnect only on network errors with backoff (bad creds count toward `maxinvalidlogin`, default 10 per 10 min per IP range).
9. Revoke: `{action:'loginTokens', remove:[tokenUser]}`.
10. Avoid: shared cookie key, replaying the `xid` browser session cookie, `?user=&pass=` in URLs.

Close frame format: `{"action":"close","cause":<c>,"msg":<m>}` then socket close. Causes: invalidorigin, noauth (nokey, noauth, noauth-1/2a/2b/2c/2d/4, tokenrequired, badargs, badtlscert, 2farequired), emailvalidation, notools, banned, locked, expired (WS:7643, 9298-9321, 9351, 9518-9521; meshctrl.js:2663-2690 shows a reference handler).

## 3. Control-channel messages (/control.ashx)

Framing: UTF-8 JSON text frames; `action` is a string of 3-32 chars (MU:710-714). Replies echo `responseid` where supplied, with exceptions below. Always send `responseid` plus a timeout: several failures are silent.

Server pushes after auth: `serverinfo` (MU:666; includes `tlshash`, `features2` bits, `consent`, `maxdeviceview`), `userinfo`, then live `event` frames. It does NOT push meshes/nodes; request them.
Keepalive: reply `pong` to server `ping`; client `{action:'ping'}` gets `pong` (MU:7201). Web UI pings every 29 s.

| Need | Request | Reply / note |
|---|---|---|
| Device groups | `{action:'meshes'}` (MU:7196) | `{action:'meshes',meshes:[...]}`; responseid NOT echoed, match by action/tag |
| Devices | `{action:'nodes',meshid?,skip?,limit?,filter?,responseid}` (MU:734) | `{action:'nodes',nodes:{<meshid>:[node]},...}`; paging only if `domain.maxdeviceview`. Online = `conn & 1`. `pwr` power state. |
| Tunnel cookies | `{action:'authcookie'}` | `{cookie,rcookie}` |
| Open tunnel | `{action:'msg',type:'tunnel',nodeid,usage:N,value:'*/meshrelay.ashx?p=N&nodeid=..&id=T&rauth=..',responseid}` (MU:1028-1124) | server validates URL nodeid == command nodeid, rights, rewrites sessionid/rights/consent/username/userid/remoteaddr/servertlshash/soptions, deletes nodeid, forwards to agent. Reply `{result:'OK'|'Unable to route'}` only if responseid sent. |
| Clipboard | `{action:'msg',type:'getclip'\|'setclip',nodeid,tag?,data?}` | see section 7 |
| Power | `{action:'poweraction',nodeids,actiontype}` (MU:3428) | immediate `result:'ok'` is not proof; needs RESETOFF |
| WoL | `{action:'wakedevices',nodeids}` | |
| Events | `{action:'events',nodeid?,limit?,filter?}` (MU:1127) | |
| Login tokens | `createLoginToken`, `loginTokens` | MU:5402-5467 |

Live events: `{action:'event',event:{...}}`. Console needs `nodeconnect` (live conn/pwr), `addnode`, `removenode`, `changenode`, `createmesh`, `meshchange`, `deletemesh`, `accountchange`. `event.nodeListChange == userinfo._id` means re-request `nodes`.

Rights constants (canonical MU:40-63): REMOTECONTROL 8, AGENTCONSOLE 0x10, WAKEDEVICE 0x40, REMOTEVIEWONLY 0x100, NOTERMINAL 0x200, NOFILES 0x400, NODESKTOP 0x10000, RESETOFF 0x40000, DEVICEDETAILS 0x100000, RELAY 0x200000, NOREGISTRY 0x400000, NOSOFTWARE 0x800000, ADMIN 0xFFFFFFFF. Site rights MU:69-81 (NOMESHCMD 0x80 blocks user/pass websocket logins with `notools`). Other copies of these constants (MR, meshdevicefile.js, meshdesktopmultiplex.js) are stale; use MU.

## 4. Relay handshake (/meshrelay.ashx)

- Route WS:7688 (copy on agent port WS:8165). Auth via `PerformWSRelayAuth` -> same precedence as control (auth cookie, x-meshauth, user/pass, session).
- Params: `id` (client-chosen random tunnel id, required), `p` (protocol), `nodeid`, `auth` (user cookie), `rauth` (agent side only), `browser=1` (tags recorded frames), optional `noping=1`, `slowrelay`.
- Order: open user socket (server holds it, 15 s timeout, MR:653-657) -> immediately send tunnel `msg` on control socket -> agent dials same `id` with `rauth` -> pairing requires at least one authenticated side and same user on both (MR:370-395); a third connection to an `id` in state 2 is dropped (MR:621-628).
- Server sends text frame `c` (or `cr` if recording) to both peers (MR:489, 564-565, 580).
- Client then sends: (a) optional text JSON `{...options,type:'options'}` (terminal: cols, rows, consent, protocol; desktop: tsid, consent, autolock; files: consent), (b) text frame with the protocol number as a decimal string (`"1"`,`"2"`,`"5"`,`"6"`) (AR:154-158; agent MC:3600-3617).
- Protocol numbers (MR:42-57): 1 terminal, 2 desktop, 4 registry, 5 files, 6 admin PowerShell, 8 user shell, 9 user PowerShell, 10 single-file HTTP download, 100/101 AMT, 200 messenger. URL `p` must equal the in-band number.
- In-band control channel: JSON text with `ctrlChannel:"102938"`: `ping`/`pong`, `rtt` (the Console sends `{ctrlChannel,type:"rtt",time}` every 10 s on desktop sessions and the agent echoes it back; the Console shows the difference as round trip), `console` (consent wait text), `metadata`, `close`, WebRTC offers (ignore; stay on websocket). Terminal resize: `{ctrlChannel:'102938',type:'termsize',cols,rows}` (meshctrl.js:2907). Filter these out of terminal output.
- Relay forwards frames verbatim with pause/resume flow control; it never parses them.

## 5. Wire formats

### Desktop (p=2)
Binary frames, big-endian `[cmd:u16][size:u16][payload]`, size includes 4 header bytes. Send one command per frame.
Inbound: trim to `size` (agent pads to 8 bytes); accumulate if size > buffer. Jumbo: `cmd==27 && size==8` -> real packet follows at offset 8 (24/32-bit length at bytes 4-7) (AR:226).
Agent -> client: 3 tile `[X:u16@4][Y:u16@6][JPEG/PNG/WebP @8]`; 7 screen size (W@4,H@6); 11 display list; 12 set display; 17 text msg; 18 key state; 65 alert; 82 display geometry (10 bytes each); 87 input lock; 88 cursor index (AD:238-317).
Client -> agent: 5 compression `00 05 00 0A type quality scale:u16 timer:u16` (type 1 JPEG,2 PNG,3 TIFF,4 WebP; scale 1024=100%); 8 pause `00 08 00 05 01`, unpause `...00` (AD:181, 187); 6 refresh `00 06 00 04`; 1 key `00 01 00 06 act vk` (act 0 down,1 up,3/4 extended); 85 unicode key `00 55 00 07 act u16`; 2 mouse `00 02 00 0A 00 flags X Y` (down L 0x02/R 0x08/M 0x20, up = x2, dblclick 0x88) and wheel `00 02 00 0C 00 00 X Y delta:u16`; 10 ctrl-alt-del `00 0A 00 04`; 11 get displays; 12 set display (65535 = all); 87 input lock (0/1/2 query).
After first cmd 7, send compression + unpause + lock query regardless of size match (do not copy the "ignore same size" guard; default assumed 960x701).

### Terminal (p=1,6,8,9)
Raw bytes both ways after the protocol number; interleaved ctrlChannel JSON must be filtered. Send options `{type:'options',cols,rows}` before the protocol string.

### Files (p=5)
Client JSON goes as binary frames (browser) and is accepted either way; agent replies are mostly binary-framed JSON. Discriminate: first byte `0x01` = download data block, otherwise JSON (also parse text frames). Handle both.
- `ls {action:'ls',reqid,path}` -> `{path,dir:[{n,t,s,d}],reqid}`; t 1 drive, 2 folder, 3 file; path `''` lists drives on Windows (MC:4151, 2483-2523). No owner/mode info.
- `mkdir`, `mkfile`, `rm {path,delfiles,rec}`, `rename {path,oldname,newname}`, `copy`/`move {scpath,dspath,names}` (files only), `zip`/`unzip`, `findfile`: no success/error replies. Verify with a follow-up `ls`.
- Download: `{action:'download',sub:'start',id,path}` -> agent `{sub:'start',id}` (or `sub:'cancel'` on failure) -> client `{sub:'startack',id,ack:N}` (default 8) -> agent binary blocks `[0x01000000|0x01000001 header][<=16380 bytes]` (last block flagged by bit 0, may be 0-length) -> client `{sub:'ack',id}` per block. Abort with `sub:'stop'` (agent ignores `cancel`). One download per tunnel. No offset/resume.
- Upload: `{action:'upload',reqid,path,name,size,append?}` -> `uploadstart` | `uploaderror` -> binary chunks (64 KB; if first byte is 0x00 or 0x7B prefix an extra 0x00) -> `uploadack` per chunk (8 in flight) -> `{action:'uploaddone',reqid}` (agent echoes) ; abort `uploadcancel`. Agent write errors send `uploaderror` without reqid: treat any as fatal (MC:3585-3597, 4284-4324).
- `uploadhash` resume check is unreliable (partial-file hash vs full local hash, case mismatch).
- HTTP alternative p=10: `GET/POST /devicefile.ashx?c=<cookie>&n=&m=&f=` (WS:4204-4246); no Range.

## 6. Permissions
Server enforces on tunnel `msg`: REMOTECONTROL or REMOTEVIEWONLY on the node; p=1 needs not NOTERMINAL, p=4 not NOREGISTRY, p=5/10 not NOFILES (MU:1062-1075; note the code maps p=6 to NOSOFTWARE and does not check NODESKTOP for p=2 there). Relay re-checks via `isProtocolAllowedByRights` (MR:73-80); agent re-checks rights and consent itself (MC:3623, 3740-3747, 3931-3938). View-only users get video but input is not forwarded (MC:3817-3820). Consent bitmask: 1 desktop notify, 2 terminal notify, 4 files notify, 8 desktop prompt, 0x10 terminal prompt, 0x20 files prompt, 0x40 desktop toolbar; agent holds the tunnel paused until the end user accepts, signalled by ctrl `console` message.

## 7. Clipboard
Control socket only (not tunnel, not KVM). Text only, string `data`.
- Get: `{action:'msg',type:'getclip',nodeid,tag}`; reply `{action:'msg',type:'getclip',nodeid,data,tag}` (MC:1701-1721). Empty clipboard = no reply. `tag==3` suppresses agent audit log.
- Set: `{action:'msg',type:'setclip',nodeid,data}`; needs REMOTECONTROL, not VIEWONLY; reply `{type:'setclip',success:true}`; no failure reply; agent drops sets while one is pending (MC:1722-1763). Serialize sets with a timeout.
- Kill switches `domain.clipboardget/clipboardset == false` drop silently (MU:1043-1044); advertised in `features2` bits 0x800/0x1000 (WS:3611-3612).
- Agent audit events 21 (get) and 22 (set) per call: 1 Hz polling is audit noise. Prefer change-event or manual sync.

## 8. Plugin, permissions and audit hooks
- Plugins enabled by `settings.plugins` (true or {enabled:true}) (meshcentral.js:1793-1795); folder `<datapath>/plugins/<name>/<name>.js` exporting `[name](handler)` (pluginHandler.js:28-66). Hooks via `callHook`: `server_startup` (meshcentral.js:2136), `hook_setupHttpHandlers` (WS:7581), `hook_userLoggedIn` (MU:702), `hook_agentCoreIsStable`, `hook_processAgentData`. User messages `{action:'plugin',plugin,...}` go to `serveraction` (MU:5120-5130) with no rights gate; plugin must check. Plugin endpoints: `pluginadmin.ashx?pin=` (WS:7711-7715) or custom routes in `hook_setupHttpHandlers`. Admin commands need `siteadmin == 0xFFFFFFFF`.
- Fork addition (not upstream): `registerPermissions`, `checkPluginPermission(user,plugin,perm,nodeId,meshId)` (pluginHandler.js:668-686, 833): node override, mesh override, global lists, default; full admin always passes.
- Audit: `DispatchEvent(ids,source,event)` (meshcentral.js:2518) stores to DB, syslog, live subscribers. Relay sessions auto-emit `relaylog` (start msgid 13/14/15/16/162, end 9/10/11/12/112 with bytesin/out; MR:593-603, 794-813). `uicustomevent` with `logmsg` stores a custom client event (MU:5139-5166). Custom events: set `domain`, `ids`, supply `msg` (UI table ends at msgid 164). The `events` command `filter` is a whitelist (agentlog, batchupload, changenode, manual, relaylog, removenode, runcommands). Retention default 20 days (db.js:31), deleted with node. Not tamper-evident.

## 9. Implications for the console

Reuse as-is:
- Auth: x-meshauth + login tokens, `authcookie`, tunnel `msg`, relay `c`/options/protocol handshake, KVM command set, terminal stream, files JSON, clipboard msgs, `relaylog` audit, existing rights model. `meshctrl.js` (connect 1362-1460, tunnels 2217-2260, 2855-2990) is a working reference client.

Build in the console:
- Reconnect/2FA state machine, cert pinning, keychain storage, per-request timeouts (silent failures), session/tunnel manager with cookie refresh.
- KVM renderer: reassembly/jumbo/trim, tile compositor with ordered draw, input mapping (VK table AD:331-402, unicode path, modifier release on screen-size change).
- Clipboard sync: change-driven, echo suppression, serialized sets, honor features2 bits; add own audit via `uicustomevent` or plugin.
- Drag-and-drop file transfer: MeshCentral does NOT support dropping files on the desktop view (DH:1878-1880 only handles script/.txt files); the desktop protocol has no file command. Design: on drop over the desktop view, open (or reuse) a separate p=5 tunnel to the same node (separate consent prompt if flag 0x20 set), then per file: walk local dirs, `mkdir` parents first (no reply; verify via `ls`), `mkfile` for zero-byte files, `upload` with 64 KB chunks via `fs.createReadStream`, 8 in flight, 0x00 escape rule, wait for echoed `uploaddone`, one file at a time per tunnel (more tunnels for parallelism). Progress = acked chunks x chunk size (agent reports none). Conflicts: `ls` target first and prompt before overwrite. No resume: restart from 0; optionally verify with `uploadhash` (check hex case). Downloads: one per tunnel, larger `ack` window (16-32), `sub:'stop'` to abort. Drop target path choice (default Desktop/Downloads) must be a console UI decision since the desktop channel has no cwd. Audit via agent msgids 44-52,105,164 plus a console `uicustomevent`.
- Permissions UX: derive enabled features from node rights bits and `features2`; hide terminal/files/desktop per NOTERMINAL/NOFILES/NODESKTOP; show consent-wait status from ctrl `console` messages.
