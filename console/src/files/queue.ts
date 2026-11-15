// Transfer queue: concurrency limit, cancel, retry, progress events, recursive folder upload/download.
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { FilesSession, FilesError } from './session';
import { rjoin, rdirname, rbasename, numberedName, validName } from './paths';
import { safeLocalName } from './localfs';

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'skipped';
export type Conflict = 'overwrite' | 'skip' | 'rename';
export interface Job {
  id: number; kind: 'upload' | 'download'; src: string; dst: string; name: string;
  size: number; transferred: number; state: JobState; error?: string; attempts: number;
  verified?: 'sha384' | 'size' | 'none'; sha256?: string; warning?: string; group: number;
}
interface JobRec extends Job { ctrl: AbortController; retryTimer?: NodeJS.Timeout }

export interface QueueOptions {
  openSession: () => Promise<FilesSession>;
  /** Parallel transfers; each uses its own tunnel because a files tunnel carries one transfer at a time. Default 2. */
  concurrency?: number;
  /** Cap on entries visited per upload/download batch (guards symlink loops on the device). Default 100000. */
  maxEntries?: number;
  /** Total attempts for transient failures (tunnel closed / timeout). Default 2. */
  maxAttempts?: number;
}
export interface BatchHandle { ids: number[]; skipped: string[]; done: Promise<Job[]> }
export const MAX_ENTRIES = 100000;
const TERMINAL: JobState[] = ['done', 'failed', 'cancelled', 'skipped'];

/**
 * Events: 'update' (Job snapshot; progress throttled to ~10/s), 'idle' (nothing queued or running).
 * Typical use from the desktop window's drop event:  queue.uploadPaths(paths, remoteDir)
 */
export class TransferQueue extends EventEmitter {
  private jobs = new Map<number, JobRec>();
  private nextId = 1; private nextGroup = 1;
  private running = 0;
  private idle: FilesSession[] = []; private all = new Set<FilesSession>();
  private control: Promise<FilesSession> | null = null;
  private lastEmit = new Map<number, number>();
  private disposed = false;
  readonly maxEntries: number; readonly concurrency: number; readonly maxAttempts: number;

  constructor(private opts: QueueOptions) { super(); this.maxEntries = opts.maxEntries ?? MAX_ENTRIES; this.concurrency = Math.max(1, opts.concurrency ?? 2); this.maxAttempts = Math.max(1, opts.maxAttempts ?? 2); }

  list(): Job[] { return [...this.jobs.values()].map(snap); }
  get(id: number): Job | undefined { const j = this.jobs.get(id); return j && snap(j); }
  get active(): number { return [...this.jobs.values()].filter((j) => !TERMINAL.includes(j.state)).length; }

  /** Shared session used for ls/mkdir/rename/delete and for building folder trees. Reopened if the tunnel dropped. */
  getControl(): Promise<FilesSession> {
    if (this.disposed) return Promise.reject(new FilesError('closed', 'Queue closed'));
    const cur = this.control;
    if (cur) {
      // Concurrent callers that all see a dead control session share ONE replacement (assigned synchronously).
      const p: Promise<FilesSession> = cur.then((s) => (s.closed ? this.replaceControl(cur) : s), () => this.replaceControl(cur));
      return p;
    }
    return this.newControl();
  }
  private replaceControl(old: Promise<FilesSession>): Promise<FilesSession> {
    if (this.control !== old && this.control) return this.control.then((s) => (s.closed ? this.newControl() : s));
    return this.newControl();
  }
  private newControl(): Promise<FilesSession> {
    const p = this.opts.openSession().then((s) => { if (this.disposed) { s.close(); throw new FilesError('closed', 'Queue closed'); } this.track(s); return s; });
    this.control = p; p.catch(() => { if (this.control === p) this.control = null; });
    return p;
  }
  private track(s: FilesSession) { this.all.add(s); s.on('close', () => { this.all.delete(s); this.idle = this.idle.filter((x) => x !== s); }); }

  // ---- enqueue ------------------------------------------------------------------------------------------------

  private add(kind: Job['kind'], src: string, dst: string, size: number, group: number, state: JobState = 'queued', error?: string): JobRec {
    const rec: JobRec = { id: this.nextId++, kind, src, dst, name: kind === 'upload' ? path.basename(src) : rbasename(src), size, transferred: 0, state, error, attempts: 0, group, ctrl: new AbortController() };
    this.jobs.set(rec.id, rec); this.emitNow(rec);
    if (state === 'queued') this.pump();
    return rec;
  }

  /** Upload files and folders (folders are walked recursively; parent folders are created before their files). */
  uploadPaths(localPaths: string[], remoteDir: string, o: { conflict?: Conflict } = {}): Promise<BatchHandle> {
    const group = this.nextGroup++, ids: number[] = [], skipped: string[] = [], conflict = o.conflict ?? 'rename';
    let entries = 0;
    const walk = async (ctl: FilesSession, localDir: string | null, items: string[], rdir: string, existing: Map<string, string>) => {
      for (const lp of items) {
        if (++entries > this.maxEntries) { ids.push(this.add('upload', lp, rdir, 0, group, 'failed', 'Too many entries in one batch').id); return; }
        const base = path.basename(lp);
        let st: fs.Stats;
        try { st = await fs.promises.lstat(lp); } catch (e: any) { ids.push(this.add('upload', lp, rjoin(rdir, base), 0, group, 'failed', 'Cannot read: ' + (e.code || e.message)).id); continue; }
        if (st.isSymbolicLink()) { skipped.push(lp); ids.push(this.add('upload', lp, rjoin(rdir, base), 0, group, 'skipped', 'Symbolic link skipped').id); continue; }
        if (!validName(base)) { ids.push(this.add('upload', lp, rdir, 0, group, 'failed', 'Invalid name').id); continue; }
        if (st.isDirectory()) {
          const target = rjoin(rdir, base);
          const had = existing.get(base) === 'dir';
          try { await ctl.mkdir(target); } catch (e: any) { ids.push(this.add('upload', lp, target, 0, group, 'failed', e.message).id); continue; }
          const sub = new Map<string, string>();
          if (had) { try { for (const e of (await ctl.ls(target)).entries) sub.set(e.name, e.type); } catch (e: any) { ids.push(this.add('upload', lp, target, 0, group, 'failed', e.message).id); continue; } }
          let kids: string[] = [];
          try { kids = (await fs.promises.readdir(lp)).sort().map((k) => path.join(lp, k)); } catch { /* unreadable folder */ }
          await walk(ctl, lp, kids, target, sub);
        } else if (st.isFile()) {
          let name = base;
          if (existing.has(base)) {
            if (conflict === 'skip') { skipped.push(lp); ids.push(this.add('upload', lp, rjoin(rdir, base), st.size, group, 'skipped', 'Already exists').id); continue; }
            if (conflict === 'rename' || existing.get(base) === 'dir') { let n = 1; while (existing.has(numberedName(base, n))) n++; name = numberedName(base, n); }
          }
          existing.set(name, 'file');
          ids.push(this.add('upload', lp, rjoin(rdir, name), st.size, group).id);
        }
      }
    };
    return (async () => {
      const ctl = await this.getControl();
      const existing = new Map<string, string>();
      try { for (const e of (await ctl.ls(remoteDir)).entries) existing.set(e.name, e.type); }
      catch (e: any) { for (const lp of localPaths) ids.push(this.add('upload', lp, remoteDir, 0, group, 'failed', e.message).id); return { ids, skipped, done: this.whenDone(ids) }; }
      await walk(ctl, null, localPaths, remoteDir, existing);
      return { ids, skipped, done: this.whenDone(ids) };
    })();
  }

  /** Download remote files/folders (full remote paths) into a local folder; folders recurse. */
  downloadPaths(remotePaths: string[], localDir: string, o: { conflict?: Conflict } = {}): Promise<BatchHandle> {
    const group = this.nextGroup++, ids: number[] = [], skipped: string[] = [], conflict = o.conflict ?? 'rename';
    let entries = 0;
    const exists = async (p: string) => { try { await fs.promises.lstat(p); return true; } catch { return false; } };
    const fail = (src: string, dst: string, msg: string) => ids.push(this.add('download', src, dst, 0, group, 'failed', msg).id);
    const pull = async (ctl: FilesSession, rpath: string, ldir: string, entry: { type: string; size: number } | undefined, depth: number) => {
      if (++entries > this.maxEntries) { if (entries === this.maxEntries + 1) fail(rpath, ldir, 'Too many entries in one batch (symlink loop?)'); return; }
      const name = rbasename(rpath);
      let lname: string;
      try { lname = safeLocalName(name); } catch (e: any) { return fail(rpath, ldir, e.message); }
      let dst = path.join(ldir, lname);
      if (path.dirname(path.resolve(dst)) !== path.resolve(ldir)) return fail(rpath, ldir, 'Unsafe name');
      if (!entry) return fail(rpath, dst, 'Not found on device');
      if (entry.type === 'dir') {
        if (depth > 64) return fail(rpath, dst, 'Folder tree too deep');
        try { await fs.promises.mkdir(dst, { recursive: true }); } catch (e: any) { return fail(rpath, dst, e.message); }
        let list; try { list = await ctl.ls(rpath); } catch (e: any) { return fail(rpath, dst, e.message); }
        for (const e of list.entries) await pull(ctl, e.path, dst, e, depth + 1);
        return;
      }
      if (entry.type !== 'file') return fail(rpath, dst, 'Not a file');
      if (await exists(dst)) {
        if (conflict === 'skip') { skipped.push(rpath); ids.push(this.add('download', rpath, dst, entry.size, group, 'skipped', 'Already exists').id); return; }
        if (conflict === 'rename') { let n = 1; while (await exists(path.join(ldir, numberedName(lname, n)))) n++; dst = path.join(ldir, numberedName(lname, n)); }
      }
      ids.push(this.add('download', rpath, dst, entry.size, group).id);
    };
    return (async () => {
      const ctl = await this.getControl();
      await fs.promises.mkdir(localDir, { recursive: true });
      const cache = new Map<string, Promise<Map<string, { type: string; size: number }>>>();
      const siblings = (dir: string) => { if (!cache.has(dir)) cache.set(dir, ctl.ls(dir).then((l) => new Map(l.entries.map((e) => [e.name, e])))); return cache.get(dir)!; };
      for (const rp of remotePaths) {
        try { await pull(ctl, rp, localDir, (await siblings(rdirname(rp))).get(rbasename(rp)), 0); }
        catch (e: any) { fail(rp, localDir, e.message); }
      }
      return { ids, skipped, done: this.whenDone(ids) };
    })();
  }

  whenDone(ids: number[]): Promise<Job[]> {
    return new Promise((resolve) => {
      const check = () => {
        if (ids.every((i) => { const j = this.jobs.get(i); return !j || TERMINAL.includes(j.state); })) { this.off('update', check); resolve(ids.map((i) => this.get(i)!).filter(Boolean)); return true; }
        return false;
      };
      if (!check()) this.on('update', check);
    });
  }

  // ---- control ------------------------------------------------------------------------------------------------

  cancel(id: number) {
    const j = this.jobs.get(id); if (!j || TERMINAL.includes(j.state)) return;
    j.ctrl.abort();
    if (j.state === 'queued') { clearTimeout(j.retryTimer); j.retryTimer = undefined; j.state = 'cancelled'; this.emitNow(j); this.maybeIdle(); }
  }
  cancelAll() { for (const id of [...this.jobs.keys()]) this.cancel(id); }

  retry(id: number) {
    const j = this.jobs.get(id); if (!j || !['failed', 'cancelled'].includes(j.state)) return;
    clearTimeout(j.retryTimer); j.retryTimer = undefined;
    j.ctrl = new AbortController(); j.state = 'queued'; j.error = undefined; j.transferred = 0; j.attempts = 0; j.verified = undefined; j.warning = undefined;
    this.emitNow(j); this.pump();
  }
  clearFinished() { for (const [id, j] of this.jobs) if (TERMINAL.includes(j.state)) { this.jobs.delete(id); this.lastEmit.delete(id); } this.emit('cleared'); }

  dispose() {
    this.disposed = true; this.cancelAll();
    for (const s of [...this.all]) s.close();
    this.all.clear(); this.idle = [];
  }

  // ---- scheduling -----------------------------------------------------------------------------------------------

  private pump() {
    if (this.disposed) return;
    while (this.running < this.concurrency) {
      const j = [...this.jobs.values()].find((x) => x.state === 'queued' && !x.retryTimer);
      if (!j) break;
      this.running++; j.state = 'running'; j.attempts++; j.transferred = 0; this.emitNow(j);
      this.run(j).finally(() => { this.running--; this.pump(); this.maybeIdle(); });
    }
  }
  private maybeIdle() { if (this.running === 0 && this.active === 0) this.emit('idle'); }

  private async acquire(): Promise<FilesSession> {
    let s: FilesSession | undefined;
    while ((s = this.idle.pop())) if (!s.closed) return s;
    const n = await this.opts.openSession(); this.track(n); return n;
  }

  private async run(j: JobRec) {
    let sess: FilesSession | null = null;
    try {
      if (j.ctrl.signal.aborted) throw new FilesError('cancelled', 'Cancelled');
      sess = await this.acquire();
      const onProgress = (d: number, t: number) => { j.transferred = d; if (t > j.size) j.size = t; this.emitProgress(j); };
      const r = j.kind === 'upload'
        ? await sess.upload(j.src, rdirname(j.dst), rbasename(j.dst), { signal: j.ctrl.signal, onProgress })
        : await sess.download(j.src, j.dst, { signal: j.ctrl.signal, onProgress, size: j.size });
      j.transferred = r.size; j.size = r.size; j.verified = r.verified; j.sha256 = r.sha256; j.warning = r.warning; j.state = 'done';
    } catch (e: any) {
      const code = e instanceof FilesError ? e.code : 'error';
      if (j.ctrl.signal.aborted || code === 'cancelled') { j.state = 'cancelled'; j.error = undefined; }
      else if (['closed', 'timeout'].includes(code) && j.attempts < this.maxAttempts && !this.disposed) {
        j.state = 'queued'; j.error = `${e.message}; retrying`;
        j.retryTimer = setTimeout(() => { j.retryTimer = undefined; this.pump(); }, 1500);
      } else { j.state = 'failed'; j.error = e?.message || String(e); }
    } finally {
      // Only a successful or cleanly cancelled transfer leaves the tunnel in a known state; anything else may leave stale acks/blocks.
      if (sess && !sess.closed) { if (j.state === 'done' || j.state === 'cancelled') this.idle.push(sess); else sess.close(); }
    }
    this.emitNow(j);
  }

  private emitNow(j: JobRec) { this.lastEmit.set(j.id, Date.now()); this.emit('update', snap(j)); }
  private emitProgress(j: JobRec) { if (Date.now() - (this.lastEmit.get(j.id) || 0) >= 100) this.emitNow(j); }
}

function snap(j: JobRec): Job { const { ctrl, retryTimer, ...rest } = j; return { ...rest }; }
