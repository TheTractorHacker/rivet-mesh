// Direct-mode policy (contract 6.1). Direct mode = the normal sign-in screen and device list using the technician's own Mesh
// credentials. It is OFF unless machine policy says otherwise. A per-user setting is deliberately not used.
//   Windows: HKLM\Software\RivetConsole  AllowDirectMode (REG_DWORD) = 1
//   Development (app not packaged only): a dev flag read from a module that is NOT shipped in the package (see launch/devhooks.ts)
// The registry is read through an asynchronous `reg query` child process with a timeout; it never blocks the main process.
// Absent value, any error, a timeout or any value other than 1 means OFF.
import { execFile } from 'child_process';
import * as fs from 'fs';

export const POLICY_KEY = 'HKLM\\Software\\RivetConsole';
export const POLICY_VALUE = 'AllowDirectMode';

/** Parse `reg query` output. Only a REG_DWORD of exactly 1 enables direct mode. */
export function parseRegQuery(out: string): boolean {
  const m = /^\s*AllowDirectMode\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$/im.exec(out);
  if (!m) return false;
  return Number(m[1]) === 1;
}

/**
 * The ONLY binary ever run for the registry lookup. A fixed absolute path: never derived from SystemRoot, windir, PATH or any other
 * environment value, because the technician controls their own environment (a fake reg.exe could answer "1"). If the file is not there
 * the answer is OFF (fail closed). The environment given to the child is also fixed.
 */
export const REG_EXE = 'C:\\Windows\\System32\\reg.exe';
export const REG_ENV: NodeJS.ProcessEnv = { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows' };

type ExecFileFn = (file: string, args: string[], opts: { timeout: number; windowsHide: boolean; maxBuffer: number; env: NodeJS.ProcessEnv }, cb: (err: Error | null, stdout: string | Buffer) => void) => unknown;

export interface PolicyDeps {
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  /** Only consulted for the development flag; never for locating reg.exe. */
  env?: NodeJS.ProcessEnv;
  /** Replaceable for tests: runs `reg` and resolves with stdout (rejects on error/timeout). Bypasses execFile/exists. */
  runReg?: () => Promise<string>;
  /** Replaceable for tests: the spawn function used to run REG_EXE. */
  execFile?: ExecFileFn;
  /** Replaceable for tests: does this file exist? */
  exists?: (file: string) => boolean;
  timeoutMs?: number;
}

function defaultRunReg(d: PolicyDeps): Promise<string> {
  const exists = d.exists ?? ((f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  if (!exists(REG_EXE)) return Promise.reject(new Error('reg.exe not found')); // fail closed
  const run = (d.execFile ?? (execFile as unknown as ExecFileFn));
  return new Promise((resolve, reject) => {
    run(REG_EXE, ['query', POLICY_KEY, '/v', POLICY_VALUE], { timeout: d.timeoutMs ?? 4000, windowsHide: true, maxBuffer: 64 * 1024, env: REG_ENV }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/** Development-only flag. Lives in a module that is excluded from the packaged app, so the flag name is absent from release builds. */
function devDirectFlag(env: NodeJS.ProcessEnv): boolean {
  try { return (require('./launch/devhooks') as typeof import('./launch/devhooks')).devDirect(env); } catch { return false; }
}

export async function readDirectMode(d: PolicyDeps): Promise<boolean> {
  if (!d.isPackaged && devDirectFlag(d.env ?? process.env)) return true; // development builds only
  if ((d.platform ?? process.platform) !== 'win32') return false;
  try { return parseRegQuery(await (d.runReg ?? (() => defaultRunReg(d)))()); } catch { return false; }
}
