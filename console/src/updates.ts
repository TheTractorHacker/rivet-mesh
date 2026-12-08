// "Check for updates": the decision logic, separate from Electron so it can be tested.
//
// Updates are OFF in every build that was not packaged with a feed (docs/PACKAGING.md): the feed is the generic provider URL that
// electron-builder writes into resources/app-update.yml when RIVET_UPDATE_URL was set at BUILD time. This module never invents a
// feed and never installs anything; the technician always chooses (download, then restart).

export type UpdateAvailability =
  | { kind: 'unpackaged'; message: string }
  | { kind: 'nofeed'; message: string }
  | { kind: 'ready' };

export const NO_FEED_MESSAGE = 'Updates are not set up for this build. Rivet Console was installed without an update feed, so it cannot check for newer versions. Ask your administrator for a newer installer.';
export const UNPACKAGED_MESSAGE = 'Update checks only work in an installed copy of Rivet Console.';

export function updateAvailability(o: { isPackaged: boolean; feedFileExists: boolean }): UpdateAvailability {
  if (!o.isPackaged) return { kind: 'unpackaged', message: UNPACKAGED_MESSAGE };
  if (!o.feedFileExists) return { kind: 'nofeed', message: NO_FEED_MESSAGE };
  return { kind: 'ready' };
}

export interface UpdaterLike {
  checkForUpdates(): Promise<{ updateInfo?: { version?: string } } | null | undefined>;
}
export interface CheckResult { status: 'unavailable' | 'uptodate' | 'available' | 'error'; message: string; version?: string }

/** Runs one manual check. Never throws; the message is safe to show to the technician. */
export async function checkNow(av: UpdateAvailability, current: string, getUpdater: () => UpdaterLike): Promise<CheckResult> {
  if (av.kind !== 'ready') return { status: 'unavailable', message: av.message };
  try {
    const r = await getUpdater().checkForUpdates();
    const v = r?.updateInfo?.version;
    if (v && v !== current && isNewer(v, current)) return { status: 'available', version: v, message: `Version ${v} is available.` };
    return { status: 'uptodate', message: `Rivet Console ${current} is up to date.` };
  } catch {
    return { status: 'error', message: 'Could not reach the update server. Check your connection and try again.' };
  }
}

/** Semver-ish comparison (numeric core, pre-release lower than release). Enough for "is the feed's version newer". */
export function isNewer(a: string, b: string): boolean {
  const p = (s: string) => { const [core, pre] = s.replace(/^v/, '').split('-', 2); return { n: core.split('.').map((x) => parseInt(x, 10) || 0), pre: pre ?? null }; };
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) { const d = (x.n[i] || 0) - (y.n[i] || 0); if (d) return d > 0; }
  if (x.pre === y.pre) return false;
  if (x.pre === null) return true; if (y.pre === null) return false;
  const nx = x.pre.split('.'), ny = y.pre.split('.');
  for (let i = 0; i < Math.max(nx.length, ny.length); i++) {
    const u = nx[i], v = ny[i]; if (u === undefined) return false; if (v === undefined) return true; if (u === v) continue;
    const un = /^\d+$/.test(u), vn = /^\d+$/.test(v);
    if (un && vn) return Number(u) > Number(v); if (un !== vn) return !un; return u > v;
  }
  return false;
}
