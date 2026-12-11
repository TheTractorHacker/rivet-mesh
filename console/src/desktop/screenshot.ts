// Screenshot of the remote desktop canvas, saved to a file the technician picks. Pure helpers (file name, payload check) kept apart
// from Electron so they are unit tested. The image never goes to a log, a report or the clipboard.

export const MAX_SHOT_BYTES = 64 * 1024 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pad = (n: number) => String(n).padStart(2, '0');

/** "Desktop-<device>-2026-12-10-14-05-09.png", safe on Windows, macOS and Linux. */
export function screenshotName(device: string, d: Date = new Date()): string {
  const dev = String(device || 'device').normalize('NFKC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, '-').replace(/^[.\-_]+|[.\s]+$/g, '').slice(0, 60) || 'device';
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  return `Desktop-${dev}-${ts}.png`;
}

/** The renderer hands over PNG bytes. Anything else (wrong type, empty, too large, not a PNG) is refused. */
export function checkShot(data: unknown): Buffer | null {
  let b: Buffer;
  if (data instanceof ArrayBuffer) b = Buffer.from(data);
  else if (ArrayBuffer.isView(data)) b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  else return null;
  if (b.length < 16 || b.length > MAX_SHOT_BYTES) return null;
  for (let i = 0; i < PNG.length; i++) if (b[i] !== PNG[i]) return null;
  return b;
}
