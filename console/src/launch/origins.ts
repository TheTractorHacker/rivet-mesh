// Trusted Rivet origins, and the native confirmation dialogs that create that trust.
// The store is plain JSON in userData (not secret): { origin, meshHost, meshDomain, certPin?, approvedAt } per approved origin.
// Three approval steps (contract 1 step 4 and 6), each BEFORE the thing it guards:
//   (a) BEFORE anything is sent to Rivet: "Allow Rivet at <origin> to open remote sessions?"
//   (b) AFTER redeem, with no network use at all: confirm (Rivet origin, Mesh host, Mesh domain), using only the strings Core supplied.
//   (c) only after (b), and only if the Mesh certificate is not publicly trusted: confirm its SHA-384 fingerprint (trust on first use).
// Changing host/domain/certificate later means asking again.
// Electron is required lazily so the store itself can be unit-tested under plain Node.
import * as fs from 'fs';
import * as path from 'path';

export interface TrustedOrigin { origin: string; meshHost?: string; meshDomain?: string; certPin?: string; approvedAt: string }

export class OriginStore {
  private cache: TrustedOrigin[] | null = null;
  constructor(private file: string) {}

  private load(): TrustedOrigin[] {
    if (this.cache) return this.cache;
    let list: TrustedOrigin[] = [];
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (j && Array.isArray(j.origins)) list = j.origins.filter((o: any) => o && typeof o.origin === 'string' && typeof o.approvedAt === 'string').map((o: any) => ({
        origin: o.origin, approvedAt: o.approvedAt,
        ...(typeof o.meshHost === 'string' ? { meshHost: o.meshHost } : {}), ...(typeof o.meshDomain === 'string' ? { meshDomain: o.meshDomain } : {}),
        ...(typeof o.certPin === 'string' ? { certPin: o.certPin } : {}),
      }));
    } catch { /* missing or corrupt: nothing is trusted */ }
    return (this.cache = list);
  }
  /** Atomic write: temp file in the same directory, then rename. */
  private save(list: TrustedOrigin[]): void {
    this.cache = list;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, origins: list }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get(origin: string): TrustedOrigin | undefined { return this.load().find((o) => o.origin === origin); }
  isTrusted(origin: string): boolean { return !!this.get(origin); }
  list(): TrustedOrigin[] { return this.load().slice(); }

  /** Step (a): the user approved this Rivet origin. Re-approving keeps an existing Mesh pin. */
  approveOrigin(origin: string, now = new Date()): void {
    if (this.get(origin)) return;
    this.save([...this.load(), { origin, approvedAt: now.toISOString() }]);
  }
  /** True when this exact (host, domain) pair is already pinned for the origin AND (if a certificate pin is needed) it still matches. */
  isMeshPinned(origin: string, meshHost: string, meshDomain: string, certHash?: string): boolean {
    const o = this.get(origin);
    if (!o || o.meshHost !== meshHost || o.meshDomain !== meshDomain) return false;
    return certHash === undefined || o.certPin === certHash; // certHash given only when the Mesh certificate is not publicly trusted
  }
  /** (host, domain) already approved for this origin (certificate not considered). */
  isMeshHostPinned(origin: string, meshHost: string, meshDomain: string): boolean {
    const o = this.get(origin);
    return !!o && o.meshHost === meshHost && o.meshDomain === meshDomain;
  }
  /** True when no certificate pin is needed (publicly trusted) or the pinned one still matches. */
  isCertPinned(origin: string, certHash?: string): boolean { return certHash === undefined || this.get(origin)?.certPin === certHash; }
  /** Step (b): the user approved this Mesh host and domain. A certificate pin is kept only if host and domain did not change. */
  pinMeshHost(origin: string, meshHost: string, meshDomain: string): void {
    const cur = this.get(origin);
    const keep = cur && cur.meshHost === meshHost && cur.meshDomain === meshDomain && cur.certPin ? { certPin: cur.certPin } : {};
    this.pinMesh(origin, meshHost, meshDomain, keep.certPin);
  }
  /** Step (c): the user approved this certificate for the already approved Mesh host. */
  pinCert(origin: string, certPin: string): void {
    const cur = this.get(origin); if (!cur || cur.meshHost === undefined || cur.meshDomain === undefined) return;
    this.pinMesh(origin, cur.meshHost, cur.meshDomain, certPin);
  }
  /** Step (b)+(c) together: the user approved this Mesh host and domain (and certificate, if it is not publicly trusted). */
  pinMesh(origin: string, meshHost: string, meshDomain: string, certPin?: string): void {
    const list = this.load().map((o) => (o.origin === origin ? { origin, approvedAt: o.approvedAt, meshHost, meshDomain, ...(certPin ? { certPin } : {}) } : o));
    if (!list.some((o) => o.origin === origin)) list.push({ origin, approvedAt: new Date().toISOString(), meshHost, meshDomain, ...(certPin ? { certPin } : {}) });
    this.save(list);
  }
  remove(origin: string): void { this.save(this.load().filter((o) => o.origin !== origin)); }
}

// ---- dialogs --------------------------------------------------------------------------------------------------------------

export interface OriginPromptInfo { origin: string; originUnicode: string; ipLiteral: boolean }
export interface MeshPromptInfo { origin: string; originUnicode: string; meshHost: string; meshDomain: string; changed?: 'host' }

/** Pure text builders (tested): what the user is asked. They contain only the origin, Mesh host, domain and fingerprint. */
export function originPromptText(i: OriginPromptInfo): { message: string; detail: string } {
  const same = i.origin === i.originUnicode;
  return {
    message: `Allow Rivet at ${i.origin} to open remote sessions?`,
    detail: [
      `Address (punycode form): ${i.origin}`,
      `Address (Unicode form): ${i.originUnicode}${same ? '' : '   <- differs from the form above; check carefully'}`,
      i.ipLiteral ? 'This is a raw IP address, not a name. Only continue if you know this server.' : null,
      '', 'Only allow your own organisation\'s Rivet site. Nothing is sent to it until you allow it.',
    ].filter((x) => x !== null).join('\n'),
  };
}
export function meshPromptText(i: MeshPromptInfo): { message: string; detail: string } {
  return {
    message: i.changed === 'host' ? 'The Mesh server for this Rivet site has changed. Connect to it?' : 'Connect to this Mesh server for sessions from Rivet?',
    detail: [
      `Rivet site: ${i.origin}`, i.origin !== i.originUnicode ? `Rivet site (Unicode): ${i.originUnicode}` : null,
      `Mesh server: ${i.meshHost}`, `Mesh domain: ${i.meshDomain === '' ? '(default)' : i.meshDomain}`,
      '', 'This name came from the Rivet site. Only continue if it is your organisation\'s Mesh server.',
      'If you decline, the session is cancelled. Nothing is sent to the Mesh server: the console has not contacted it yet.',
    ].filter((x) => x !== null).join('\n'),
  };
}
/** Step (c) text: only shown after the host was approved and the console had to look at the certificate. */
export function certPromptText(i: { meshHost: string; fingerprint: string; changed: boolean }): { message: string; detail: string } {
  return {
    message: i.changed ? 'The certificate of this Mesh server has changed. Trust it?' : 'Trust this Mesh server\'s certificate?',
    detail: [
      `Mesh server: ${i.meshHost}`,
      'Its certificate is not publicly trusted (for example a self-signed certificate).',
      `SHA-384 fingerprint:\n${i.fingerprint}`, 'Only continue if this matches your server.',
      '', 'If you decline, the session is cancelled and no sign-in is sent.',
    ].join('\n'),
  };
}

export type PromptKind = 'trust-origin' | 'trust-mesh' | 'trust-cert' | 'info' | 'error';
export interface Prompter {
  confirm(kind: 'trust-origin' | 'trust-mesh' | 'trust-cert', t: { message: string; detail: string }): Promise<boolean>;
  /** Shows a message. The promise resolves when the user has dismissed it (so callers can keep at most one open). */
  notify(kind: 'info' | 'error', text: string): Promise<void>;
}

/** Test hook: only when the app is NOT packaged; the module is not part of the packaged app, so a failed require means "no hook". */
function testHook(): { answer: boolean; log: (kind: string, text: string) => void } | null {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) return null;
    return (require('./devhooks') as typeof import('./devhooks')).promptHook();
  } catch { return null; }
}

export const electronPrompter: Prompter = {
  async confirm(kind, t) {
    const hook = testHook();
    if (hook) { hook.log(kind, `${t.message}\n${t.detail}`); return hook.answer; }
    const { dialog } = require('electron') as typeof import('electron');
    const r = await dialog.showMessageBox({ type: 'question', message: t.message, detail: t.detail, buttons: ['Allow', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
    return r.response === 0;
  },
  async notify(kind, text) {
    const hook = testHook();
    if (hook) { hook.log(kind, text); return; }
    const { dialog } = require('electron') as typeof import('electron');
    try { await dialog.showMessageBox({ type: kind === 'error' ? 'error' : 'info', message: text, buttons: ['OK'], noLink: true }); } catch { /* ignore */ }
  },
};
