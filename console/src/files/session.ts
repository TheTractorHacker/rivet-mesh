// File-transfer session over a MeshCentral relay tunnel, protocol 5 (docs/PROTOCOL.md section 5; agents/meshcore.js:4151-4340, 3580-3600).
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import { MeshClient } from '../mesh';
import { openTunnel } from '../tunnel';
import { rjoin, rdirname, validName } from './paths';

export class FilesError extends Error { constructor(public code: string, msg: string) { super(msg); } }

export interface RemoteEntry { name: string; type: 'drive' | 'dir' | 'file'; size: number; mtime: number | null; path: string }
export interface RemoteListing { path: string; parent: string | null; entries: RemoteEntry[] }
export interface TransferOpts { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; verify?: boolean }
export interface TransferResult { size: number; sha256: string; sha384: string; verified: 'sha384' | 'size' | 'none'; warning?: string }

/** What FilesSession needs from a tunnel (the real Tunnel satisfies this). */
export interface TunnelLike {
  on(ev: 'text' | 'binary' | 'close', cb: (...a: any[]) => void): unknown;
  sendJson(o: unknown): void; sendBinary(b: Buffer): void; close(): void;
}

export const MAX_BLOCK = 1 << 20;  // sanity cap on one download block (agent sends <= 64 KiB)
export const CHUNK = 65536;       // upload chunk size (web client uses 65535/65536)
export const UP_WINDOW = 8;       // uploads: chunks in flight (agent acks every chunk)
export const DL_WINDOW = 16;      // downloads: blocks in flight (see doDownload)
const DL_BLOCK_LAST = 0x01000001, DL_BLOCK = 0x01000000;

class Inbox {
  private q: any[] = []; private err: Error | null = null;
  private w: { res: (m: any) => void; rej: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  push(m: any) { if (!this.w && this.q.length >= 4096) { this.fail(new FilesError('protocol', 'Device sent too many unsolicited frames')); return; } if (this.w) { const w = this.w; this.w = null; clearTimeout(w.timer); w.res(m); } else this.q.push(m); }
  fail(e: Error) { this.err = this.err || e; if (this.w) { const w = this.w; this.w = null; clearTimeout(w.timer); w.rej(e); } }
  next(ms: number): Promise<any> {
    if (this.q.length) return Promise.resolve(this.q.shift());
    if (this.err) return Promise.reject(this.err);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.w = null; rej(new FilesError('timeout', 'Device stopped responding')); }, ms);
      this.w = { res, rej, timer };
    });
  }
}

export class FilesSession extends EventEmitter {
  closed = false;
  hashTimeoutMs = 180000;
  /** Set when the last remoteHash() gave up waiting; the transfer is then reported as size-verified only, with a warning. */
  hashTimedOut = false;
  private seq = 0;
  private pending = new Map<string, { res: (m: any) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>();
  private inbox: Inbox | null = null;
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private t: TunnelLike) {
    super();
    t.on('binary', (b: Buffer) => this.onBinary(b));
    t.on('text', (s: string) => this.onJson(s));
    t.on('close', () => this.onClose());
  }

  static async open(client: MeshClient, nodeid: string): Promise<FilesSession> {
    return new FilesSession(await openTunnel(client, nodeid, 5));
  }

  close() { this.t.close(); this.onClose(); }
  private id() { return `f${++this.seq}${crypto.randomBytes(3).toString('hex')}`; }

  private onClose() {
    if (this.closed) return;
    this.closed = true;
    const e = new FilesError('closed', 'File tunnel closed');
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.rej(e); }
    this.pending.clear();
    this.inbox?.fail(e);
    this.emit('close');
  }

  private onBinary(b: Buffer) {
    if (b.length >= 4 && b[0] === 0x01) { // download data block (JSON always starts with '{')
      const hdr = b.readUInt32BE(0);
      if ((hdr === DL_BLOCK || hdr === DL_BLOCK_LAST) && b.length - 4 <= MAX_BLOCK) this.inbox?.push({ action: '__block', data: b.subarray(4), last: hdr === DL_BLOCK_LAST });
      return;
    }
    this.onJson(b.toString('utf8'));
  }

  private onJson(s: string) {
    let m: any; try { m = JSON.parse(s); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.reqid !== undefined && this.pending.has(m.reqid)) {
      const p = this.pending.get(m.reqid)!; this.pending.delete(m.reqid); clearTimeout(p.timer); return p.res(m);
    }
    this.inbox?.push(m);
  }

  private request(obj: any, timeoutMs = 20000): Promise<any> {
    if (this.closed) return Promise.reject(new FilesError('closed', 'File tunnel closed'));
    const reqid = this.id();
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(reqid); rej(new FilesError('timeout', `No reply to ${obj.action}`)); }, timeoutMs);
      this.pending.set(reqid, { res, rej, timer });
      this.t.sendJson({ ...obj, reqid });
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  // ---- directory operations ---------------------------------------------------------------------------------

  /** List a folder. '' means the drive list on Windows agents (the agent turns '' into '/' on POSIX). */
  async ls(path: string): Promise<RemoteListing> {
    const r = await this.request({ action: 'ls', path });
    if (!Array.isArray(r.dir)) throw new FilesError('ls', `Cannot open "${path || '/'}" (missing or access denied)`);
    const base: string = typeof r.path === 'string' ? r.path : path;
    const entries: RemoteEntry[] = r.dir.filter((d: any) => d && typeof d === 'object' && typeof d.n === 'string' && d.n !== '').map((d: any): RemoteEntry => {
      const type = d.t === 1 ? 'drive' : d.t === 2 ? 'dir' : 'file';
      const name = String(d.n);
      const mt = d.d ? Date.parse(d.d) : NaN;
      return { name, type, size: Number(d.s) || 0, mtime: Number.isNaN(mt) ? null : mt, path: type === 'drive' ? (name.endsWith('\\') || !name.endsWith(':') ? name : name + '\\') : rjoin(base, name) };
    });
    entries.sort((a, b) => (a.type === 'file' ? 1 : 0) - (b.type === 'file' ? 1 : 0) || a.name.localeCompare(b.name));
    return { path: base, parent: base === '' || base === '/' ? null : rdirname(base), entries };
  }

  /** Create a folder (idempotent). The agent sends no reply, so success is verified with a follow-up ls. */
  async mkdir(fullPath: string): Promise<void> {
    const parent = rdirname(fullPath), name = fullPath.slice(parent.length).replace(/^[\\/]+/, '').replace(/[\\/]+$/, '');
    if (!validName(name)) throw new FilesError('name', 'Invalid folder name');
    const find = async () => (await this.ls(parent)).entries.find((e) => e.name === name);
    const ex = await find();
    if (ex) { if (ex.type === 'file') throw new FilesError('exists', `"${name}" exists and is a file`); return; }
    this.t.sendJson({ action: 'mkdir', path: fullPath });
    if (!(await find())) throw new FilesError('mkdir', `Could not create folder "${name}"`);
  }

  async rename(dir: string, oldName: string, newName: string): Promise<void> {
    if (!validName(oldName) || !validName(newName)) throw new FilesError('name', 'Invalid name');
    const before = await this.ls(dir);
    if (!before.entries.some((e) => e.name === oldName)) throw new FilesError('rename', `"${oldName}" not found`);
    if (before.entries.some((e) => e.name === newName)) throw new FilesError('exists', `"${newName}" already exists`);
    this.t.sendJson({ action: 'rename', path: dir, oldname: oldName, newname: newName });
    const after = await this.ls(dir);
    if (!after.entries.some((e) => e.name === newName) || after.entries.some((e) => e.name === oldName)) throw new FilesError('rename', 'Rename failed');
  }

  /** Delete files and (recursively) folders inside `dir`. Verified with a follow-up ls. */
  async remove(dir: string, names: string[]): Promise<void> {
    for (const n of names) if (!validName(n)) throw new FilesError('name', 'Invalid name');
    const list = await this.ls(dir);
    const files = names.filter((n) => list.entries.find((e) => e.name === n)?.type === 'file');
    const dirs = names.filter((n) => list.entries.find((e) => e.name === n)?.type === 'dir');
    if (files.length) this.t.sendJson({ action: 'rm', path: dir, delfiles: files, rec: false });
    if (dirs.length) this.t.sendJson({ action: 'rm', path: dir, delfiles: dirs, rec: true });
    const after = await this.ls(dir);
    const left = names.filter((n) => after.entries.some((e) => e.name === n));
    if (left.length) throw new FilesError('delete', `Could not delete: ${left.join(', ')}`);
  }

  /** SHA-384 of a remote file, computed by the agent (the only hash the protocol offers). null when unavailable. */
  async remoteHash(dir: string, name: string): Promise<string | null> {
    this.hashTimedOut = false;
    try {
      const r = await this.request({ action: 'uploadhash', path: dir, name }, this.hashTimeoutMs);
      return typeof r.hash === 'string' && r.hash ? r.hash.toLowerCase() : null;
    } catch (e) {
      if (e instanceof FilesError && e.code === 'closed') throw e;
      if (e instanceof FilesError && e.code === 'timeout') this.hashTimedOut = true;
      return null;
    }
  }

  // ---- upload -------------------------------------------------------------------------------------------------

  upload(localPath: string, remoteDir: string, name: string, o: TransferOpts = {}): Promise<TransferResult> {
    return this.exclusive(() => this.doUpload(localPath, remoteDir, name, o));
  }

  private async doUpload(localPath: string, remoteDir: string, name: string, o: TransferOpts): Promise<TransferResult> {
    const sig = o.signal;
    if (sig?.aborted) throw new FilesError('cancelled', 'Cancelled');
    if (!validName(name)) throw new FilesError('name', 'Invalid remote file name');
    const st = await fs.promises.stat(localPath);
    if (!st.isFile()) throw new FilesError('local', 'Not a regular file');
    const size = st.size, reqid = this.id();
    const inbox = new Inbox(); this.inbox = inbox;
    const onAbort = () => inbox.push({ action: '__abort' });
    sig?.addEventListener('abort', onAbort);
    const h256 = crypto.createHash('sha256'), h384 = crypto.createHash('sha384');
    let opened = false, doneSent = false, finished = false;
    const sizes: number[] = []; let acked = 0, agentRejected = false;
    const take = async (): Promise<any> => {
      const m = await inbox.next(60000);
      if (m.action === '__abort') throw new FilesError('cancelled', 'Cancelled');
      if (m.action === 'uploaderror') { agentRejected = true; throw new FilesError('remote', 'The device could not write the file (permission, disk full or bad path)'); }
      if (m.action === 'uploadcancel') throw new FilesError('remote', 'Upload cancelled by device');
      if (m.action === 'uploadack') { acked += sizes.shift() || 0; o.onProgress?.(acked, size); }
      return m;
    };
    try {
      this.t.sendJson({ action: 'upload', reqid, path: remoteDir, name, size });
      opened = true; // from here the agent may hold a partial file
      for (;;) { const m = await take(); if (m.action === 'uploadstart') break; }
      const rs = fs.createReadStream(localPath, { highWaterMark: CHUNK });
      try {
        for await (const chunk of rs as AsyncIterable<Buffer>) {
          while (sizes.length >= UP_WINDOW) await take();
          if (sig?.aborted) throw new FilesError('cancelled', 'Cancelled');
          h256.update(chunk); h384.update(chunk);
          // Escape rule: the agent treats a leading 0x00 as an escape byte and a leading '{' as JSON.
          this.t.sendBinary(chunk[0] === 0x00 || chunk[0] === 0x7b ? Buffer.concat([Buffer.from([0]), chunk]) : chunk);
          sizes.push(chunk.length);
        }
      } finally { rs.destroy(); }
      while (sizes.length) await take();
      this.t.sendJson({ action: 'uploaddone', reqid });
      doneSent = true;
      for (;;) { const m = await take(); if (m.action === 'uploaddone') break; }
      finished = true;
    } catch (e) {
      if (opened && !doneSent && !this.closed && !agentRejected) await this.abortUpload(reqid, inbox);
      throw e;
    } finally {
      sig?.removeEventListener('abort', onAbort);
      this.inbox = null;
    }
    const res: TransferResult = { size, sha256: h256.digest('hex'), sha384: h384.digest('hex'), verified: 'none' };
    if (finished && o.verify !== false) {
      try { await this.verifyUpload(remoteDir, name, res); }
      catch (e) { throw e; }
      if (sig?.aborted) { await this.remove(remoteDir, [name]).catch(() => undefined); throw new FilesError('cancelled', 'Cancelled'); }
    }
    return res;
  }

  /** Ask the agent to close and delete the partial file, and wait for its echo so no stale acks leak into the next transfer. */
  private async abortUpload(reqid: string, inbox: Inbox) {
    try {
      this.t.sendJson({ action: 'uploadcancel', reqid });
      const end = Date.now() + 4000;
      while (Date.now() < end) {
        const m = await inbox.next(Math.max(100, end - Date.now()));
        if (m.action === 'uploadcancel' || m.action === 'uploaderror') return;
      }
    } catch { /* tunnel gone or no echo (nothing was open) */ }
  }

  private async verifyUpload(dir: string, name: string, r: TransferResult) {
    const ent = (await this.ls(dir)).entries.find((e) => e.name === name);
    if (!ent || ent.size !== r.size) throw new FilesError('verify', `Size mismatch after upload (device reports ${ent ? ent.size : 'no file'}, expected ${r.size})`);
    const h = await this.remoteHash(dir, name);
    if (h === null) { r.verified = 'size'; if (this.hashTimedOut) r.warning = 'Hash check timed out; size verified only'; return; }
    if (h !== r.sha384) throw new FilesError('verify', 'SHA-384 mismatch after upload');
    r.verified = 'sha384';
  }

  // ---- download -----------------------------------------------------------------------------------------------

  download(remotePath: string, localPath: string, o: TransferOpts & { size?: number } = {}): Promise<TransferResult> {
    return this.exclusive(() => this.doDownload(remotePath, localPath, o));
  }

  private async doDownload(remotePath: string, localPath: string, o: TransferOpts & { size?: number }): Promise<TransferResult> {
    const sig = o.signal;
    if (sig?.aborted) throw new FilesError('cancelled', 'Cancelled');
    const dir = rdirname(remotePath), name = remotePath.slice(dir.length).replace(/^[\\/]+/, '');
    const part = path.join(path.dirname(localPath), `.bgpart-${crypto.randomBytes(6).toString('hex')}`); // short: remote names up to 255 bytes must not overflow NAME_MAX
    const id = this.id();
    const inbox = new Inbox(); this.inbox = inbox;
    const onAbort = () => inbox.push({ action: '__abort' });
    sig?.addEventListener('abort', onAbort);
    const h256 = crypto.createHash('sha256'), h384 = crypto.createHash('sha384');
    let fh: fs.promises.FileHandle | null = null, got = 0, started = false, last = false;
    const total = o.size ?? 0;
    try {
      this.t.sendJson({ action: 'download', sub: 'start', id, path: remotePath });
      started = true;
      for (;;) {
        const m = await inbox.next(60000);
        if (m.action === '__abort') throw new FilesError('cancelled', 'Cancelled');
        if (m.action === 'download' && m.id === id) {
          if (m.sub === 'cancel') { started = false; throw new FilesError('remote', 'The device could not open the file'); }
          if (m.sub === 'start') break;
        }
      }
      fh = await fs.promises.open(part, 'w');
      // meshcore.js:4271-4280 sends exactly ONE block per startack/ack message regardless of 'ack' (the documented credit is not honoured),
      // so prime the pipeline with startack plus DL_WINDOW-1 plain acks, then keep it full by acking each received block.
      this.t.sendJson({ action: 'download', sub: 'startack', id, ack: DL_WINDOW });
      for (let i = 1; i < DL_WINDOW; i++) this.t.sendJson({ action: 'download', sub: 'ack', id });
      while (!last) {
        const m = await inbox.next(60000);
        if (m.action === '__abort') throw new FilesError('cancelled', 'Cancelled');
        if (m.action === 'download' && m.id === id && m.sub === 'cancel') { started = false; throw new FilesError('remote', 'Download cancelled by device'); }
        if (m.action !== '__block') continue;
        const d: Buffer = m.data;
        if (d.length) { await fh.write(d, 0, d.length, null); h256.update(d); h384.update(d); got += d.length; }
        o.onProgress?.(got, total || got);
        if (m.last) last = true; else this.t.sendJson({ action: 'download', sub: 'ack', id });
      }
      await fh.close(); fh = null;
    } catch (e) {
      if (fh) await fh.close().catch(() => undefined);
      if (started && !last && !this.closed) await this.stopDownload(id, dir, inbox);
      await fs.promises.rm(part, { force: true }).catch(() => undefined);
      throw e;
    } finally {
      sig?.removeEventListener('abort', onAbort);
      this.inbox = null;
    }
    const res: TransferResult = { size: got, sha256: h256.digest('hex'), sha384: h384.digest('hex'), verified: 'none' };
    try {
      if (o.verify !== false) {
        const ent = (await this.ls(dir).catch(() => null))?.entries.find((e) => e.name === name);
        if (ent && ent.size !== got) throw new FilesError('verify', `Size mismatch after download (device ${ent.size}, received ${got})`);
        const h = await this.remoteHash(dir, name);
        if (h !== null) { if (h !== res.sha384) throw new FilesError('verify', 'SHA-384 mismatch after download'); res.verified = 'sha384'; }
        else { if (ent) res.verified = 'size'; if (this.hashTimedOut) res.warning = 'Hash check timed out; size verified only'; }
      }
      if (sig?.aborted) throw new FilesError('cancelled', 'Cancelled');
      await fs.promises.rename(part, localPath);
    } catch (e) { await fs.promises.rm(part, { force: true }).catch(() => undefined); throw e; }
    return res;
  }

  /** Stop an in-flight download. The agent ignores 'cancel' and only honours 'stop'; blocks already queued are drained with an ls barrier. */
  private async stopDownload(id: string, dir: string, _inbox: Inbox) {
    try {
      this.t.sendJson({ action: 'download', sub: 'stop', id });
      await this.request({ action: 'ls', path: dir || '/' }, 8000); // replies are ordered: everything before this reply was stale
    } catch { /* tunnel gone */ }
  }
}
