import { createHash } from 'crypto';
import type { ClipResult } from './clipboard';
import { CLIP_MAX_CHARS } from './clipboard';

/**
 * Automatic two-way clipboard sync for one remote desktop window. Pure logic with injected I/O so it can be tested without Electron.
 *
 * Design (see docs/CLIPBOARD.md):
 *  - Every call to the device has a cost: each getclip/setclip is an agent audit event, and on a Windows agent that runs as a service
 *    each setclip (and, in some builds, getclip) makes the agent start a helper process in the user's session. So this class never polls.
 *    It talks to the device only on these triggers:
 *      focus gained       -> push the local clipboard if it changed since the last sync       (debounced)
 *      Ctrl+V on device   -> push first (if changed), then the keystroke is released            (beforePaste)
 *      Ctrl+C / Ctrl+X    -> pull the device clipboard shortly after                            (copyKey, debounced)
 *      focus lost         -> pull the device clipboard, but only if the user did something on the device since the last pull (debounced)
 *  - Loop guard: `synced` holds a SHA-256 of the last text both sides are believed to hold. Text we write locally, and text we
 *    send, set it. A push or pull of text whose hash equals `synced` is skipped, so a set never echoes back as a get and vice versa.
 *    The text itself is never stored beyond the call, never logged and never put in an event.
 *  - A pull never overwrites a local clipboard that changed while the request was in flight.
 *  - Size cap CLIP_MAX_CHARS both ways. View-only: nothing is pushed (the agent would drop it silently). Pulls stay allowed.
 */
export interface ClipSyncEvent { dir: 'send' | 'get'; ok: boolean; chars?: number; error?: string; auto: boolean }
export interface ClipSyncDeps {
  readLocal(): string | Promise<string>;
  writeLocal(text: string): void | Promise<void>;
  remote: { get(): Promise<ClipResult>; set(text: string): Promise<ClipResult> };
  /** Status only. Never carries clipboard text. */
  emit(ev: ClipSyncEvent): void;
  /** False while the window is view-only (or the technician lacks control rights). */
  canSet(): boolean;
}
export interface ClipSyncTiming { debounceMs: number; copyDelayMs: number; pasteWaitMs: number }
export const DEFAULT_TIMING: ClipSyncTiming = { debounceMs: 150, copyDelayMs: 450, pasteWaitMs: 2500 };

export const hashText = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');

export class ClipSync {
  enabled = false;
  private synced: string | null = null;
  private rejected: string | null = null;      // hash of an oversize text already reported (report once, not on every focus)
  private activity = false;                    // the technician used the device since the last pull
  private chain: Promise<unknown> = Promise.resolve();
  private focusT: NodeJS.Timeout | null = null;
  private blurT: NodeJS.Timeout | null = null;
  private copyT: NodeJS.Timeout | null = null;
  private disposed = false;
  private t: ClipSyncTiming;

  constructor(private d: ClipSyncDeps, timing: Partial<ClipSyncTiming> = {}) { this.t = { ...DEFAULT_TIMING, ...timing }; }

  /** The text both sides hold is unknown again (new connection, reconnect). The next focus will push. */
  reset(): void { this.synced = null; this.rejected = null; this.activity = false; this.clearTimers(); }

  setEnabled(on: boolean): void { this.enabled = on; if (!on) this.clearTimers(); }

  private clearTimers(): void { for (const k of ['focusT', 'blurT', 'copyT'] as const) { const x = this[k]; if (x) { clearTimeout(x); this[k] = null; } } }
  dispose(): void { this.disposed = true; this.clearTimers(); }

  private serial<T>(f: () => Promise<T>): Promise<T> { const p = this.chain.then(f, f); this.chain = p.catch(() => {}); return p; }

  // ---- triggers ------------------------------------------------------------------------------------------------
  onFocus(): void {
    if (!this.enabled || this.disposed) return;
    if (this.blurT) { clearTimeout(this.blurT); this.blurT = null; }   // focus bounced back: no need to pull
    if (this.focusT) clearTimeout(this.focusT);
    this.focusT = setTimeout(() => { this.focusT = null; void this.push(false); }, this.t.debounceMs);
  }
  onBlur(): void {
    if (!this.enabled || this.disposed) return;
    if (this.focusT) { clearTimeout(this.focusT); this.focusT = null; }
    if (!this.activity) return;                                         // nothing happened on the device: it cannot have a new clipboard
    if (this.blurT) clearTimeout(this.blurT);
    this.blurT = setTimeout(() => { this.blurT = null; this.activity = false; void this.pull(false); }, this.t.debounceMs);
  }
  /** Any keyboard or mouse use of the device. */
  onActivity(): void { this.activity = true; }
  /** The technician pressed Ctrl+C / Ctrl+X / Ctrl+Insert on the device. */
  onCopyKey(): void {
    this.activity = true;
    if (!this.enabled || this.disposed) return;
    if (this.copyT) clearTimeout(this.copyT);
    this.copyT = setTimeout(() => { this.copyT = null; this.activity = false; void this.pull(false); }, this.t.copyDelayMs);
  }
  /** Resolves when the device holds the local clipboard (or after a bounded wait): the Ctrl+V keystroke is forwarded after this. */
  beforePaste(): Promise<void> {
    if (!this.enabled || this.disposed || !this.d.canSet()) return Promise.resolve();
    if (this.focusT) { clearTimeout(this.focusT); this.focusT = null; }
    this.activity = true;
    return Promise.race([this.push(false).then(() => undefined), new Promise<void>((r) => setTimeout(r, this.t.pasteWaitMs))]).catch(() => undefined);
  }

  // ---- explicit (menu buttons) ---------------------------------------------------------------------------------
  /** Always sends, even when unchanged, and reports an empty local clipboard. */
  sendNow(): Promise<void> { return this.push(true); }
  getNow(): Promise<void> { return this.pull(true); }

  // ---- the two directions --------------------------------------------------------------------------------------
  private push(manual: boolean): Promise<void> {
    return this.serial(async () => {
      if (this.disposed) return;
      const auto = !manual;
      let text: string;
      try { text = await this.d.readLocal(); } catch { if (manual) this.d.emit({ dir: 'send', ok: false, auto, error: 'The local clipboard could not be read.' }); return; }
      if (!text) { if (manual) this.d.emit({ dir: 'send', ok: false, auto, error: 'The local clipboard has no text.' }); return; }
      const h = hashText(text);
      if (!manual && h === this.synced) return;                               // already on the device, or it came from the device
      if (text.length > CLIP_MAX_CHARS) {
        if (manual || h !== this.rejected) this.d.emit({ dir: 'send', ok: false, auto, error: `Clipboard is ${text.length} characters; the limit is ${CLIP_MAX_CHARS}.` });
        this.rejected = h; return;
      }
      if (!this.d.canSet()) { if (manual) this.d.emit({ dir: 'send', ok: false, auto, error: 'View only: the clipboard is not sent to the device.' }); return; }
      const r = await this.d.remote.set(text);
      if (this.disposed) return;
      if (r.ok) this.synced = h;
      this.d.emit({ dir: 'send', ok: r.ok, auto, chars: text.length, error: r.error });
    });
  }

  private pull(manual: boolean): Promise<void> {
    return this.serial(async () => {
      if (this.disposed) return;
      const auto = !manual;
      let before: string | null = null;
      try { before = hashText(await this.d.readLocal()); } catch { before = null; }
      const r = await this.d.remote.get();
      if (this.disposed) return;                                              // window closed while waiting: never touch the OS clipboard
      if (!r.ok || r.text === undefined) { if (manual) this.d.emit({ dir: 'get', ok: false, auto, error: r.error }); return; }
      if (r.text.length > CLIP_MAX_CHARS) { this.d.emit({ dir: 'get', ok: false, auto, error: 'Remote clipboard is larger than the size limit; not copied.' }); return; }
      const h = hashText(r.text);
      if (!manual && h === this.synced) return;                               // nothing new on the device
      if (!manual) {
        // The local clipboard moved on while we waited: the technician copied something here. Theirs wins.
        let now: string | null = null;
        try { now = hashText(await this.d.readLocal()); } catch { now = null; }
        if (this.disposed) return;
        if (before !== null && now !== null && now !== before) return;
      }
      await this.d.writeLocal(r.text);
      this.synced = h;
      this.d.emit({ dir: 'get', ok: true, auto, chars: r.text.length });
    });
  }
}
