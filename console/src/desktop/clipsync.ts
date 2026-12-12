import { createHash } from 'crypto';
import type { ClipResult } from './clipboard';
import { CLIP_MAX_CHARS } from './clipboard';

/**
 * Automatic two-way clipboard sync for one remote desktop window. Pure logic with injected I/O so it can be tested without Electron.
 *
 * Design (see docs/CLIPBOARD.md):
 *  - Every call to the DEVICE has a cost: each getclip/setclip is an agent audit event, and on a Windows agent that runs as a service
 *    each setclip (and, in some builds, getclip) makes the agent start a helper process in the user's session. So the device is never
 *    polled. The LOCAL clipboard is free to read, so it is watched (cheap poll, only while the window is focused, sync is on and the
 *    device is connected) and a change is pushed to the device in the background, so the device already holds it when Ctrl+V is pressed.
 *    Device calls happen only on these triggers:
 *      local clipboard changed (poll, trailing debounce, newest text only, one push in flight) -> push
 *      focus gained       -> push the local clipboard if it changed since the last sync       (debounced)
 *      Ctrl+V on device   -> returns at once when the device already holds the text; otherwise push, bounded wait   (beforePaste)
 *      Ctrl+C / Ctrl+X    -> pull the device clipboard, retried with backoff until it differs from the synced text   (copyKey)
 *      focus lost         -> pull the device clipboard, but only if the user did something on the device since the last pull (debounced)
 *  - Loop guard: `synced` holds a SHA-256 of the last text both sides are believed to hold. Text we write locally, and text we
 *    send, set it. A push or pull of text whose hash equals `synced` is skipped, so a set never echoes back as a get and vice versa.
 *    The text itself is never stored beyond the call, never logged and never put in an event.
 *  - A pull never overwrites a local clipboard that changed since the trigger (the technician's newest copy wins), nor while a push ran.
 *  - Pushes and pulls run on separate chains: a slow or unanswered getclip (an empty device clipboard is never answered) cannot delay a paste.
 *  - Every promise is caught here; timers are cleared on blur, disable, reset and dispose.
 *  - Size cap CLIP_MAX_CHARS both ways. View-only: nothing is pushed (the agent would drop it silently). Pulls stay allowed.
 */
export interface ClipSyncEvent {
  dir: 'send' | 'get'; ok: boolean; chars?: number; error?: string; auto: boolean;
  /** 'start': a device call began (toolbar shows "syncing"). 'skip': it ended with nothing to report (toolbar returns to its last note). Absent: finished (ok or failed). */
  phase?: 'start' | 'skip';
  /** A few words for the toolbar when a call failed. Never contains clipboard text. */
  short?: string;
}
export interface ClipSyncDeps {
  readLocal(): string | Promise<string>;
  writeLocal(text: string): void | Promise<void>;
  remote: { get(timeoutMs?: number): Promise<ClipResult>; set(text: string): Promise<ClipResult> };
  /** Status only. Never carries clipboard text. */
  emit(ev: ClipSyncEvent): void;
  /** False while the window is view-only (or the technician lacks control rights). */
  canSet(): boolean;
}
export interface ClipSyncTiming {
  debounceMs: number;          // focus / blur debounce
  copyRetryMs: number[];       // pull attempts after a copy key, as offsets from the key press
  pasteWaitMs: number;         // longest wait in beforePaste when the device does not hold the text yet
  pollMs: number;              // local clipboard watch interval
  pushDebounceMs: number;      // a local change must be stable this long before it is pushed (trailing)
  failBackoffMs: number;       // after a failed automatic push of a text, that same text is not retried by the watcher for this long
  autoGetTimeoutMs: number;    // automatic pulls give up sooner than the 8 s default (an empty device clipboard is never answered)
}
export const DEFAULT_TIMING: ClipSyncTiming = { debounceMs: 150, copyRetryMs: [250, 700, 1500], pasteWaitMs: 2500, pollMs: 400, pushDebounceMs: 250, failBackoffMs: 5000, autoGetTimeoutMs: 3000 };

export const hashText = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const EMPTY = hashText('');
type PullResult = 'wrote' | 'same' | 'none' | 'blocked' | 'bad';

export class ClipSync {
  enabled = false;
  private synced: string | null = null;
  private rejected: string | null = null;      // hash of an oversize text already reported (report once, not on every focus)
  private failedHash: string | null = null;    // last automatic push that failed, and until when the watcher leaves it alone
  private failedUntil = 0;
  private activity = false;                    // the technician used the device since the last pull
  private pushChain: Promise<unknown> = Promise.resolve();
  private pullChain: Promise<unknown> = Promise.resolve();
  private pushPending = 0;                     // pushes queued or running
  private pullPending = 0;
  private pushGen = 0;                         // bumps whenever a push starts or ends: a pull that overlapped one discards its result
  private focusT: NodeJS.Timeout | null = null;
  private blurT: NodeJS.Timeout | null = null;
  private copyT: NodeJS.Timeout | null = null;
  private copyGen = 0;
  private pushT: NodeJS.Timeout | null = null;
  private pushCand: string | null = null;
  private pollT: NodeJS.Timeout | null = null;
  private waits = new Set<NodeJS.Timeout>();
  private focused = false;
  private connected = true;
  private disposed = false;
  private t: ClipSyncTiming;

  constructor(private d: ClipSyncDeps, timing: Partial<ClipSyncTiming> = {}) { this.t = { ...DEFAULT_TIMING, ...timing }; }

  /** The text both sides hold is unknown again (new connection, reconnect). The next focus will push. */
  reset(): void { this.synced = null; this.rejected = null; this.failedHash = null; this.activity = false; this.clearTimers(); this.watch(); }

  setEnabled(on: boolean): void { this.enabled = on; if (!on) this.clearTimers(); this.watch(); }
  /** The device connection came up or went away. Going down clears everything scheduled; coming up forgets what the device held. */
  setConnected(on: boolean): void { if (on === this.connected) return; this.connected = on; if (on) this.reset(); else this.clearTimers(); this.watch(); }

  private clearTimers(): void {
    for (const k of ['focusT', 'blurT', 'copyT', 'pushT'] as const) { const x = this[k]; if (x) { clearTimeout(x); this[k] = null; } }
    this.copyGen++; this.pushCand = null;
    for (const w of this.waits) clearTimeout(w); this.waits.clear();
  }
  dispose(): void { this.disposed = true; this.clearTimers(); this.stopPoll(); }

  // ---- local clipboard watch ---------------------------------------------------------------------------------------
  private stopPoll(): void { if (this.pollT) { clearInterval(this.pollT); this.pollT = null; } }
  /** The watcher runs exactly while the window is focused, sync is on and the device is connected. */
  private watch(): void {
    const on = this.enabled && this.focused && this.connected && !this.disposed;
    if (!on) { this.stopPoll(); if (this.pushT) { clearTimeout(this.pushT); this.pushT = null; this.pushCand = null; } return; }
    if (this.pollT) return;
    this.pollT = setInterval(() => { void this.tick().catch(() => {}); }, this.t.pollMs);
    (this.pollT as any).unref?.();
  }
  private async tick(): Promise<void> {
    if (this.disposed || !this.enabled || !this.focused || !this.connected || !this.d.canSet()) return;
    if (this.pushPending > 0 || this.pullPending > 0 || this.copyT) return;                // one push in flight at a time; a device copy being fetched wins over an older local text
    let text: string;
    try { text = await this.d.readLocal(); } catch { return; }
    if (this.disposed || !text) return;
    const h = hashText(text);
    if (h === this.synced || h === this.rejected || (h === this.failedHash && Date.now() < this.failedUntil)) { if (this.pushT) { clearTimeout(this.pushT); this.pushT = null; this.pushCand = null; } return; }
    if (this.pushT && h === this.pushCand) return;                 // same change, timer already running
    if (this.pushT) clearTimeout(this.pushT);                      // changed again: trailing debounce, only the newest text is sent
    this.pushCand = h;
    this.pushT = setTimeout(() => { this.pushT = null; this.pushCand = null; void this.push(false); }, this.t.pushDebounceMs);
  }

  private serialPush<T>(f: () => Promise<T>): Promise<T> { const p = this.pushChain.then(f, f); this.pushChain = p.catch(() => {}); return p; }
  private serialPull<T>(f: () => Promise<T>): Promise<T> { const p = this.pullChain.then(f, f); this.pullChain = p.catch(() => {}); return p; }

  // ---- triggers ------------------------------------------------------------------------------------------------
  onFocus(): void {
    if (this.disposed) return;
    this.focused = true; this.watch();
    if (!this.enabled || !this.connected) return;
    if (this.blurT) { clearTimeout(this.blurT); this.blurT = null; }   // focus bounced back: no need to pull
    if (this.focusT) clearTimeout(this.focusT);
    this.focusT = setTimeout(() => { this.focusT = null; void this.push(false); }, this.t.debounceMs);
  }
  onBlur(): void {
    if (this.disposed) return;
    this.focused = false; this.watch();
    if (!this.enabled || !this.connected) return;
    if (this.focusT) { clearTimeout(this.focusT); this.focusT = null; }
    if (this.copyT) { clearTimeout(this.copyT); this.copyT = null; this.copyGen++; this.activity = true; }   // a copy-key retry sequence ends here; the blur pull takes over
    if (!this.activity) return;                                         // nothing happened on the device: it cannot have a new clipboard
    if (this.blurT) clearTimeout(this.blurT);
    this.blurT = setTimeout(() => { this.blurT = null; this.activity = false; void this.pull(false, 'blur'); }, this.t.debounceMs);
  }
  /** Any keyboard or mouse use of the device. */
  onActivity(): void { this.activity = true; }
  /** The technician pressed Ctrl+C / Ctrl+X / Ctrl+Insert on the device. Pulls with backoff until the device text is new, or attempts run out. */
  onCopyKey(): void {
    this.activity = true;
    if (!this.enabled || this.disposed || !this.connected) return;
    if (this.copyT) { clearTimeout(this.copyT); this.copyT = null; }
    const gen = ++this.copyGen;
    if (this.pushT) { clearTimeout(this.pushT); this.pushT = null; this.pushCand = null; }   // an older local text must not overwrite what is about to be copied on the device
    const start = Date.now();
    void (async () => {
      let base: string;
      try { base = hashText(await this.d.readLocal()); } catch { base = EMPTY; }
      const offsets = this.t.copyRetryMs;
      for (let i = 0; i < offsets.length; i++) {
        const wait = Math.max(0, offsets[i] - (Date.now() - start));
        await new Promise<void>((r) => { this.copyT = setTimeout(() => { this.copyT = null; r(); }, wait); });
        if (gen !== this.copyGen || this.disposed || !this.enabled) return;   // another key press, blur-clear, disable or dispose took over
        this.activity = false;
        const r = await this.pull(false, 'copy', base);
        if (gen !== this.copyGen || this.disposed) return;
        if (r === 'wrote' || r === 'blocked' || r === 'bad') break;            // arrived, or the technician copied something locally meanwhile, or too large
      }
    })().catch(() => {});
  }
  /** Resolves when the device holds the local clipboard (or after a bounded wait): the Ctrl+V keystroke is forwarded after this. */
  beforePaste(): Promise<void> {
    if (!this.enabled || this.disposed || !this.connected || !this.d.canSet()) return Promise.resolve();
    if (this.focusT) { clearTimeout(this.focusT); this.focusT = null; }
    if (this.pushT) { clearTimeout(this.pushT); this.pushT = null; this.pushCand = null; }
    this.activity = true;
    return (async () => {
      if (this.pushPending === 0) {                                      // fast path: the background push already delivered it
        let text = ''; try { text = await this.d.readLocal(); } catch { /* push() reports */ }
        if (this.disposed || !text || hashText(text) === this.synced) return;
      }
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((r) => { timer = setTimeout(() => { if (timer) this.waits.delete(timer); r(); }, this.t.pasteWaitMs); this.waits.add(timer); });
      try { await Promise.race([this.push(false), limit]); }
      finally { if (timer) { clearTimeout(timer); this.waits.delete(timer); } }
    })().catch(() => undefined);
  }

  // ---- explicit (menu buttons) ---------------------------------------------------------------------------------
  /** Always sends, even when unchanged, and reports an empty local clipboard. */
  sendNow(): Promise<void> { return this.push(true); }
  getNow(): Promise<void> { return this.pull(true).then(() => undefined); }

  // ---- the two directions --------------------------------------------------------------------------------------
  private push(manual: boolean): Promise<void> {
    this.pushPending++;
    return this.serialPush(async () => {
      this.pushGen++;
      try { await this.pushNow(manual); }
      catch { if (!this.disposed) this.d.emit({ dir: 'send', ok: false, auto: !manual, error: 'Sending the clipboard failed.', short: 'send failed' }); }
      finally { this.pushGen++; this.pushPending--; }
    });
  }
  private async pushNow(manual: boolean): Promise<void> {
    if (this.disposed) return;
    const auto = !manual;
    let text: string;
    try { text = await this.d.readLocal(); } catch { if (manual) this.d.emit({ dir: 'send', ok: false, auto, error: 'The local clipboard could not be read.', short: 'cannot read clipboard' }); return; }
    if (!text) { if (manual) this.d.emit({ dir: 'send', ok: false, auto, error: 'The local clipboard has no text.', short: 'no text' }); return; }
    const h = hashText(text);
    if (!manual && h === this.synced) return;                               // already on the device, or it came from the device
    if (text.length > CLIP_MAX_CHARS) {
      if (manual || h !== this.rejected) this.d.emit({ dir: 'send', ok: false, auto, error: `Clipboard is ${text.length} characters; the limit is ${CLIP_MAX_CHARS}.`, short: 'too large' });
      this.rejected = h; return;
    }
    if (!this.d.canSet()) { if (manual) this.d.emit({ dir: 'send', ok: false, auto, error: 'View only: the clipboard is not sent to the device.', short: 'view only' }); return; }
    this.d.emit({ dir: 'send', ok: true, auto, phase: 'start' });
    let r: ClipResult;
    try { r = await this.d.remote.set(text); } catch { r = { ok: false, error: 'No confirmation from the device.' }; }
    if (this.disposed) return;
    if (r.ok) { this.synced = h; if (this.failedHash === h) this.failedHash = null; }
    else if (auto) { this.failedHash = h; this.failedUntil = Date.now() + this.t.failBackoffMs; }   // synced is NOT touched: the text is still not on the device
    this.d.emit({ dir: 'send', ok: r.ok, auto, chars: text.length, error: r.error, short: r.ok ? undefined : 'device not answering' });
  }

  /**
   * Pull the device clipboard. `why` = 'copy' (a copy key was pressed; `base` is the local hash at that moment), 'blur', or undefined for manual.
   * An automatic pull writes the local clipboard only when it still equals what it was at the trigger and no push ran in between.
   */
  private pull(manual: boolean, why?: 'copy' | 'blur', base?: string): Promise<PullResult> {
    this.pullPending++;
    return this.serialPull(async () => {
      try { return await this.pullNow(manual, why, base); }
      catch { if (!this.disposed) this.d.emit({ dir: 'get', ok: false, auto: !manual, error: 'Fetching the device clipboard failed.', short: 'receive failed' }); return 'none' as PullResult; }
      finally { this.pullPending--; }
    });
  }
  private async pullNow(manual: boolean, why: 'copy' | 'blur' | undefined, base: string | undefined): Promise<PullResult> {
    if (this.disposed) return 'none';
    const auto = !manual;
    let start: string | null = base ?? null;
    if (start === null) { try { start = hashText(await this.d.readLocal()); } catch { start = null; } }
    const gen = this.pushGen;
    if (auto) this.d.emit({ dir: 'get', ok: true, auto, phase: 'start' });
    let r: ClipResult;
    try { r = await this.d.remote.get(auto ? this.t.autoGetTimeoutMs : undefined); } catch { r = { ok: false, error: 'No clipboard received.' }; }
    if (this.disposed) return 'none';                                       // window closed while waiting: never touch the OS clipboard
    const quiet = (res: PullResult): PullResult => { if (auto) this.d.emit({ dir: 'get', ok: true, auto, phase: 'skip' }); return res; };
    if (!r.ok || r.text === undefined) { if (manual) this.d.emit({ dir: 'get', ok: false, auto, error: r.error, short: 'nothing received' }); return quiet('none'); }
    if (r.text.length > CLIP_MAX_CHARS) { this.d.emit({ dir: 'get', ok: false, auto, error: 'Remote clipboard is larger than the size limit; not copied.', short: 'too large' }); return 'bad'; }
    const h = hashText(r.text);
    if (!manual && h === this.synced) return quiet('same');                 // nothing new on the device
    if (!manual) {
      // The technician copied something here meanwhile (or a push ran): theirs wins.
      let now: string | null = null;
      try { now = hashText(await this.d.readLocal()); } catch { now = null; }
      if (this.disposed) return 'none';
      if (start !== null && now !== null && now !== start) return quiet('blocked');
      if (this.pushGen !== gen || this.pushPending > 0) return quiet('blocked');   // the device clipboard was replaced by a push while we asked
      // Leaving the window: a local copy that was never pushed (local differs from what both sides held) is not replaced by a device text.
      if (why === 'blur' && now !== null && now !== EMPTY && now !== this.synced) return quiet('blocked');
    }
    await this.d.writeLocal(r.text);
    this.synced = h;
    this.d.emit({ dir: 'get', ok: true, auto, chars: r.text.length });
    return 'wrote';
  }
}
