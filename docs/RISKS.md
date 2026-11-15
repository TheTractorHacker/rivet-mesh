# Risks and unverified items

## Protocol-stability risks
1. No public, versioned API: /control.ashx, /meshrelay.ashx and the KVM/files framing are internal protocols shared between the web UI, server and agent. They are documented only by source. Any MeshCentral or MeshAgent update can change them without notice.
2. Version drift: this analysis is pinned to server 1.3.1 (fork). Agents auto-update independently; a console must tolerate unknown cmd ids, extra JSON fields and new close causes. Pin tested server/agent versions and add a startup version check against `serverinfo`.
3. Fork divergence: the plugin-permissions subsystem is fork-only; rebasing onto upstream may break it. Stale duplicate MESHRIGHT constants exist in meshrelay.js, meshdevicefile.js, meshdesktopmultiplex.js.
4. The agent native code (KVM encoder, clipboard, drive enumeration, native write()) is not in this repo; behaviour is inferred from the web client and meshcore.js.
5. Many failures are silent (tunnel msg without responseid, mkdir/rm/rename/copy, setclip, clipboard kill-switches). Console needs timeouts and verify-by-listing.
6. Quirks copied from the web client may be bugs: wheel one's-complement encoding, cursor bound off-by-one, `cancel` vs `stop` in downloads, upload error without reqid, dead resume logic, p=7 vs p=8 Linux user shell, p=6 mapped to NOSOFTWARE.
7. Security: login tokens are revocable but the websocket guard against tokens creating tokens (`req.session.loginToken`, MU:5403/5440) is probably ineffective; shared LoginCookieEncryptionKey must never ship; relay does not verify the "agent" socket is the real agent (any same-user rauth holder); IP-bound cookies can break behind a proxy; audit events are not tamper-proof, expire after 20 days and are deleted with the node.
8. Self-signed TLS: cert pinning logic is the console's responsibility (meshctrl.js itself has a TODO that checkServerIdentity does not work).

## Unverified items (consolidated)
Auth
- Default-user branch (~WS:9588), websocket assignments of tokenUser/tokenName (~WS:9590-9594), checkCookieIp full semantics (~WS:11235-11244), behind-proxy behaviour of IP-bound authcookie.
- Whether a token websocket session closes on expiry/revoke mid-session (MU:435).
- Whether a token session can create more tokens (inferred, not run).
- Live server config (loginkey, allowlogintoken, logintokens restrictions, force2factor, tlsoffload, maxinvalidlogin) not read.
- WebAuthn via the control.ashx token slot not confirmed impossible.
- HTTP login pages (Duo, OAuth, SSPI, LDAP) not traced.
Control
- getsysinfo, getDeviceDetails, wakedevices, changedevice reply shapes not read.
- Some line numbers quoted from grep proximity (WS:7646-7667, 9341-9391, 9494-9500, 9603; AR ~70/~111/~250/~253).
- Origin handling for no-Origin clients was read later (WS:6842) and is confirmed.
Relay
- meshdesktopmultiplex.js handshake/permissions (used when desktopmultiplex enabled; it rejects viewer frames whose length != cmdsize).
- Exact behaviour at 15 s pairing timeout (close only?), p=7 vs 8 meaning, agent onTunnelControlData message list, terminal framing details from agent side.
Desktop
- Native KVM: tile sizes, jumbo threshold, 8-byte padding (comment-only evidence), when 11/12/14/18/82/88 are emitted spontaneously, view-only enforcement beyond MC:3817-3820, concatenated commands in one frame (SendEscKey), mouse button mapping on Linux/macOS, coordinates for all-displays/negative offsets, valid quality/scaling ranges, WebRTC path untraced.
- DH line numbers from grep may be off by a few lines.
Files
- How native write() serialises object replies (download start/cancel), hex case of getSHA384FileHash, whether sub:'cancel' handled elsewhere, WebRTC file framing, drive `dt` values and units, consent flag config, path length limits, SFTP variant (sshfilesrelay.ashx), recording behaviour on large transfers.
Clipboard
- Native clipboard/win-dispatcher/user-sessions modules (formats, real size cap, "valid for 60 seconds" Linux note), max websocket payload on control socket, config location of clipboardget/clipboardset, behaviour with no interactive user session.
Plugins/audit
- Caller of pluginHandler.deviceViewPanel; line of userIsInGroup (~pluginHandler.js:775); DB backend in use (data dir looks like NeDB, config.json not read); plugin startup order vs DB readiness; any rights gating for `plugin` action beyond session auth; other callers of RemoveAllEvents.
General
- Nothing was run against a live server or agent; all claims are static reading.

## Verified against a live 1.3.1 server (Phase 1 tests)
- `createLoginToken` success reply carries NO `responseid` (errors do). Client accepts either shape. (meshuser.js:5439+)
- `createLoginToken` and `loginTokens` are refused on sessions that themselves logged in with a login token (meshuser.js:5441). So the app cannot revoke its stored token from a silent token sign-in. Mitigation: tokens expire after 30 days by default; users can also revoke in the web UI.
- `loginTokens` reply also has no `responseid`; matched by action.
- Self-signed server certs: client probes the cert, refuses until the user confirms the SHA-384 fingerprint (trust on first use), then enforces the pin.

## Rivet integration recon (unverified items)
- RivetMSP `agent/rmm_agent_device.php` and `asset_details.php` were only grep-sampled; line parity with RivetIT is unconfirmed.
- Exact `EndpointAccessPolicy` rules (RivetIT) and the MSP equivalent were not read; MSP mapping is assumed to mirror RivetIT.
- Mesh viewmodes 11/12/13 and the login-token cookie are documented as verified against the URL scheme, not a live server.
- Core has no known plugin callback endpoint; the session-check endpoint (step 5) is assumed new work.
- Whether `recordRemoteSession` writes the `meshcentral:session:<id>` marker identically in both editions is unchecked.
- Migration numbering: 0049 is next by CoreMigrations (0045 absent); unpushed branches not checked. README version (0.21.0) and rc.x docs disagree.
- PHP not installed here: no Core tests, lint or PHPStan were run.
- No user-group concept found in either edition; "named group" must map to a role (`user_roles`) or a new setting.
- No per-client remote policy table exists; `rmm_client_remote_policy` is a proposal.
- rivetpanel: `docs/panel/PANEL_API.md` and `docs/security/*` unread; panel `device_id`/`install_id` are per-profile, not per-machine.
- Real deployments may use the shared `rivetit-support` Mesh account; `{username}` needs per-technician Mesh users.
- MeshCentral Apache-2.0 vs GPL-3.0 plugin licensing, and `THIRD_PARTY_NOTICES.md`, not checked.
- 'rivetitops.com - Core Edition' naming appears in none of the repos.
- RivetMSP is a live fork with a lagging DB version and Core rc.55; divergence in remote handlers unchecked.
