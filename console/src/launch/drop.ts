// Drag-and-drop of OS files onto a desktop window: which Mesh client, which folder, whether it is allowed, and what the technician sees.
// Pure logic with injected dependencies so tests can prove the choices without Electron. Wired in main.ts.
//
// Client rule (the reason this file exists): a launch session's window carries ITS OWN MeshClient and the drop uses exactly that
// client. A launch session with direct mode off has NO global client, so "fall back to the global client" would silently do nothing.
// There is no fallback: no client, no session, or a policy refusal each produce a visible message, never silence.
import type { MeshClient } from '../mesh';
import { sanitiseText } from './redeem';
import { FILES_DISABLED_MESSAGE, launchSessionMayTransferFiles, SessionLike } from './capabilities';

export interface DropSessionInfo extends SessionLike { os: string }
export interface XferQueueLike { on(ev: 'update', f: (j: any) => void): unknown; off(ev: 'update', f: (j: any) => void): unknown; cancel(id: number): void; list?(): any[] }
export type DropOutcome = { ok: true; queue: XferQueueLike; ids: number[]; /** Where on the device the files land (shown to the technician). */ dest?: string } | { ok: false; message: string };

export interface DropDeps {
  /** The launch session this client belongs to, if any (direct-mode clients are not launch sessions). */
  sessionOf(client: MeshClient): DropSessionInfo | undefined;
  /** Direct mode only: the OS of a device in the signed-in technician's own list. */
  directOs(nodeid: string): string | undefined;
  /** Queue the upload on THIS client. */
  upload(client: MeshClient, nodeid: string, paths: string[], remoteDir: string): Promise<{ queue: XferQueueLike; ids: number[] }>;
  dropDir(os: string): string;
  log(msg: string): void;
}

/** Where dropped files land (Public Desktop is visible to every Windows user). */
export function dropDir(os: string): string { return /windows/i.test(os) ? 'C:\\Users\\Public\\Desktop' : '/tmp/rivet-transfers'; }

let inflightCount = 0;
/** Drops anywhere that are still being enumerated (they have no jobs yet). */
export const dropsInFlight = () => inflightCount;
const inflight = new WeakMap<MeshClient, Set<Promise<unknown>>>();
/** Resolves when every drop on this client has finished enumerating and queued its jobs (a session must not end before that). */
export async function whenDropsQueued(client: MeshClient): Promise<void> {
  const s = inflight.get(client); if (!s) return;
  while (s.size) await Promise.allSettled([...s]);
}

function userMessage(e: unknown): string {
  const m = sanitiseText((e as { message?: unknown })?.message, 200);
  return m ? `Could not send the files: ${m}` : 'Could not send the files.';
}

export function handleDesktopDrop(deps: DropDeps, info: { nodeid: string; paths: string[]; client: MeshClient | null }): Promise<DropOutcome> {
  const run = async (): Promise<DropOutcome> => {
    const c = info.client;
    if (!c) { deps.log('drop: no session client'); return { ok: false, message: 'This session is not connected. Launch again from Rivet.' }; }
    const s = deps.sessionOf(c);
    let os: string | undefined;
    if (s) {
      if (!launchSessionMayTransferFiles(s)) { deps.log(`drop: refused by session policy (kind=${s.kind})`); return { ok: false, message: FILES_DISABLED_MESSAGE }; }
      os = s.os;
    } else os = deps.directOs(info.nodeid);
    if (os === undefined) { deps.log('drop: unknown device'); return { ok: false, message: 'The device is not known to this session.' }; }
    try {
      const dest = deps.dropDir(os);
      const r = await deps.upload(c, info.nodeid, info.paths, dest);
      return { ok: true, queue: r.queue, ids: r.ids, dest };
    } catch (e) { deps.log('drop: upload could not start'); return { ok: false, message: userMessage(e) }; }
  };
  const c = info.client;
  const p = run();
  if (c) { let set = inflight.get(c); if (!set) inflight.set(c, set = new Set()); set.add(p); inflightCount++; p.finally(() => { set!.delete(p); inflightCount--; }).catch(() => { /* never rejects */ }); }
  return p;
}
