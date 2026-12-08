import * as fs from 'fs';
import * as path from 'path';

// Small non-secret preferences (clipboard sync on/off, remembered desktop window bounds). Plain JSON in userData.
// Nothing here is a credential or clipboard content; device ids are only used as keys for window bounds.

export interface Bounds { x: number; y: number; width: number; height: number }
export interface SavedBounds extends Bounds { maximized?: boolean }
interface PrefsFile { clipSync?: boolean; bounds?: Record<string, SavedBounds> }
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
