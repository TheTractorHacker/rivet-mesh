# Proposal for Core: optional `capabilities` in the redeem response

Status: proposal from the console side, against contract v1.2 (`rivet-console-contract.md`, section 2.3). The contract file itself is unchanged; this text is what we ask Core to agree to and, if agreed, merge into 2.3 as v1.3. The console side is already built and tested. Nothing in it changes behaviour for a Core that does not send the field.

## The problem

A one-click `desktop` launch is supposed to feel like Splashtop: copy and paste text both ways, drag and drop files onto the remote desktop. Text clipboard travels on the Mesh desktop channel, so it is covered by the desktop authorisation. **Dropping a file uploads through the Mesh *files* channel.** Core's redeem gate does not check that channel for `kind=desktop`: Core checks the `remote.manage` right and the `remote_tools` switch only for the other kinds. The console never widens what Core authorised, so today it cannot know whether file transfer on a desktop launch is allowed.

## The field

An optional top-level object in the 200 response of `POST /api/v1/endpoint_console/redeem`:

```json
"capabilities": { "clipboard": true, "files": true }
```

| key | type | meaning when `true` | meaning when `false` |
|---|---|---|---|
| `files` | boolean | The technician may drag and drop files from their PC onto this `desktop` session's window; they are uploaded (never downloaded) to `C:\Users\Public\Desktop` on Windows and `/tmp/rivet-transfers` elsewhere, through the Mesh files channel, and each one is reported as `file_upload`. | Drop is refused in the window with "File transfer is not enabled for this session". |
| `clipboard` | boolean | Manual "send/get clipboard" and "sync on window focus" are offered (text only, 256K characters). | The Clipboard menu is hidden and the main process refuses the calls. |

Core should set `files` to `true` only when it would also allow the same technician a `files` launch for that device: `remote.manage` holds and the `remote_tools` switch is on. Core stays the only authority; the console never reads the technician's Mesh rights to decide this.

## Defaults when the key or the whole object is absent (what the console does today)

| kind | clipboard | file drop |
|---|---|---|
| `desktop` | **on** (clipboard is part of the desktop channel) | **off**, with the visible message "File transfer is not enabled for this session" |
| `files` | not applicable | the file manager window is the authorised feature; no field needed |
| `terminal`, `terminal-ps` | no clipboard-sync or drop surface exists | none |

So with no change at all on Core's side, a desktop launch is fully usable except for file drop. This is the fail-closed default. **Core may also send `"clipboard": false`** to turn clipboard sync off for a customer or group that wants that.

## Validation (console side, implemented)

- `capabilities` may be absent or `null` (both mean "not said"). Otherwise it must be a JSON object.
- `clipboard` and `files`, when present, must be booleans. A wrong type makes the console refuse the **whole** redeem response (the same rule as every other field: wrong types are refused, not guessed). That burns the one-time code, so **Core must only ever send booleans** for `clipboard` and `files` (JSON `true`/`false`; never strings such as `"true"`, numbers or `null` inside the object) and must validate this before it mints the response. The strictness is deliberate and stays (fail closed). The technician sees "Rivet sent an invalid session description; ask your administrator to update Rivet."; the console log records the field name (for example `capabilities.files`), never the value.
- Unknown keys inside `capabilities` are ignored, so Core can add keys later without breaking old consoles. Unknown keys are never interpreted as granting anything.
- Keys are only honoured for the kinds in the table; `files: true` on a `terminal` launch does nothing.

## Backward and forward compatibility

- Old Core, new console: field absent, defaults above. No error.
- New Core, old console (before this change): the console ignores unknown top-level fields (contract 2.3), so `capabilities` is ignored and nothing is widened or broken. Old consoles upload on drop without asking (the previous behaviour); to avoid that, set `min_console_version` to the first version that carries this change once Core sends `files: true`.
- No new route, no new Core setting is strictly required. Suggested Core settings if Core wants them: `console_allow_desktop_file_drop` (default off) and `console_allow_desktop_clipboard` (default on), mapped onto the two keys above.

## Audit

Unchanged. Drop uploads produce `file_upload` events (`path` only when `report.paths` is true, the remote path only, never the local one), clipboard sync produces `clipboard_sync_on` / `clipboard_sync_off`, never the text. The authoritative record remains Mesh's relay and agent log.

## Question for Core

1. Do you agree to emit `capabilities.files` (and optionally `capabilities.clipboard`) as above, with `files` tied to `remote.manage` plus `remote_tools`? If Core would rather not send anything, the console stays on the safe default (no file drop on desktop launches) and nothing else changes.
