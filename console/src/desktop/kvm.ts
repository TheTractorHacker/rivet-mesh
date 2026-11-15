// KVM (tunnel protocol 2) wire codec. Formats: docs/PROTOCOL.md section 5 (agent-desktop-0.0.2.js, agent-redir-ws-0.1.1.js:196-250).
// All frames are big-endian [cmd:u16][size:u16][payload], size includes the 4 header bytes.

export const Cmd = {
  Key: 1, Mouse: 2, Tile: 3, Compression: 5, Refresh: 6, ScreenSize: 7, Pause: 8, CtrlAltDel: 10,
  GetDisplays: 11, SetDisplay: 12, InitTouch: 14, Message: 17, KeyState: 18, Jumbo: 27, KeyUnicode: 85,
  Alert: 65, DisplayGeometry: 82, InputLock: 87, MouseCursor: 88,
} as const;

export const MouseBtn = { None: 0x00, Left: 0x02, Right: 0x08, Middle: 0x20 } as const;
export type MouseKind = 'move' | 'down' | 'up' | 'dblclick' | 'wheel';

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const clamp16 = (n: number) => Math.max(0, Math.min(65535, Math.round(n)));

export const kvm = {
  compression(type: number, quality: number, scale: number, timer: number) {
    return Buffer.from([0, Cmd.Compression, 0, 10, type & 0xff, quality & 0xff, ...u16(scale), ...u16(timer)]);
  },
  pause(paused: boolean) { return Buffer.from([0, Cmd.Pause, 0, 5, paused ? 1 : 0]); },
  refresh() { return Buffer.from([0, Cmd.Refresh, 0, 4]); },
  ctrlAltDel() { return Buffer.from([0, Cmd.CtrlAltDel, 0, 4]); },
  getDisplays() { return Buffer.from([0, Cmd.GetDisplays, 0, 4]); },
  setDisplay(n: number) { return Buffer.from([0, Cmd.SetDisplay, 0, 6, ...u16(n)]); },
  inputLock(code: 0 | 1 | 2) { return Buffer.from([0, Cmd.InputLock, 0, 5, code]); },
  initTouch() { return Buffer.from([0, Cmd.InitTouch, 0, 4]); },
  /** act: 0 down, 1 up, 3 extended up, 4 extended down (AD:SendKeyMsgKC). */
  key(act: number, vk: number) { return Buffer.from([0, Cmd.Key, 0, 6, act, vk & 0xff]); },
  keyUnicode(act: 0 | 1, ch: number) { return Buffer.from([0, Cmd.KeyUnicode, 0, 7, act, ...u16(ch)]); },
  /** Mouse position is in remote screen pixels. `delta` is signed (wheel notch = 120). */
  mouse(kind: MouseKind, x: number, y: number, button = 0, delta = 0) {
    const X = clamp16(x), Y = clamp16(y);
    if (kind === 'wheel') {
      const d = Math.max(-32768, Math.min(32767, Math.round(delta))) & 0xffff;
      return Buffer.from([0, Cmd.Mouse, 0, 12, 0, 0, ...u16(X), ...u16(Y), ...u16(d)]);
    }
    let flags = 0;
    if (kind === 'down') flags = button;
    else if (kind === 'up') flags = (button * 2) & 0xff;
    else if (kind === 'dblclick') flags = 0x88;
    return Buffer.from([0, Cmd.Mouse, 0, 10, 0, flags, ...u16(X), ...u16(Y)]);
  },
};

export interface KvmPacket { cmd: number; size: number; data: Buffer }

/**
 * Reassembles agent packets. The agent pads packets to 8 bytes, so trim to `size`; accumulate only when a packet is
 * genuinely short; jumbo (cmd 27, size 8) wraps a large packet whose 24-bit length is at bytes 5-7 and whose real
 * header starts at offset 8.
 */
/** Largest reassembled packet we accept (jumbo tiles are legitimately a few MB at most). */
export const MAX_PACKET = 8 * 1024 * 1024;
export class KvmError extends Error {}

export class KvmDecoder {
  private acc: Buffer[] = []; private accLen = 0; private accCmd = 0; private accSize = 0;
  private head: Buffer | null = null; // a chunk too short to hold a (jumbo) header, completed by the next chunk
  constructor(private onPacket: (p: KvmPacket) => void) {}

  /** Throws KvmError for an impossible stream (oversized/undersized packet); the caller should drop the session. */
  feed(buf: Buffer) {
    if (this.accLen) {
      this.acc.push(buf); this.accLen += buf.length;
      if (this.accLen >= this.accSize) {
        const all = Buffer.concat(this.acc, this.accLen);
        const cmd = this.accCmd, size = this.accSize;
        this.reset();
        this.onPacket({ cmd, size, data: all.subarray(0, size) });
      }
      return;
    }
    if (this.head) { buf = Buffer.concat([this.head, buf]); this.head = null; }
    if (buf.length < 4) { this.head = buf; return; }
    let cmd = buf.readUInt16BE(0), size = buf.readUInt16BE(2);
    if (cmd === Cmd.Jumbo && size === 8) {
      if (buf.length < 10) { this.head = buf; return; }
      cmd = buf.readUInt16BE(8); size = (buf[5] << 16) | (buf[6] << 8) | buf[7]; buf = buf.subarray(8);
      if (size > MAX_PACKET) throw new KvmError(`jumbo packet of ${size} bytes exceeds the ${MAX_PACKET} byte limit`);
    }
    if (size < 4) throw new KvmError(`packet size ${size} is smaller than its header`);
    if (size > buf.length) { this.accCmd = cmd; this.accSize = size; this.accLen = buf.length; this.acc = [buf]; return; }
    this.onPacket({ cmd, size, data: size < buf.length ? buf.subarray(0, size) : buf });
  }

  private reset() { this.acc = []; this.accLen = 0; this.accCmd = 0; this.accSize = 0; this.head = null; }
}

export interface DisplayGeom { id: number; x: number; y: number; w: number; h: number }

/** cmd 82: repeated 10-byte records [id][x][y][w][h] (u16 each). */
export function parseGeometry(p: Buffer): DisplayGeom[] {
  if (p.length < 4 || (p.length - 4) % 10 !== 0) return [];
  const out: DisplayGeom[] = [];
  for (let o = 4; o + 10 <= p.length; o += 10) out.push({ id: p.readUInt16BE(o), x: p.readUInt16BE(o + 2), y: p.readUInt16BE(o + 4), w: p.readUInt16BE(o + 6), h: p.readUInt16BE(o + 8) });
  return out;
}

/** cmd 11: [count:u16] then count u16 ids then the selected id. 65535 = all displays. */
export function parseDisplays(p: Buffer): { displays: number[]; selected: number } {
  if (p.length < 6) return { displays: [], selected: 0 };
  const n = p.readUInt16BE(4);
  if (n === 0 || p.length < 8 + n * 2) return { displays: [], selected: 0 };
  const displays: number[] = [];
  for (let i = 0; i < n; i++) displays.push(p.readUInt16BE(6 + i * 2));
  return { displays, selected: p.readUInt16BE(6 + n * 2) };
}

/** Sniff the image type of a tile payload (agents may send JPEG, PNG or WebP). */
export function sniffImage(b: Buffer): string {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}
