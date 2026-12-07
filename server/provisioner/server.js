'use strict';
// HTTP front end of the provisioner. Plain HTTP on purpose: TLS is terminated by the operator's reverse proxy (the bearer secret must only travel over HTTPS
// between the caller and that proxy). Strict route table, JSON only, small bodies, constant-time bearer auth, per-caller rate limit with failure backoff,
// generic error bodies (no internal detail), no CORS, nothing cached. Never logs secrets, cookies, generated values or request bodies.
const http = require('http');
const V = require('./validate');
const { makeBearerCheck, makeMatcher, clientIp, RateLimiter } = require('./security');
const { ApiError } = require('./service');
const { MeshError } = require('./mesh');

// Route table: method + path shape -> handler. Anything else is 404 (unknown path) or 405 (known path, wrong method).
function buildRoutes(svc) {
  // Handlers call audit(op, {account, group}) with VALIDATED names only; the request log carries them (never secrets, cookies, bodies).
  const q = (query, allowed) => { for (const k of Object.keys(query)) if (!allowed.includes(k)) throw new ApiError(400, 'invalid_query'); };
  const noBody = (body) => { if (body !== null) throw new ApiError(400, 'unexpected_body'); };
  const account = (s) => { const n = V.decodeSegment(s); if (!V.isAccount(n)) throw new ApiError(400, 'invalid_account_name'); return n; };
  const group = (s) => { const n = V.decodeSegment(s); if (!V.isGroup(n)) throw new ApiError(400, 'invalid_group_name'); return n; };
  return [
    { m: 'PUT', p: ['v1', 'accounts', ':a'], h: async ({ a, query, body, audit }) => { q(query, []); noBody(body); const n = account(a); audit('account.create', { account: n }); const r = await svc.putAccount(n); return { status: r.created ? 201 : 200, body: { ok: true, ...r } }; } },
    { m: 'DELETE', p: ['v1', 'accounts', ':a'], h: async ({ a, query, body, audit }) => { q(query, []); noBody(body); const n = account(a); audit('account.delete', { account: n }); return { status: 200, body: { ok: true, ...(await svc.deleteAccount(n)) } }; } },
    { m: 'GET', p: ['v1', 'groups'], h: async ({ query, body, audit }) => { q(query, []); noBody(body); audit('group.list', {}); return { status: 200, body: { ok: true, groups: await svc.listGroups() } }; } },
    { m: 'PUT', p: ['v1', 'groups', ':g'], h: async ({ g, query, body, audit }) => { q(query, []); noBody(body); const n = group(g); audit('group.create', { group: n }); const r = await svc.putGroup(n); return { status: r.created ? 201 : 200, body: { ok: true, ...r } }; } },
    { m: 'GET', p: ['v1', 'groups', ':g', 'members'], h: async ({ g, query, body, audit }) => { q(query, []); noBody(body); const n = group(g); audit('member.list', { group: n }); return { status: 200, body: { ok: true, members: await svc.listMembers(n) } }; } },
    { m: 'PUT', p: ['v1', 'groups', ':g', 'members', ':a'], h: async ({ g, a, query, body, audit }) => {
      q(query, []);
      if (body === null || typeof body.preset !== 'string' || Object.keys(body).some((k) => k !== 'preset')) throw new ApiError(400, 'invalid_body');
      if (!Object.prototype.hasOwnProperty.call(V.PRESETS, body.preset)) throw new ApiError(400, 'invalid_preset');
      const gn = group(g), an = account(a); audit('member.link', { group: gn, account: an, preset: body.preset });
      const r = await svc.putMember(gn, an, body.preset);
      return { status: r.changed ? 201 : 200, body: { ok: true, ...r } };
    } },
    { m: 'DELETE', p: ['v1', 'groups', ':g', 'members', ':a'], h: async ({ g, a, query, body, audit }) => { q(query, []); noBody(body); const gn = group(g), an = account(a); audit('member.unlink', { group: gn, account: an }); return { status: 200, body: { ok: true, ...(await svc.deleteMember(gn, an)) } }; } },
    { m: 'GET', p: ['v1', 'groups', ':g', 'agent-link'], h: async ({ g, query, body, audit }) => {
      q(query, ['os', 'expires_hours']); noBody(body);
      if (query.os === undefined) throw new ApiError(400, 'invalid_os');
      if (query.os !== 'windows') throw new ApiError(400, 'unsupported_os');
      let hours = 1;
      if (query.expires_hours !== undefined) { if (!/^\d{1,2}$/.test(query.expires_hours)) throw new ApiError(400, 'invalid_expiry'); hours = Number(query.expires_hours); if (hours < 1 || hours > 24) throw new ApiError(400, 'invalid_expiry'); }
      const gn = group(g); audit('agent-link.create', { group: gn });
      return { status: 200, body: { ok: true, ...(await svc.agentLink(gn, query.os, hours)) } };
    } },
  ];
}

function matchRoute(routes, method, segments) {
  let pathKnown = false;
  for (const r of routes) {
    if (r.p.length !== segments.length) continue;
    const params = {}; let ok = true;
    for (let i = 0; i < r.p.length; i++) { if (r.p[i][0] === ':') params[r.p[i].slice(1)] = segments[i]; else if (r.p[i] !== segments[i]) { ok = false; break; } }
    if (!ok) continue;
    pathKnown = true;
    if (r.m === method) return { route: r, params };
  }
  return { route: null, pathKnown };
}

/** cfg: parsed provisioner config. svc: the service object. log(event, fields). Returns { server, listen(), close() }. */
function createServer({ cfg, svc, log = () => {}, now = Date.now }) {
  const bearer = makeBearerCheck(cfg.secret);
  const allowed = makeMatcher(cfg.allow), trusted = makeMatcher(cfg.trustedProxy);
  const limiter = new RateLimiter({ perMinute: cfg.rateLimitPerMinute, now });
  const routes = buildRoutes(svc);

  function send(res, status, body, extra = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra });
    res.end(text);
  }
  const err = (res, status, code, extra) => send(res, status, { ok: false, error: code }, extra);

  // Reads at most cfg.bodyLimit bytes. Resolves null for no body, the parsed object otherwise; rejects with ApiError (413/415/400).
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = req.headers['content-length'];
      if (declared !== undefined && (!/^\d{1,10}$/.test(declared) || Number(declared) > cfg.bodyLimit)) return reject(new ApiError(413, 'body_too_large'));
      const chunks = []; let size = 0, dead = false;
      req.on('data', (c) => { if (dead) return; size += c.length; if (size > cfg.bodyLimit) { dead = true; chunks.length = 0; reject(new ApiError(413, 'body_too_large')); } else chunks.push(c); });
      req.on('error', () => { if (!dead) { dead = true; reject(new ApiError(400, 'invalid_body')); } });
      req.on('end', () => {
        if (dead) return;
        if (size === 0) return resolve(null);
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'application/json') return reject(new ApiError(415, 'unsupported_media_type'));
        let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(new ApiError(400, 'invalid_json')); }
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return reject(new ApiError(400, 'invalid_body'));
        resolve(v);
      });
    });
  }

  async function handle(req, res) {
    const started = now();
    const ip = clientIp(req, trusted) || 'unknown';
    let routeName = '-', audited = {}, outcome;
    const audit = (op, fields) => { audited = { op, ...fields }; };
    const done = (status) => log('request', { method: req.method, route: routeName, status, ip, ms: now() - started, ...audited, result: outcome || (status < 400 ? 'ok' : 'error') });
    try {
      if (!allowed(ip)) { err(res, 403, 'forbidden'); return done(403); }
      // Two separate buckets per address: callers that present the correct secret are only rate limited (never locked out); failed attempts are charged to, and
      // locked out in, a bucket that correct-secret requests never touch. An attacker's bad guesses therefore cannot block the legitimate caller, even when every
      // caller shares one address (e.g. behind a reverse proxy with RIVET_PROVISIONER_TRUSTED_PROXY unset).
      const authed = bearer(req.headers.authorization);
      const isHealth = req.method === 'GET' && /^\/v1\/health\/?(\?|$)/.test(req.url || '');   // secret-less probe: own bucket, never charged failures
      const bucket = (authed ? 'ok:' : isHealth ? 'h:' : 'bad:') + ip;
      const rl = limiter.check(bucket);
      if (!rl.ok) { err(res, 429, 'rate_limited', { 'retry-after': String(rl.retryAfter) }); return done(429); }

      // Split the target without letting odd characters through.
      const raw = req.url || '';
      const qi = raw.indexOf('?');
      const pathPart = qi < 0 ? raw : raw.slice(0, qi), queryPart = qi < 0 ? '' : raw.slice(qi + 1);
      if (raw.length > 1024 || !/^\/[A-Za-z0-9._~%\/-]*$/.test(pathPart) || /[^\x21-\x7e]/.test(queryPart)) { err(res, 400, 'invalid_path'); return done(400); }
      const segments = pathPart.split('/').slice(1);
      if (segments.length && segments[segments.length - 1] === '') segments.pop();   // one trailing slash is tolerated, nothing else
      if (segments.some((s) => s === '' || s === '.' || s === '..')) { err(res, 400, 'invalid_path'); return done(400); }

      // Liveness/readiness: no secret needed, nothing but a boolean is revealed.
      if (req.method === 'GET' && segments.length === 2 && segments[0] === 'v1' && segments[1] === 'health') {
        routeName = 'GET /v1/health'; send(res, 200, svc.health()); return done(200);
      }

      if (!authed) { limiter.failure(bucket); outcome = 'unauthorized'; err(res, 401, 'unauthorized', { 'www-authenticate': 'Bearer' }); return done(401); }

      const { route, params, pathKnown } = matchRoute(routes, req.method, segments);
      if (!route) {
        if (pathKnown) { const allow = [...new Set(routes.filter((r) => r.p.length === segments.length && r.p.every((s, i) => s[0] === ':' || s === segments[i])).map((r) => r.m))].join(', '); err(res, 405, 'method_not_allowed', { allow }); return done(405); }
        err(res, 404, 'not_found'); return done(404);
      }
      routeName = route.m + ' /' + route.p.join('/');

      let query = {};
      if (queryPart) {
        for (const [k, v] of new URLSearchParams(queryPart)) { if (Object.prototype.hasOwnProperty.call(query, k) || k === '__proto__') throw new ApiError(400, 'invalid_query'); query[k] = v; }
      }
      const body = await readBody(req);
      const out = await route.h({ ...params, query: Object.assign(Object.create(null), query), body, audit });
      outcome = ['created', 'deleted', 'changed', 'removed'].filter((k) => out.body[k] !== undefined).map((k) => k + '=' + out.body[k]).join(',') || 'ok';
      send(res, out.status, out.body); return done(out.status);
    } catch (e) {
      let status = 500, code = 'internal_error';
      if (e instanceof ApiError) { status = e.status; code = e.code; if (e.detail && status >= 500) log('mesh_problem', { route: routeName, detail: String(e.detail).slice(0, 200) }); }
      else if (e instanceof MeshError) { status = e.code === 'mesh_timeout' ? 504 : 503; code = e.code; log('mesh_problem', { route: routeName, detail: String(e.detail || e.code).slice(0, 200) }); }
      else log('internal_error', { route: routeName, message: String(e && e.message).slice(0, 200) });
      outcome = code;
      const extra = status === 413 ? { connection: 'close' } : {};
      if (!res.headersSent) err(res, status, code, extra);
      if (status === 413) req.destroy();
      done(status);
    }
  }

  const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => { handle(req, res); });
  server.maxConnections = cfg.maxConnections || 64;   // excess sockets are dropped at accept: bounds memory and the number of in-flight Mesh calls
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000; server.maxHeadersCount = 50;
  return {
    server,
    listen() { return new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port, cfg.bind, () => { server.off('error', reject); resolve(server.address()); }); }); },
    close() { return new Promise((resolve) => { server.close(() => resolve()); if (server.closeAllConnections) server.closeAllConnections(); }); },
  };
}

module.exports = { createServer, buildRoutes, matchRoute };
