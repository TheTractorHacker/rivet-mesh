// Fake Rivet Core implementing the console contract (docs/design/rivet-console-contract.md 2.3 and 5) over plain HTTP on localhost
// (the console's development exception). It mints REAL one-time cookies for the throwaway Mesh server (port 4431) with
// scripts/mint-test-cookie.js --once. Test use only. Never touches the real server.
//
//   const core = await startFakeCore({ node, meshServer: 'https://localhost:4431' });
//   const code = core.mintCode({ kind: 'terminal', mode: 'valid' });   // -> a base64url code
//   core.origin, core.requests (every request seen), core.events (accepted report batches), core.lastCookie (test-only peek)
const http = require('http'), crypto = require('crypto'), path = require('path'), fs = require('fs'), { execFileSync } = require('child_process');

const KEYFILE = path.join(process.env.HOME, '.cache', 'bgconsole-test', 'login-key');
const MINT = path.join(__dirname, '..', '..', 'scripts', 'mint-test-cookie.js');
const b64url = (n) => crypto.randomBytes(n).toString('base64url');

function mintCookie(userid, once = true) {
  const key = process.env.MESH_LOGIN_KEY || fs.readFileSync(KEYFILE, 'utf8').trim();
  return execFileSync(process.execPath, [MINT, userid, ...(once ? ['--once'] : [])], { env: { ...process.env, MESH_LOGIN_KEY: key }, encoding: 'utf8' }).trim();
}

/**
 * Modes (set per code at mint time; default 'valid'):
 *  valid, approval_required, client_too_old, rate_limited, slow (12 s), oversize (>64 KB body), redirect (302), malformed (bad JSON),
 *  (option capabilities: <any JSON> adds the optional redeem field `capabilities` verbatim)
 *  wrong_report_origin, mesh_http, domain_mismatch, user_mismatch, notify, paths (report.paths true), http500, bad_kind, events_401
 */
async function startFakeCore(opts = {}) {
  const core = {
    requests: [], events: [], redirectHits: 0, lastCookie: null, cookies: [], codes_minted: [], redeems: 0,
    node: opts.node, meshServer: opts.meshServer || 'https://localhost:4431', userid: opts.userid || 'user//testadmin',
    codes: new Map(), sessions: new Map(), minVersion: opts.minVersion || '9.9.9', eventsStatus: 200,
    mintCode(o = {}) {
      const code = b64url(32); core.codes_minted.push(code);
      core.codes.set(crypto.createHash('sha256').update(code).digest('hex'), { used: false, expires: Date.now() + (o.ttlMs ?? 60000), kind: o.kind || 'terminal', mode: o.mode || 'valid', node: o.node || core.node, capabilities: o.capabilities });
      return code;
    },
    expireAll() { for (const c of core.codes.values()) c.expires = 0; },
    link(code, origin = core.origin) { return `rivetconsole://connect?v=1&origin=${encodeURIComponent(origin)}&code=${code}`; },
    eventsOf(sessionId) { return core.events.filter((b) => b.body.session_id === sessionId).flatMap((b) => b.body.events); },
    allEvents() { return core.events.flatMap((b) => b.body.events); },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
  const json = (res, status, obj, extra = {}) => { const b = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }); res.end(b); };

  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (d) => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      core.requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, ctype: req.headers['content-type'] });
      let j; try { j = JSON.parse(body); } catch { j = undefined; }
      if (req.url === '/elsewhere') { core.redirectHits++; return json(res, 200, { ok: true }); }

      if (req.url === '/api/v1/endpoint_console/redeem' && req.method === 'POST') {
        core.redeems++;
        if (!j || typeof j.code !== 'string' || !j.client || j.client.app !== 'rivet-console') return json(res, 400, { ok: false, error: 'invalid_or_expired' });
        const rec = core.codes.get(crypto.createHash('sha256').update(j.code).digest('hex'));
        // Behaviours that must not depend on the code being valid are keyed by the code too; an unknown code is always the generic 400.
        if (!rec) return json(res, 400, { ok: false, error: 'invalid_or_expired' });
        const m = rec.mode;
        if (m === 'client_too_old') return json(res, 426, { ok: false, error: 'client_too_old', min_version: core.minVersion });
        if (m === 'rate_limited') return json(res, 429, { ok: false, error: 'rate_limited' });
        if (m === 'http500') return json(res, 500, { ok: false, error: 'server' });
        if (m === 'redirect') { res.writeHead(302, { location: `${core.origin}/elsewhere` }); return res.end(); }
        if (m === 'slow') { setTimeout(() => { try { json(res, 200, { ok: true }); } catch { /* client gone */ } }, 12000); return; }
        if (m === 'oversize') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true,"pad":"' + 'x'.repeat(70 * 1024) + '"}'); }
        if (m === 'malformed') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true,'); }
        if (rec.used || rec.expires <= Date.now()) return json(res, 400, { ok: false, error: 'invalid_or_expired' }); // replay, expiry: identical to unknown
        rec.used = true; // atomic single use
        if (m === 'approval_required') return json(res, 403, { ok: false, error: 'approval_required', message: 'This client requires approval.\u0007 Ask the account owner. <b>x</b>' });
        const domain = m === 'domain_mismatch' ? '' : '';
        const nodeId = m === 'domain_mismatch' ? rec.node.replace('node//', 'node/otherdom/') : rec.node;
        const cookie = mintCookie(core.userid, true); core.lastCookie = cookie; core.cookies.push(cookie);
        const sid = 'sess_' + b64url(9);
        const tok = 'rpt_' + b64url(24);
        core.sessions.set(sid, { token: tok, node: rec.node, kind: rec.kind });
        core.lastRecord = rec;
        const resp = {
          ok: true, session_id: sid, node: nodeId, kind: m === 'bad_kind' ? 'chat' : rec.kind,
          technician: { username: 'testadmin', display: 'Test Admin' },
          mesh: { server: m === 'mesh_http' ? core.meshServer.replace('https://', 'http://') : core.meshServer, domain, cookie, userid: m === 'user_mismatch' ? 'user//someoneelse' : core.userid },
          notice: m === 'notify' ? 'notify' : null, expires_in: 60,
          report: { url: m === 'wrong_report_origin' ? 'https://evil.example/api/v1/endpoint_console/events' : `${core.origin}/api/v1/endpoint_console/events`, token: tok, paths: m === 'paths' },
          unknown_future_field: { anything: true },
        };
        // Optional field proposed in docs/design/contract-proposal-capabilities.md. mintCode({ capabilities: {...} }); absent = field omitted.
        if (rec.capabilities !== undefined) resp.capabilities = rec.capabilities;
        return json(res, 200, resp);
      }

      if (req.url === '/api/v1/endpoint_console/events' && req.method === 'POST') {
        const auth = String(req.headers.authorization || ''); const tok = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        const sess = j && core.sessions.get(j.session_id);
        if (!sess || sess.token !== tok) return json(res, 401, { ok: false, error: 'unauthorized' });
        if (core.eventsStatus !== 200) return json(res, core.eventsStatus, { ok: false });
        if (!Array.isArray(j.events) || j.events.length > 100 || body.length > 32768) return json(res, 413, { ok: false, error: 'too_large' });
        core.events.push({ body: j, auth: tok, at: Date.now() });
        return json(res, 200, { ok: true, accepted: j.events.length });
      }
      json(res, 404, { ok: false });
    });
  });
  await new Promise((r) => server.listen(opts.port || 0, r));
  core.port = server.address().port; core.origin = `http://localhost:${core.port}`;
  return core;
}
module.exports = { startFakeCore, mintCookie };
