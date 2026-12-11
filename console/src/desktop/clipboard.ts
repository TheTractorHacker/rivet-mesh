import { MeshClient } from '../mesh';

// Clipboard sync over the control socket (docs/PROTOCOL.md section 7). Text only.
// Failure modes that are SILENT on the server/agent: empty remote clipboard (no getclip reply), kill switches
// (domain.clipboardget/set == false), missing REMOTECONTROL right or view-only (setclip dropped), agent busy with a
// previous setclip. Everything therefore has a timeout and a human-readable explanation.

export const CLIP_MAX_CHARS = 262144;

export interface ClipResult { ok: boolean; text?: string; error?: string }

export class RemoteClipboard {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private client: MeshClient, private nodeid: string, private timeoutMs = 8000) {}

  private wait(match: (m: any) => boolean, timeoutMs = this.timeoutMs): Promise<any> {
    return this.client.waitFor(match, timeoutMs);
  }

  /** `timeoutMs`: automatic pulls pass a shorter wait; the agent never answers when its clipboard is empty. */
  async get(timeoutMs?: number): Promise<ClipResult> {
    const reply = this.wait((m) => m.action === 'msg' && m.type === 'getclip' && typeof m.data === 'string' && (!m.nodeid || m.nodeid === this.nodeid), timeoutMs);
    // Attach a catch so an unused rejection never escapes if send fails synchronously.
    reply.catch(() => {});
    this.client.send({ action: 'msg', type: 'getclip', nodeid: this.nodeid, tag: 3 }); // tag 3: no agent audit entry
    try { const m = await reply; return { ok: true, text: m.data }; }
    catch { return { ok: false, error: 'No clipboard received. The remote clipboard may be empty, or clipboard access is disabled on the server or for your account.' }; }
  }

  /** Sets are serialized: the agent silently drops a set while another is pending. */
  set(text: string): Promise<ClipResult> {
    if (text.length > CLIP_MAX_CHARS) return Promise.resolve({ ok: false, error: `Clipboard text is ${text.length} characters; the limit is ${CLIP_MAX_CHARS}.` });
    const run = async (): Promise<ClipResult> => {
      const reply = this.wait((m) => m.action === 'msg' && m.type === 'setclip' && (!m.nodeid || m.nodeid === this.nodeid));
      reply.catch(() => {});
      this.client.send({ action: 'msg', type: 'setclip', nodeid: this.nodeid, data: text });
      try {
        const m = await reply;
        return m.success === false ? { ok: false, error: 'The device refused the clipboard update.' } : { ok: true };
      } catch {
        return { ok: false, error: 'No confirmation from the device. Clipboard set may be disabled on the server, you may lack remote-control rights (view-only), or the agent is busy.' };
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }
}
