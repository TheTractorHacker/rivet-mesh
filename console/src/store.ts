import { app, safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

// Credentials are encrypted with the OS keychain (DPAPI / Keychain / libsecret) via safeStorage.
// If encryption is unavailable we refuse to persist anything rather than fall back to plaintext.
const file = () => path.join(app.getPath('userData'), 'credentials.bin');

export function canPersist(): boolean { return safeStorage.isEncryptionAvailable(); }

export function saveCredentials(data: { server: string; user: string; pass: string }): boolean {
  if (!canPersist()) return false;
  fs.writeFileSync(file(), safeStorage.encryptString(JSON.stringify(data)), { mode: 0o600 });
  return true;
}

export function loadCredentials(): { server: string; user: string; pass: string } | null {
  try {
    if (!canPersist() || !fs.existsSync(file())) return null;
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(file())));
  } catch { return null; }
}

export function clearCredentials(): void { try { fs.unlinkSync(file()); } catch { /* none */ } }

// Pinned server certificate hashes (SHA-384). Not secret, so kept in plain JSON.
const pinFile = () => path.join(app.getPath('userData'), 'pins.json');
export function getPin(server: string): string | undefined {
  try { return JSON.parse(fs.readFileSync(pinFile(), 'utf8'))[new URL(server).host]; } catch { return undefined; }
}
export function setPin(server: string, hash: string): void {
  let pins: Record<string, string> = {};
  try { pins = JSON.parse(fs.readFileSync(pinFile(), 'utf8')); } catch { /* first pin */ }
  pins[new URL(server).host] = hash;
  fs.writeFileSync(pinFile(), JSON.stringify(pins, null, 2));
}
