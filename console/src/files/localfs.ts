// Local filesystem access for the file manager. Runs in the Electron main process only; the renderer reaches it through IPC.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validName } from './paths';

export interface LocalEntry { name: string; type: 'dir' | 'file' | 'drive'; size: number; mtime: number | null; mode: string; owner: string; path: string }
export interface LocalListing { path: string; parent: string | null; sep: string; entries: LocalEntry[] }

/** Normalise a renderer-supplied path. Rejects non-strings and NUL bytes; always returns an absolute path. */
export function normLocal(p: unknown): string {
  if (typeof p !== 'string' || p.includes('\0')) throw new Error('Invalid path');
  return path.resolve(p);
}

/** Make a remote-supplied file name safe to create locally (single component, no traversal, Windows-legal). */
export function safeLocalName(n: string): string {
  if (!validName(n)) throw new Error(`Unsafe file name: ${JSON.stringify(n)}`);
  if (process.platform === 'win32') {
    n = n.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
    if (!n || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  }
  return n;
}

/** Child path inside `dir`, guaranteed not to escape it. */
export function childPath(dir: string, name: string): string {
  const base = normLocal(dir);
  const full = path.resolve(base, safeLocalName(name));
  if (path.dirname(full) !== base) throw new Error('Path escapes target folder');
  return full;
}

let passwd: Map<number, string> | null = null;
function ownerName(uid: number): string {
  if (process.platform === 'win32') return '-';
  if (!passwd) {
    passwd = new Map();
    try { for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) { const f = l.split(':'); if (f.length > 2) passwd.set(Number(f[2]), f[0]); } } catch { /* numeric fallback */ }
  }
  return passwd.get(uid) ?? String(uid);
}

function modeString(m: number, isDir: boolean): string {
  if (process.platform === 'win32') return '-';
  const b = 'rwxrwxrwx';
  let s = isDir ? 'd' : '-';
  for (let i = 0; i < 9; i++) s += (m & (1 << (8 - i))) ? b[i] : '-';
  return s;
}

let driveCache: { at: number; roots: string[] } | null = null;
/**
 * Windows drive letters. NEVER probe synchronously: a disconnected network mapping or an empty card reader can block
 * a single call for many seconds, and a blocked main process freezes every window ("Not Responding").
 * Each probe is async with its own timeout; a drive that does not answer in time is simply left out. Cached for 15 s.
 */
export async function driveRoots(): Promise<string[]> {
  if (process.platform !== 'win32') return ['/'];
  if (driveCache && Date.now() - driveCache.at < 15000) return driveCache.roots;
  const probe = (d: string) => new Promise<string | null>((resolve) => {
    const t = setTimeout(() => resolve(null), 2000);
    fs.promises.access(d).then(() => { clearTimeout(t); resolve(d); }, () => { clearTimeout(t); resolve(null); });
  });
  const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i) + ':\\');
  const roots = (await Promise.all(letters.map(probe))).filter((d): d is string => d !== null);
  driveCache = { at: Date.now(), roots };
  return roots;
}

export function homeDir(): string { return os.homedir(); }

export async function listLocal(p: string): Promise<LocalListing> {
  if (p === '' && process.platform === 'win32') {
    return { path: '', parent: null, sep: path.sep, entries: (await driveRoots()).map((d) => ({ name: d, type: 'drive' as const, size: 0, mtime: null, mode: '-', owner: '-', path: d })) };
  }
  const dir = normLocal(p);
  const names = await fs.promises.readdir(dir);
  const entries: LocalEntry[] = [];
  for (let i = 0; i < names.length; i += 16) {
    const batch = await Promise.all(names.slice(i, i + 16).map(async (name): Promise<LocalEntry | null> => {
      const full = path.join(dir, name);
      try {
        let st = await fs.promises.lstat(full);
        if (st.isSymbolicLink()) { try { st = await fs.promises.stat(full); } catch { /* dangling: show as file */ } }
        const isDir = st.isDirectory();
        return { name, type: isDir ? 'dir' : 'file', size: isDir ? 0 : st.size, mtime: st.mtimeMs, mode: modeString(st.mode, isDir), owner: ownerName(st.uid), path: full };
      } catch { return null; }
    }));
    for (const e of batch) if (e) entries.push(e);
  }
  entries.sort((a, b) => (a.type === 'file' ? 1 : 0) - (b.type === 'file' ? 1 : 0) || a.name.localeCompare(b.name));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? (process.platform === 'win32' ? '' : null) : parent, sep: path.sep, entries };
}

export async function mkdirLocal(dir: string, name: string): Promise<void> { await fs.promises.mkdir(childPath(dir, name)); }

export async function renameLocal(dir: string, oldName: string, newName: string): Promise<void> {
  const from = childPath(dir, oldName), to = childPath(dir, newName);
  if (await fs.promises.access(to).then(() => true, () => false)) throw new Error(`"${newName}" already exists`);
  await fs.promises.rename(from, to);
}

export async function deleteLocal(dir: string, names: string[]): Promise<void> {
  for (const n of names) await fs.promises.rm(childPath(dir, n), { recursive: true, force: false });
}
