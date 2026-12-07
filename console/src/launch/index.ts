// Launch flow (contract sections 1, 2, 5, 6): link -> trust -> redeem -> Mesh pin -> cookie sign-in -> window -> reports.
// Everything that touches Electron windows or the network is injected, so the flow is testable.
// Logging: origin host and step names only. Never the link, the code, the cookie or the report token.
import { parseLink } from './link';
import { OriginStore, Prompter, originPromptText, meshPromptText, certPromptText } from './origins';
import { redeem, RedeemError, RedeemResult, ClientInfo, sanitiseText } from './redeem';
import { Reporter, ReportType, ReportExtra } from './report';
import { Transport } from './http';
import { Capabilities, EffectiveCapabilities, effectiveCapabilities } from './capabilities';
import { MeshClient, MeshError, SESSION_EXPIRED } from '../mesh';
import type { BrowserWindow } from 'electron';

/** New tunnels are refused after this long, counted from receipt of the redeem response (cookie valid ~58 min from minting). */
export const SESSION_MAX_MS = 55 * 60 * 1000;
/** Flood limits (a link can be triggered by any web page; contract 6: "treat the link as hostile"). */
export const MAX_QUEUED_LINKS = 5;
/** At most this many links are accepted per minute; the rest are dropped with a log line and NO dialog. */
export const MAX_LINKS_PER_MINUTE = 5;
/**
 * A queued link older than this is dropped when its turn comes (Core's code lives 60 s, so it would be dead anyway). Trust dialogs run
 * inside the serial queue and can take as long as the user takes, so a link queued behind one can expire: that is reported ONCE per batch.
 */
export const LINK_TTL_MS = 60 * 1000;

export interface OpenResult { ok: boolean; error?: string; window?: BrowserWindow }
export interface LaunchDeps {
  store: OriginStore;
  prompter: Prompter;
  transport: Transport;
  clientInfo: ClientInfo;
  allowDevLocalhost: boolean;
  probeCert(server: string): Promise<{ authorized: boolean; hash: string }>;
  createClient(server: string, pin: string | undefined, domain: string): MeshClient;
  /** Open the window for this kind, bound to this session's own client. */
  openSession(kind: RedeemResult['kind'], node: string, device: { name: string; os: string }, client: MeshClient, caps: EffectiveCapabilities): OpenResult;
  showNotice(win: BrowserWindow): void;
  /** Resolves when background work for this session (e.g. file transfers still running after the window closed) has finished. */
  drain?(client: MeshClient, node: string): Promise<void>;
  /** Visible, non-modal message for the technician (status window). */
  status(text: string, level: 'info' | 'error'): void;
  log(msg: string): void;
  now?(): number;
  /** Test override of MAX_LINKS_PER_MINUTE (never set in production code paths of a packaged app). */
  maxLinksPerMinute?: number;
}

export interface LaunchSession { client: MeshClient; reporter: Reporter; kind: string; node: string; os: string; window?: BrowserWindow; ended: boolean; /** from the redeem response (optional field); read ONLY through capabilities.ts */ caps?: Capabilities }

export function redeemErrorText(e: RedeemError, host: string): string {
  switch (e.code) {
    case 'invalid_or_expired': return 'This link has expired or was already used. Launch again from Rivet.';
    case 'approval_required': return `Approval required: ${e.message}`;
    case 'client_too_old': return `This version of Rivet Console is too old.${e.minVersion ? ` Version ${e.minVersion} or newer is required.` : ''} Update Rivet Console.`;
    case 'rate_limited': return 'Too many attempts. Wait a minute, then launch again from Rivet.';
    case 'tls_required': return 'Rivet did not accept the connection as secure (HTTPS). This is a Rivet server setting; tell your administrator.';
    case 'unavailable': return 'Rivet could not reach the Mesh server for this session. The link is now used up; launch again from Rivet, and tell your administrator if it keeps happening.';
    case 'network': case 'timeout': return `Could not reach Rivet at ${host}. Check your connection and launch again.`;
    case 'invalid_description': return 'Rivet sent an invalid session description; ask your administrator to update Rivet.';
    default: return 'Rivet could not start this session. Launch again from Rivet.';
  }
}
export function meshErrorText(e: unknown, domain = ''): string {
  if (e instanceof MeshError) {
    if ((e.cause === 'network' || e.cause === 'closed') && domain !== '') {
      return `The Mesh server did not answer for Mesh domain "${sanitiseText(domain, 32)}". Rivet Console supports only path-style Mesh domains (served under /${sanitiseText(domain, 32)}/); a domain that has its own DNS name is not supported. Ask your administrator.`;
    }
    switch (e.cause) {
      case 'banned': return 'The Mesh server has temporarily blocked sign-ins from this computer or account (banned). Wait a while, then launch again from Rivet.';
      case 'locked': return 'This Mesh account is locked (locked). Ask your administrator.';
      case 'notools': return 'This Mesh account is not allowed to use remote tools (notools). Ask your administrator.';
      case 'invalidorigin': return 'The Mesh server refused the connection origin (invalidorigin). Ask your administrator.';
      case 'badtlscert': return 'The Mesh server rejected the connection because of its TLS certificate (badtlscert). Ask your administrator.';
      case 'expired': return 'The Mesh sign-in has expired. Launch again from Rivet.';
    }
    if (e.cause === 'noauth') return 'The Mesh server did not accept this sign-in. The link may have expired or was already used. Launch again from Rivet.';
    if (e.cause === 'untrusted') return 'The Mesh server certificate is not the one you approved. Launch again from Rivet.';
    if (e.cause === 'network' || e.cause === 'closed') return 'Could not connect to the Mesh server. Check your connection and launch again from Rivet.';
    const c = String(e.cause).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
    return `The Mesh server refused the sign-in${c ? ` (${c})` : ''}. Launch again from Rivet.`;
  }
  return 'Could not sign in to the Mesh server. Launch again from Rivet.';
}

export class LaunchManager {
  private queue: { raw: string; at: number }[] = [];
  private accepted: number[] = [];
  private dropped = 0;
  private errorOpen = false;
  private pendingError: string | undefined;
  private draining = false;
  private sessions = new Set<LaunchSession>();
  private byClient = new WeakMap<MeshClient, LaunchSession>();
  /** Number of launches in progress (the app must not quit while a link is being processed). */
  busy = 0;
  constructor(private d: LaunchDeps) {}
  private now() { return (this.d.now ?? Date.now)(); }

  sessionOf(client: MeshClient | null | undefined): LaunchSession | undefined { return client ? this.byClient.get(client) : undefined; }
  get activeSessions(): number { return this.sessions.size; }

  /**
   * Queue a link (second launches arrive here while one is in progress). Links are processed one at a time, in order.
   * Limits: MAX_LINKS_PER_MINUTE accepted per minute and MAX_QUEUED_LINKS waiting; anything beyond is dropped with a log line only.
   */
  handleLink(raw: string): void {
    const now = this.now();
    this.accepted = this.accepted.filter((t) => now - t < 60_000);
    if (this.accepted.length >= (this.d.maxLinksPerMinute ?? MAX_LINKS_PER_MINUTE) || this.queue.length >= MAX_QUEUED_LINKS) {
      this.dropped++;
      if (this.dropped === 1 || this.dropped % 50 === 0) { this.d.log(`launch: link dropped (too many launches), ${this.dropped} dropped so far`); this.d.status('Too many launches at once; extra links were ignored.', 'error'); }
      return;
    }
    if (this.dropped) { this.d.log(`launch: ${this.dropped} link(s) were dropped earlier (rate limit)`); this.dropped = 0; }
    this.accepted.push(now);
    this.queue.push({ raw, at: now });
    if (!this.draining) void this.drain();
  }
  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length) {
        let expired = 0;
        while (this.queue.length && this.now() - this.queue[0].at > LINK_TTL_MS) { this.queue.shift(); expired++; }
        if (expired) { this.d.log(`launch: ${expired} queued link(s) expired while waiting`); this.fail(`${expired === 1 ? 'A launch' : expired + ' launches'} waited too long behind another prompt and expired. Launch again from Rivet.`); }
        const next = this.queue.shift(); if (!next) break;
        this.busy++;
        try { await this.run(next.raw); } catch (e) { this.d.log(`launch: internal error: ${(e as Error)?.message}`); this.fail('Rivet Console could not start this session.'); } finally { this.busy--; }
      }
    } finally { this.draining = false; }
  }
  /** Status line always; an error dialog only if none is open (otherwise the newest message replaces the waiting one, shown once). */
  private fail(text: string) {
    this.d.status(text, 'error');
    if (this.errorOpen) { this.pendingError = text; this.d.log('launch: error dialog already open; message coalesced'); return; }
    this.showError(text);
  }
  private showError(text: string) {
    this.errorOpen = true;
    let r: Promise<void>;
    try { r = Promise.resolve(this.d.prompter.notify('error', text)); } catch { r = Promise.resolve(); }
    void r.catch(() => { /* ignore */ }).then(() => {
      this.errorOpen = false;
      const p = this.pendingError; this.pendingError = undefined;
      if (p !== undefined) this.showError(p);
    });
  }

  async run(raw: string): Promise<void> {
    const d = this.d;
    // 1-3. validate the link itself
    const p = parseLink(raw, { allowDevLocalhost: d.allowDevLocalhost });
    if (!p.ok) { d.log(`launch: link refused (${p.reason})`); return this.fail(p.reason === 'version' ? 'Update Rivet Console: this link was made for a different version.' : 'This link is not valid. Launch again from Rivet.'); }
    const originHost = new URL(p.origin).host;
    d.log(`launch: link from ${originHost}`);
    // 4a. trusted-origin check; nothing is sent anywhere before this passes
    if (!d.store.isTrusted(p.origin)) {
      const ok = await d.prompter.confirm('trust-origin', originPromptText(p));
      if (!ok) { d.log('launch: origin not approved'); d.status('Cancelled. Nothing was sent.', 'info'); return; }
      d.store.approveOrigin(p.origin);
      d.log(`launch: origin approved ${originHost}`);
    }
    // 5. redeem
    d.status('Starting session...', 'info');
    const r = await redeem(p.origin, p.code, d.clientInfo, d.transport, { allowDevLocalhost: d.allowDevLocalhost });
    if (!r.ok) { d.log(`launch: redeem failed (${r.code}${r.field ? `, field ${r.field}` : ''})`); return this.fail(redeemErrorText(r, originHost)); }
    const v = r.value;
    const deadline = r.receivedAt + v.expiresIn * 1000;
    d.log(`launch: redeemed kind=${v.kind}`);
    // 6a. Mesh host and domain approval for this origin. Uses ONLY the strings Core sent: no network connection of any kind is made
    // to a Core-supplied Mesh host before the user has approved it.
    const dropCookie = () => { v.mesh.cookie = ''; };
    if (!d.store.isMeshHostPinned(p.origin, v.mesh.host, v.mesh.domain)) {
      const hadHost = d.store.get(p.origin)?.meshHost !== undefined;
      const ok = await d.prompter.confirm('trust-mesh', meshPromptText({ origin: p.origin, originUnicode: p.originUnicode, meshHost: v.mesh.host, meshDomain: v.mesh.domain, changed: hadHost ? 'host' : undefined }));
      if (!ok) { dropCookie(); d.log('launch: mesh server not approved'); d.status('Cancelled. Nothing was sent to the Mesh server.', 'info'); return; }
      d.store.pinMeshHost(p.origin, v.mesh.host, v.mesh.domain);
      d.log(`launch: mesh host approved ${v.mesh.host}`);
    }
    // 6b. Only now look at the certificate. A publicly trusted one needs nothing more; otherwise ask once (trust on first use) and pin it.
    let probe: { authorized: boolean; hash: string };
    try { probe = await d.probeCert(v.mesh.server); } catch { dropCookie(); d.log('launch: mesh unreachable'); return this.fail('Could not reach the Mesh server. Check your connection and launch again from Rivet.'); }
    const certHash = probe.authorized ? undefined : probe.hash;
    if (!d.store.isCertPinned(p.origin, certHash)) {
      const changed = d.store.get(p.origin)?.certPin !== undefined;
      const ok = await d.prompter.confirm('trust-cert', certPromptText({ meshHost: v.mesh.host, fingerprint: certHash!, changed }));
      if (!ok) { dropCookie(); d.log('launch: mesh certificate not approved'); d.status('Cancelled. Nothing was sent to the Mesh server.', 'info'); return; }
      d.store.pinCert(p.origin, certHash!);
      d.log(`launch: mesh certificate pinned ${v.mesh.host}`);
    }
    // 7. sign in with the cookie, inside the redeem-time deadline
    if (this.now() > deadline) { v.mesh.cookie = ''; return this.fail('This link took too long and has expired. Launch again from Rivet.'); }
    const client = d.createClient(v.mesh.server, certHash, v.mesh.domain);
    try { await client.connectWithCookie(v.mesh.cookie); }
    catch (e) { v.mesh.cookie = ''; d.log(`launch: mesh sign-in failed (${e instanceof MeshError ? e.cause : 'error'})`); client.close(); return this.fail(meshErrorText(e, v.mesh.domain)); }
    v.mesh.cookie = ''; // dropped: it was single use and must not outlive the sign-in
    if (this.now() > deadline) { client.close(); return this.fail('This link took too long and has expired. Launch again from Rivet.'); }
    for (let i = 0; i < 30 && !client.userid; i++) await new Promise((r) => setTimeout(r, 100)); // 'userinfo' can trail 'serverinfo'
    if (client.userid !== v.mesh.userid) { d.log('launch: mesh user mismatch'); client.close(); return this.fail('The Mesh server signed in a different account than Rivet named. The session was cancelled.'); } // unknown id also fails closed
    client.expiresAt = r.receivedAt + SESSION_MAX_MS;
    // 8. find the device and open the window
    let dev; try { dev = (await client.getDevices()).find((x) => x.id === v.node); } catch { dev = undefined; }
    if (!dev) { client.close(); return this.fail('This device is not visible to your Mesh account. Ask your administrator.'); }
    if (!dev.online) { client.close(); return this.fail(`${sanitiseName(dev.name)} is offline.`); }
    const reporter = new Reporter({ url: v.report.url, token: v.report.token, sessionId: v.sessionId, kind: v.kind, node: v.node, paths: v.report.paths, transport: d.transport, log: d.log });
    const s: LaunchSession = { client, reporter, kind: v.kind, node: v.node, os: dev.os, ended: false, caps: v.capabilities };
    this.sessions.add(s); this.byClient.set(client, s);
    const o = d.openSession(v.kind, v.node, { name: dev.name, os: dev.os }, client, effectiveCapabilities(v.kind, v.capabilities));
    if (!o.ok || !o.window) { this.sessions.delete(s); client.close(); await reporter.end(); return this.fail(o.error || 'Could not open the session window.'); }
    s.window = o.window;
    if (v.notice === 'notify') d.showNotice(o.window);
    reporter.add('session_start');
    d.status(`Session opened: ${sanitiseName(dev.name)}`, 'info');
    d.log(`launch: session open kind=${v.kind}`);
    o.window.on('closed', () => { void this.end(s); });
    client.on('closed', () => d.log('launch: mesh connection closed'));
  }

  /** The window closed: send session_end, flush, then drop the Mesh connection. */
  async end(s: LaunchSession, wait?: () => Promise<void>): Promise<void> {
    if (s.ended) return; s.ended = true;
    // Transfers still running after the window closed finish first (their events belong to this session), then session_end.
    try { const w = wait ?? (() => this.d.drain?.(s.client, s.node)); await w(); } catch { /* best effort */ }
    s.reporter.add('session_end');
    try { await s.reporter.end(); } catch { /* best effort */ }
    s.client.close();
    this.sessions.delete(s);
    this.d.log('launch: session ended');
  }
  closeAll(): void { for (const s of [...this.sessions]) { void this.end(s); } }
}

function sanitiseName(n: string): string { return sanitiseText(String(n), 80); }

export { SESSION_EXPIRED };
