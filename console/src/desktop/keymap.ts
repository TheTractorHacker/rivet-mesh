// Browser KeyboardEvent -> Windows virtual-key codes. The MeshCentral agent expects Windows VK codes on every
// platform (the Linux/macOS agents translate them), so the table is platform independent; it is keyed on
// event.code (physical key) so it works for any local keyboard layout. Source: agent-desktop-0.0.2.js:331-402.
import { kvm } from './kvm';

const TABLE: Record<string, number> = {
  Pause: 19, CapsLock: 20, Space: 32, Quote: 222, Minus: 189, NumpadMultiply: 106, NumpadAdd: 107, PrintScreen: 44,
  Comma: 188, NumpadSubtract: 109, NumpadDecimal: 110, Period: 190, Slash: 191, NumpadDivide: 111, Semicolon: 186,
  Equal: 187, BracketLeft: 219, Backslash: 220, BracketRight: 221, ContextMenu: 93, Backquote: 192, NumLock: 144,
  ScrollLock: 145, Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, Escape: 27, Delete: 46, Home: 36, PageUp: 33,
  PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, End: 35, Insert: 45,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
  ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18,
  MetaLeft: 91, MetaRight: 92, OSLeft: 91, OSRight: 92, VolumeMute: 181, IntlBackslash: 226,
};

export function vkFromCode(code: string): number | undefined {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  if (/^Numpad[0-9]$/.test(code)) return code.charCodeAt(6) + 48; // VK_NUMPAD0 = 96
  return TABLE[code];
}

export interface KeyInput { code: string; key: string; down: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean; altGr?: boolean }

/**
 * Stateful translator: tracks which remote keys are down so we can release them (window blur, screen change).
 * Printable characters without Ctrl/Alt/Meta go through the unicode key path (layout independent, so what the
 * technician types is what appears); everything else is sent as a VK code.
 */
export class KeyTranslator {
  private down = new Map<string, Buffer>(); // code -> packet that releases it
  translate(k: KeyInput): Buffer[] {
    const printable = typeof k.key === 'string' && k.key.length === 1 && !k.meta && (k.altGr ? true : !k.ctrl && !k.alt);
    // AltGr (reported by Chromium as ctrl+alt plus the AltGraph modifier) produces a real character: send it as unicode.
    if (printable) {
      const ch = k.key.charCodeAt(0);
      if (k.down) { this.down.set(k.code, kvm.keyUnicode(1, ch)); return [kvm.keyUnicode(0, ch)]; }
      const rel = this.down.get(k.code); this.down.delete(k.code);
      return [rel || kvm.keyUnicode(1, ch)];
    }
    const vk = vkFromCode(k.code);
    if (vk === undefined) return [];
    if (k.down) { this.down.set(k.code, kvm.key(1, vk)); return [kvm.key(0, vk)]; }
    this.down.delete(k.code);
    return [kvm.key(1, vk)];
  }
  /** Packets that release everything currently held (plus the usual modifiers, as the web client does on resize). */
  releaseAll(includeModifiers = false): Buffer[] {
    const out = [...this.down.values()]; this.down.clear();
    if (includeModifiers) for (const vk of [16, 17, 18, 91, 92]) out.push(kvm.key(1, vk));
    return out;
  }
}
