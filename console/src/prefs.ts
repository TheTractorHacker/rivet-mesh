import * as fs from 'fs';
import * as path from 'path';

// Small non-secret preferences (clipboard sync on/off, remembered desktop window bounds). Plain JSON in userData.
// Nothing here is a credential or clipboard content; device ids are only used as keys for window bounds.

export interface Bounds { x: number; y: number; width: number; height: number }
export interface SavedBounds extends Bounds { maximized?: boolean }
interface PrefsFile { clipSync?: boolean; bounds?: Record<string, SavedBounds>; views?: Record<string, DeviceView> }

/** Remembered remote desktop view settings, per device. Display choices only: no credentials, no clipboard, no paths. */
export interface DeviceView { preset: 'low' | 'bal' | 'sharp' | 'custom'; quality: number; scalePct: number; timer: number; type: 1 | 2 | 4; zoom: string; swapMouse: boolean; reverseWheel: boolean }
export const DEFAULT_VIEW: DeviceView = { preset: 'bal', quality: 40, scalePct: 100, timer: 50, type: 1, zoom: 'fit', swapMouse: false, reverseWheel: false };
export const ZOOMS = ['fit', 'actual', '50', '75', '125', '150', '200'];
const TIMERS = [100, 50, 33, 20];
/** Anything that is not exactly a known value falls back to the default for that field; unknown fields are dropped. */
export function sanitizeView(raw: unknown): DeviceView {
  const r: any = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_VIEW;
  const num = (v: unknown, lo: number, hi: number, def: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : def);
  return {
    preset: ['low', 'bal', 'sharp', 'custom'].includes(r.preset) ? r.preset : d.preset,
    quality: num(r.quality, 5, 100, d.quality), scalePct: num(r.scalePct, 10, 100, d.scalePct),
    timer: TIMERS.includes(r.timer) ? r.timer : d.timer, type: [1, 2, 4].includes(r.type) ? r.type : d.type,
    zoom: typeof r.zoom === 'string' && ZOOMS.includes(r.zoom) ? r.zoom : d.zoom,
    swapMouse: r.swapMouse === true, reverseWheel: r.reverseWheel === true,
  };
}
const MAX_REMEMBERED = 50;

export class Prefs {
  private data: PrefsFile = {};
  private loaded = false;
  constructor(private file: string) {}
  private load() { if (this.loaded) return; this.loaded = true; try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (j && typeof j === 'object') this.data = j; } catch { /* first run or unreadable: defaults */ } }
  private save() { try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.data)); } catch { /* preferences are best effort */ } }

  /** Automatic clipboard sync. On unless the technician switched it off. */
  clipSync(): boolean { this.load(); return this.data.clipSync !== false; }
  setClipSync(on: boolean): void { this.load(); this.data.clipSync = !!on; this.save(); }

  getView(key: string): DeviceView | undefined { this.load(); const v = this.data.views?.[key]; return v ? sanitizeView(v) : undefined; }
  setView(key: string, v: unknown): void {
    this.load(); const m = (this.data.views ??= {}); delete m[key]; m[key] = sanitizeView(v);
    for (const k of Object.keys(m).slice(0, Math.max(0, Object.keys(m).length - MAX_REMEMBERED))) delete m[k];
    this.save();
  }

  getBounds(key: string): SavedBounds | undefined {
    this.load(); const b = this.data.bounds?.[key];
    return b && [b.x, b.y, b.width, b.height].every((n) => Number.isFinite(n)) ? b : undefined;
  }
  setBounds(key: string, b: SavedBounds): void {
    this.load(); if (![b.x, b.y, b.width, b.height].every((n) => Number.isFinite(n))) return;
    const m = (this.data.bounds ??= {}); delete m[key]; m[key] = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height), ...(b.maximized ? { maximized: true } : {}) };
    for (const k of Object.keys(m).slice(0, Math.max(0, Object.keys(m).length - MAX_REMEMBERED))) delete m[k]; // oldest out
    this.save();
  }
}

/**
 * Where to put a window: the remembered bounds if they still land on a connected display (a monitor that was unplugged since
 * must not leave the window off-screen), else the default size centred on the primary display.
 */
export function fitBounds(saved: SavedBounds | undefined, workAreas: Bounds[], def: { width: number; height: number }, min = { width: 640, height: 400 }): { bounds: Partial<Bounds> & { width: number; height: number }; maximized: boolean } {
  const primary = workAreas[0];
  const dflt = (): { bounds: Partial<Bounds> & { width: number; height: number }; maximized: boolean } => ({ bounds: { width: def.width, height: def.height }, maximized: false });
  if (!saved || !primary) return dflt();
  const width = Math.max(min.width, Math.round(saved.width)), height = Math.max(min.height, Math.round(saved.height));
  // At least a 120x60 corner of the title area must be on some display, so the window can always be grabbed.
  const grab = { x: saved.x + 40, y: saved.y, w: Math.min(width - 40, 120), h: 60 };
  const visible = workAreas.some((a) => grab.x < a.x + a.width && grab.x + grab.w > a.x && grab.y >= a.y - 8 && grab.y < a.y + a.height - 30);
  if (!visible) return { bounds: { width: Math.min(width, primary.width), height: Math.min(height, primary.height) }, maximized: !!saved.maximized };
  return { bounds: { x: Math.round(saved.x), y: Math.round(saved.y), width, height }, maximized: !!saved.maximized };
}
