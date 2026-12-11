// Special key combinations the browser or the local OS would swallow (Alt+Tab, Win key, Ctrl+Alt+Del ...). The technician picks one
// from the "Special keys" menu and the whole chord goes to the device as one ordered packet list: modifiers down, key down, key up,
// modifiers up. Same wire behaviour as MeshCentral's own "Send" shortcut list (views/default.handlebars deskSendKeys): shift is a plain
// key action, Alt/Ctrl/Win use the extended actions (4 down, 3 up). Not a policy bypass: DesktopSession.sendInput() still refuses
// while view only, so none of this reaches a device the technician may only watch.
import { kvm } from './kvm';

const SHIFT = 1, ALT = 2, CTRL = 8, WIN = 16;
const VK_SHIFT = 16, VK_CTRL = 17, VK_ALT = 18, VK_LWIN = 0x5b;

export interface Combo { id: string; label: string; group: 'system' | 'window' | 'keys'; flags: number; vk: number }

/** Ctrl+Alt+Del is NOT in this table: it has its own agent command (kvm.ctrlAltDel) and stays on its own button. */
export const COMBOS: readonly Combo[] = [
  { id: 'alt-tab', label: 'Alt+Tab', group: 'window', flags: ALT, vk: 9 },
  { id: 'alt-f4', label: 'Alt+F4', group: 'window', flags: ALT, vk: 0x73 },
  { id: 'alt-esc', label: 'Alt+Esc', group: 'window', flags: ALT, vk: 27 },
  { id: 'ctrl-shift-esc', label: 'Ctrl+Shift+Esc (Task Manager)', group: 'system', flags: CTRL | SHIFT, vk: 27 },
  { id: 'ctrl-esc', label: 'Ctrl+Esc (Start menu)', group: 'system', flags: CTRL, vk: 27 },
  { id: 'win', label: 'Windows key', group: 'system', flags: WIN, vk: 0 },
  { id: 'win-d', label: 'Win+D (show desktop)', group: 'system', flags: WIN, vk: 0x44 },
  { id: 'win-e', label: 'Win+E (Explorer)', group: 'system', flags: WIN, vk: 0x45 },
  { id: 'win-l', label: 'Win+L (lock)', group: 'system', flags: WIN, vk: 0x4c },
  { id: 'win-m', label: 'Win+M (minimise all)', group: 'system', flags: WIN, vk: 0x4d },
  { id: 'win-r', label: 'Win+R (Run)', group: 'system', flags: WIN, vk: 0x52 },
  { id: 'win-x', label: 'Win+X (power menu)', group: 'system', flags: WIN, vk: 0x58 },
  { id: 'win-tab', label: 'Win+Tab (Task view)', group: 'window', flags: WIN, vk: 9 },
  { id: 'win-left', label: 'Win+Left', group: 'window', flags: WIN, vk: 0x25 },
  { id: 'win-right', label: 'Win+Right', group: 'window', flags: WIN, vk: 0x27 },
  { id: 'win-up', label: 'Win+Up', group: 'window', flags: WIN, vk: 0x26 },
  { id: 'win-down', label: 'Win+Down', group: 'window', flags: WIN, vk: 0x28 },
  { id: 'esc', label: 'Esc', group: 'keys', flags: 0, vk: 27 },
  { id: 'printscreen', label: 'Print Screen', group: 'keys', flags: 0, vk: 44 },
  { id: 'alt-printscreen', label: 'Alt+Print Screen', group: 'keys', flags: ALT, vk: 44 },
  { id: 'menu', label: 'Menu key', group: 'keys', flags: 0, vk: 93 },
  { id: 'shift-f10', label: 'Shift+F10 (context menu)', group: 'keys', flags: SHIFT, vk: 0x79 },
];

export const comboById = (id: unknown): Combo | undefined => (typeof id === 'string' ? COMBOS.find((c) => c.id === id) : undefined);

/** The ordered packets for one chord. Modifiers go down shift, alt, ctrl, win and come up in the reverse order. */
export function comboPackets(c: Combo): Buffer[] {
  const down: Buffer[] = [], up: Buffer[] = [];
  if (c.flags & SHIFT) { down.push(kvm.key(0, VK_SHIFT)); up.push(kvm.key(1, VK_SHIFT)); }
  if (c.flags & ALT) { down.push(kvm.key(4, VK_ALT)); up.push(kvm.key(3, VK_ALT)); }
  if (c.flags & CTRL) { down.push(kvm.key(4, VK_CTRL)); up.push(kvm.key(3, VK_CTRL)); }
  if (c.flags & WIN) { down.push(kvm.key(4, VK_LWIN)); up.push(kvm.key(3, VK_LWIN)); }
  const out = [...down];
  if (c.vk) { out.push(kvm.key(0, c.vk), kvm.key(1, c.vk)); }
  out.push(...up.reverse());
  return out;
}

/** What the renderer is told (ids and labels only). */
export const comboList = () => COMBOS.map((c) => ({ id: c.id, label: c.label, group: c.group }));
