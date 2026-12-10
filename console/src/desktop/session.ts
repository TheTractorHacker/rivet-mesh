import { EventEmitter } from 'events';
import { MeshClient, MeshError } from '../mesh';
import { openTunnel, Tunnel, Proto } from '../tunnel';
import { Cmd, KvmDecoder, KvmError, KvmPacket, kvm, parseDisplays, parseGeometry, sniffImage, MouseKind, DisplayGeom } from './kvm';
import { KeyTranslator, KeyInput } from './keymap';
import { comboById, comboPackets } from './specialkeys';

// Node rights (docs/PROTOCOL.md section 3, canonical meshuser.js:40-63).
export const Rights = { REMOTECONTROL: 8, REMOTEVIEWONLY: 0x100, NODESKTOP: 0x10000, ADMIN: 0xffffffff } as const;

/** Derive desktop capability from a node rights bitmask. `undefined` = unknown, assume full control. */
export function desktopRights(rights?: number): { allowed: boolean; viewOnly: boolean } {
  if (rights === undefined || rights === null) return { allowed: true, viewOnly: false };
  const r = rights >>> 0;
  if (r === Rights.ADMIN) return { allowed: true, viewOnly: false };
  if (r & Rights.NODESKTOP) return { allowed: false, viewOnly: false };
  if (r & Rights.REMOTECONTROL) return { allowed: true, viewOnly: !!(r & Rights.REMOTEVIEWONLY) };
  if (r & Rights.REMOTEVIEWONLY) return { allowed: true, viewOnly: true };
  return { allowed: false, viewOnly: false };
}

/** Largest remote screen we will size a canvas for (a hostile agent must not be able to demand gigabytes). */
export const MAX_DIM = 16384, MAX_PIXELS = 64 * 1024 * 1024;
export const FLOW_MAX_TILES = 48, FLOW_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Tile backpressure. Every tile handed to the UI is counted until the UI acknowledges it; above the limits the
 * transport is paused (Tunnel.pause() stops reading the socket, so TCP flow control throttles the agent) and
 * resumed once the UI has drained below half of them.
 */
export class TileFlow {
  private sizes: number[] = []; private bytes = 0; paused = false;
  constructor(private pause: () => void, private resume: () => void, private maxTiles = FLOW_MAX_TILES, private maxBytes = FLOW_MAX_BYTES) {}
  get inflight() { return this.sizes.length; }
  sent(size: number) {
    this.sizes.push(size); this.bytes += size;
    if (!this.paused && (this.sizes.length >= this.maxTiles || this.bytes >= this.maxBytes)) { this.paused = true; this.pause(); }
  }
  ack(n: number) {
    n = Math.min(Math.max(0, Math.floor(n) || 0), this.sizes.length);
    for (let i = 0; i < n; i++) this.bytes -= this.sizes[i];
    this.sizes.splice(0, n);
    if (this.paused && this.sizes.length <= this.maxTiles / 2 && this.bytes <= this.maxBytes / 2) { this.paused = false; this.resume(); }
  }
  reset() { this.sizes = []; this.bytes = 0; if (this.paused) { this.paused = false; this.resume(); } }
}

export interface DesktopSettings { type: 1 | 2 | 3 | 4; quality: number; scalePct: number; timer: number }
export const DEFAULT_SETTINGS: DesktopSettings = { type: 1, quality: 40, scalePct: 100, timer: 50 };

export interface DesktopOptions {
  viewOnly?: boolean;
  settings?: Partial<DesktopSettings>;
  /** Sent in the relay options JSON (e.g. consent flags, tsid, autolock). */
  tunnelOptions?: Record<string, unknown>;
  /** Test hook. */
  tunnelFactory?: (c: MeshClient, nodeid: string, proto: number, opts?: Record<string, unknown>) => Promise<Tunnel>;
}

/**
 * Events:
 *  'state'    ('connecting'|'waiting'|'connected'|'closed', detail?)
 *  'screen'   ({w,h})            remote screen size changed (reset canvas)
 *  'tile'     ({x,y,mime,data})  one image tile, in arrival order
 *  'displays' ({displays,selected,geometry})
 *  'message'  (string)           agent alert / KVM message (cmd 17, 65)
 *  'inputlock'(boolean)          remote input lock state
 *  'keystate' (number)           1 NumLock, 2 ScrollLock, 4 CapsLock
 *  'cursor'   (number)           remote cursor index (cmd 88)
 *  'rtt'      (number)           round trip in ms (probe every 10 s)
 *  'consent'  (string)           text the agent shows while waiting for end-user consent
 */
export class DesktopSession extends EventEmitter {
  private tunnel?: Tunnel;
  private rttTimer?: NodeJS.Timeout;
  rtt = -1; // last measured round trip in ms, -1 = none yet
  startedAt = 0;
  private decoder = new KvmDecoder((p) => this.onPacket(p));
  private keys = new KeyTranslator();
  private flow = new TileFlow(() => this.tunnel?.pause?.(), () => this.tunnel?.resume?.());
  settings: DesktopSettings;
  viewOnly: boolean;
  width = 0; height = 0;
  displays: number[] = []; selectedDisplay = 0; geometry: DisplayGeom[] = [];
  tiles = 0; bytes = 0;
  state: 'idle' | 'connecting' | 'waiting' | 'connected' | 'closed' = 'idle';

  constructor(private client: MeshClient, public readonly nodeid: string, private opts: DesktopOptions = {}) {
    super();
    this.settings = { ...DEFAULT_SETTINGS, ...(opts.settings || {}) };
    this.viewOnly = !!opts.viewOnly;
  }

  private setState(s: DesktopSession['state'], detail?: string) { this.state = s; this.emit('state', s, detail); }

  async start(): Promise<void> {
    this.setState('connecting');
    const open = this.opts.tunnelFactory || openTunnel;
    let t: Tunnel;
    try {
      t = await open(this.client, this.nodeid, Proto.Desktop, { ...(this.opts.tunnelOptions || {}) });
    } catch (e: any) {
      if (this.state !== 'closed') this.setState('closed', e?.message || 'Could not open desktop tunnel');
      throw e;
    }
    // close() ran while the tunnel was opening: never resurrect the session, release the tunnel.
    if (this.state === 'closed') { try { t.close(); } catch { /* already closed */ } return; }
    this.tunnel = t;
    t.on('binary', (b: Buffer) => {
      if (this.state === 'closed') return;
      try { this.decoder.feed(b); } catch (e: any) { this.fail(e); }
    });
    t.on('error-frame', (e: any) => this.fail(e)); // a listener threw inside the tunnel's emit
    t.on('ctrl', (m: any) => { if (this.state !== 'closed' && m && m.type === 'console' && typeof m.msg === 'string') { this.setState('waiting'); this.emit('consent', m.msg.slice(0, 2000)); } });
    t.on('close', () => { if (this.rttTimer) clearInterval(this.rttTimer); if (this.state !== 'closed') this.setState('closed', 'Connection closed'); });
    t.on('rtt', (ms: number) => { this.rtt = Math.round(ms); this.emit('rtt', this.rtt); });
    if (typeof (t as any).probeRtt === 'function') { // every 10 s like the web UI; unref'd so it never keeps the process alive
      const probe = () => { try { (t as any).probeRtt(); } catch { /* the close event reports a dead tunnel */ } };
      probe(); this.rttTimer = setInterval(probe, 10000); this.rttTimer.unref?.();
    }
    this.startedAt = Date.now();
    this.setState('connected');
  }

  /** A malformed or unprocessable frame: drop the session instead of letting an exception escape. */
  private fail(e: unknown) {
    if (this.state === 'closed') return;
    this.setState('closed', e instanceof KvmError ? `Invalid data from device (${e.message})` : 'Invalid data from device');
    try { this.tunnel?.close(); } catch { /* already closed */ }
  }

  /** The UI finished with `n` tiles (drawn or discarded); releases tunnel backpressure. */
  ackTiles(n: number) { this.flow.ack(n); }

  close() {
    if (this.state === 'closed') return;
    this.setState('closed', 'Closed');
    this.flow.reset();
    if (this.rttTimer) clearInterval(this.rttTimer);
    this.tunnel?.close();
  }

  private send(b: Buffer) { if (this.state !== 'closed') this.tunnel?.sendBinary(b); }
  private sendInput(b: Buffer): boolean { if (this.viewOnly || this.state === 'closed') return false; this.tunnel?.sendBinary(b); return true; }

  // ---- inbound -------------------------------------------------------------------------------------------------
  private onPacket(p: KvmPacket) {
    const d = p.data;
    switch (p.cmd) {
      case Cmd.Tile:
        if (d.length <= 8) return;
        this.tiles++; this.bytes += d.length; this.flow.sent(d.length);
        this.emit('tile', { x: d.readUInt16BE(4), y: d.readUInt16BE(6), mime: sniffImage(d.subarray(8)), data: d.subarray(8) });
        break;
      case Cmd.ScreenSize: {
        if (d.length < 8) return;
        const w = d.readUInt16BE(4), h = d.readUInt16BE(6);
        // 0x0 is legitimate: Windows agents report it while there is no interactive desktop yet (nobody signed in,
        // locked screen, secure desktop). Stay connected and wait; the real size arrives when a desktop exists.
        if (w === 0 || h === 0) { this.emit('message', 'Waiting for a desktop on the device (nobody signed in, or the screen is locked)...'); break; }
        if (w > MAX_DIM || h > MAX_DIM || w * h > MAX_PIXELS) throw new KvmError(`screen size ${w}x${h} out of range`);
        if (this.state === 'waiting') this.setState('connected'); // consent was given, frames flow
        this.width = w; this.height = h;
        this.emit('screen', { w: this.width, h: this.height });
        // Always (re)send settings, unpause and query lock, even if the size is unchanged (PROTOCOL.md section 5).
        this.applySettings();
        this.send(kvm.pause(false));
        this.send(kvm.inputLock(2));
        for (const b of this.keys.releaseAll(true)) this.send(b); // modifier release on screen change
        this.send(kvm.initTouch());
        this.send(kvm.getDisplays());
        break;
      }
      case Cmd.GetDisplays: {
        const r = parseDisplays(d); this.displays = r.displays; this.selectedDisplay = r.selected;
        this.emit('displays', { displays: r.displays, selected: r.selected, geometry: this.geometry });
        break;
      }
      case Cmd.DisplayGeometry:
        this.geometry = parseGeometry(d);
        this.emit('displays', { displays: this.displays, selected: this.selectedDisplay, geometry: this.geometry });
        break;
      case Cmd.Message: case Cmd.Alert: {
        const s = d.subarray(4, 4 + 2000).toString('utf8');
        this.emit('message', s[0] === '.' ? s.substring(1) : s);
        break;
      }
      case Cmd.KeyState: if (p.size === 5 && d.length >= 5) this.emit('keystate', d[4]); break;
      case Cmd.InputLock: if (p.size === 5 && d.length >= 5) this.emit('inputlock', d[4] !== 0); break;
      case Cmd.MouseCursor: if (p.size === 5 && d.length >= 5) this.emit('cursor', d[4]); break;
      default: break; // 12 set-display ack, 14/15 touch, others ignored
    }
  }

  // ---- outbound ------------------------------------------------------------------------------------------------
  applySettings(s: Partial<DesktopSettings> = {}) {
    this.settings = { ...this.settings, ...s };
    const { type, quality, scalePct, timer } = this.settings;
    const scale = Math.max(1, Math.min(1024, Math.round((scalePct / 100) * 1024)));
    this.send(kvm.compression(type, Math.max(1, Math.min(100, quality)), scale, Math.max(10, timer)));
  }
  refresh() { this.send(kvm.refresh()); }
  pause(p: boolean) { this.send(kvm.pause(p)); }
  setDisplay(n: number) { this.send(kvm.setDisplay(n)); }
  /** Lock/unlock the remote machine's physical keyboard and mouse (0 unlock, 1 lock). Needs a user with control rights. */
  setRemoteInputLock(lock: boolean) { return this.sendInput(kvm.inputLock(lock ? 1 : 0)); }
  setViewOnly(v: boolean) { this.viewOnly = v; if (v) for (const b of this.keys.releaseAll()) this.tunnel?.sendBinary(b); }

  mouse(kind: MouseKind, x: number, y: number, button: 'left' | 'middle' | 'right' | 'none' = 'none', delta = 0) {
    const btn = button === 'left' ? 0x02 : button === 'right' ? 0x08 : button === 'middle' ? 0x20 : 0;
    return this.sendInput(kvm.mouse(kind, x, y, btn, delta));
  }
  key(k: KeyInput): boolean {
    if (this.viewOnly) return false;
    for (const b of this.keys.translate(k)) this.sendInput(b);
    return true;
  }
  releaseKeys() { for (const b of this.keys.releaseAll()) this.sendInput(b); }
  ctrlAltDel() { return this.sendInput(kvm.ctrlAltDel()); }
  /** A special key chord from the Special keys menu (src/desktop/specialkeys.ts). Refused while view only, like every input. */
  sendCombo(id: unknown): boolean {
    const c = comboById(id); if (!c || this.viewOnly || this.state === 'closed') return false;
    for (const b of this.keys.releaseAll()) this.sendInput(b); // anything the technician still holds must not turn the chord into something else
    for (const b of comboPackets(c)) this.sendInput(b);
    return true;
  }
  /** Type arbitrary text through the unicode key path (used by the on-screen keyboard / paste-as-keystrokes). */
  typeText(s: string) {
    if (this.viewOnly) return false;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      // Line breaks and tabs are real keys (VK_RETURN 13, VK_TAB 9): a unicode code point 10 or 9 is not reliably treated as Enter or Tab.
      if (c === 10 || c === 13) { this.sendInput(kvm.key(0, 13)); this.sendInput(kvm.key(1, 13)); if (c === 13 && s.charCodeAt(i + 1) === 10) i++; continue; }
      if (c === 9) { this.sendInput(kvm.key(0, 9)); this.sendInput(kvm.key(1, 9)); continue; }
      this.sendInput(kvm.keyUnicode(0, c)); this.sendInput(kvm.keyUnicode(1, c));
    }
    return true;
  }
}

export { MeshError };
