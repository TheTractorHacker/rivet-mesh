// What a LAUNCH session may do beyond the window kind Core authorised. ONE place decides this (the console never widens a right).
//
// Contract v1.2 authorises a launch by `kind`. A `desktop` launch was authorised for the remote desktop only. Clipboard text travels on
// the desktop's own Mesh control channel, so it is part of that. Drag-and-drop file transfer uses the Mesh FILES channel, which Core's
// redeem gate does not check for kind=desktop (it checks remote.manage and the remote_tools switch only for the other kinds). So:
//
//   - clipboard: allowed unless Core says `capabilities.clipboard === false`
//   - file drop on a desktop window: allowed ONLY when Core says `capabilities.files === true`; absent means off, with a visible message
//   - kind 'files': the file manager window IS the authorised feature; it needs no extra field
//   - terminals: no clipboard-sync or drop surface exists, so both are off (nothing to widen)
//
// The optional redeem field is proposed in docs/design/contract-proposal-capabilities.md. Direct mode (the technician's own sign-in)
// is not a launch session and is not governed by this file: Mesh enforces that account's rights itself.
import type { LaunchKind } from './redeem';

/** The optional, validated `capabilities` object from the redeem response. A missing key means "Core did not say". */
export interface Capabilities { clipboard?: boolean; files?: boolean }
/** What the console will actually offer, after applying the defaults for the kind. */
export interface EffectiveCapabilities { clipboard: boolean; files: boolean }

export const FILES_DISABLED_MESSAGE = 'File transfer is not enabled for this session';
export const CLIPBOARD_DISABLED_MESSAGE = 'Clipboard sync is not enabled for this session';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Strictly validate `capabilities`. undefined or null = not provided. Otherwise it must be an object whose known keys
 * (`clipboard`, `files`) are booleans; unknown keys are ignored (forward compatible). Anything else is refused (fail closed).
 */
export function parseCapabilities(v: unknown): { ok: true; value: Capabilities | undefined } | { ok: false; field: string } {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (!isObj(v)) return { ok: false, field: 'capabilities' };
  const out: Capabilities = {};
  for (const k of ['clipboard', 'files'] as const) {
    if (!Object.prototype.hasOwnProperty.call(v, k) || v[k] === undefined) continue;
    if (typeof v[k] !== 'boolean') return { ok: false, field: `capabilities.${k}` }; // the field NAME only, never the value
    out[k] = v[k] as boolean;
  }
  return { ok: true, value: out };
}

/** Defaults per kind (see the header). Pure function of (kind, what Core said). */
export function effectiveCapabilities(kind: string, caps?: Capabilities): EffectiveCapabilities {
  if (kind === 'desktop') return { clipboard: caps?.clipboard !== false, files: caps?.files === true };
  if (kind === 'files') return { clipboard: false, files: true };
  return { clipboard: false, files: false };
}

export interface SessionLike { kind: string; caps?: Capabilities }
/** THE policy switch for drag-and-drop uploads onto a launch session's desktop window. */
export function launchSessionMayTransferFiles(s: SessionLike): boolean { return effectiveCapabilities(s.kind, s.caps).files; }
/** Clipboard sync (manual buttons and sync-on-focus) for a launch session's desktop window. */
export function launchSessionMayUseClipboard(s: SessionLike): boolean { return effectiveCapabilities(s.kind, s.caps).clipboard; }
