// Unit tests (plain Node): link parser hostile corpus, redeem response validation + error mapping, origin store, report sanitisation,
// reporter behaviour, direct-mode policy parsing. No server needed.
const path = require('path'), fs = require('fs'), os = require('os');
const d = (p) => require(path.join(__dirname, '..', 'dist', p));
const { parseLink, normaliseOrigin } = d('launch/link.js');
const { validateRedeem, mapRedeemError, sanitiseText, redeem, validUserName, isInternalAddress, meshHostAllowed } = d('launch/redeem.js');
const { OriginStore, originPromptText, meshPromptText, certPromptText } = d('launch/origins.js');
const { Reporter, sanitisePath } = d('launch/report.js');
const { parseRegQuery, readDirectMode, REG_EXE } = d('policy.js');
const { HttpError } = d('launch/http.js');
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };

const CODE = 'A'.repeat(43), CODE2 = 'abc_-DEF'.repeat(8) + 'xyz'; // 43 chars
const enc = encodeURIComponent;
const link = (o = 'https://rivet.example.com', c = CODE, v = '1') => `rivetconsole://connect?v=${v}&origin=${enc(o)}&code=${c}`;

// ---- link: valid forms ------------------------------------------------------------------------------------------------
let p = parseLink(link());
ok('valid link parses', p.ok && p.origin === 'https://rivet.example.com' && p.code === CODE);
ok('code with - and _ and 86 chars', parseLink(link('https://rivet.example.com', 'a-_'.repeat(28) + 'ab')).ok);
ok('default port 443 removed', parseLink(link('https://rivet.example.com:443')).origin === 'https://rivet.example.com');
ok('explicit port kept', parseLink(link('https://rivet.example.com:8443')).origin === 'https://rivet.example.com:8443');
ok('host lowercased', parseLink(link('https://RIVET.Example.COM')).origin === 'https://rivet.example.com');
ok('param order does not matter', parseLink(`rivetconsole://connect?code=${CODE}&origin=${enc('https://a.example')}&v=1`).ok);
ok('trailing slash after connect allowed', parseLink(link().replace('connect?', 'connect/?')).ok);
p = parseLink(link('https://аpple.com'));
ok('IDN lookalike normalised to punycode, Unicode form kept for display', p.ok && p.origin === 'https://xn--pple-43d.com' && p.originUnicode === 'https://аpple.com', p.origin);
ok('IDN lookalike is not the real host', p.origin !== 'https://apple.com');
p = parseLink(link('https://[::1]:8443')); ok('IPv6 literal flagged', p.ok && p.ipLiteral && p.origin === 'https://[::1]:8443', p.origin);
p = parseLink(link('https://10.1.2.3')); ok('IPv4 literal flagged', p.ok && p.ipLiteral);

// ---- link: hostile corpus (every one must be refused) -----------------------------------------------------------------
const bad = {
  'javascript: origin': link('javascript:alert(1)'), 'file: origin': link('file:///etc/passwd'), 'data: origin': link('data:text/html,x'),
  'http origin (no dev flag)': link('http://rivet.example.com'), 'http localhost (no dev flag)': link('http://localhost:9000'),
  'userinfo in origin': link('https://user:pw@rivet.example.com'), 'userinfo @ trick': link('https://rivet.example.com@evil.example'),
  'path in origin': link('https://rivet.example.com/x'), 'trailing slash in origin': link('https://rivet.example.com/'),
  'query in origin': link('https://rivet.example.com?x=1'), 'fragment in origin': link('https://rivet.example.com#x'),
  'backslash host': link('https://rivet.example.com\\evil.example'), 'space in origin': link('https://rivet .example.com'),
  'empty origin': link(''), 'origin without scheme': link('rivet.example.com'), 'uppercase origin scheme': link('HTTPS://rivet.example.com'),
  'port 0': link('https://rivet.example.com:0'), 'port 99999': link('https://rivet.example.com:99999'), 'port leading zero': link('https://rivet.example.com:0443'),
  'trailing dot host': link('https://rivet.example.com.'), 'double dot host': link('https://rivet..example.com'), 'octal-ish ip': link('https://0x7f.0.0.1'), 'short ip 127.1': link('https://127.1'),
  'ip octet > 255': link('https://300.1.1.1'), 'host with %': link('https://rivet%2eexample.com'),
  'double-encoded origin': `rivetconsole://connect?v=1&origin=${enc(enc('https://rivet.example.com'))}&code=${CODE}`,
  'double-encoded code': `rivetconsole://connect?v=1&origin=${enc('https://a.example')}&code=${enc('%41'.repeat(20) + 'A'.repeat(23))}`,
  'oversize (513)': link('https://' + 'a'.repeat(300) + '.example.com') + 'x'.repeat(200),
  'oversize code 87': link('https://a.example', 'A'.repeat(87)), 'short code 42': link('https://a.example', 'A'.repeat(42)),
  'code with +': link('https://a.example', 'A'.repeat(42) + '+'), 'code with =': link('https://a.example', 'A'.repeat(42) + '='), 'code with /': link('https://a.example', 'A'.repeat(42) + '/'),
  'empty code': link('https://a.example', ''), 'v missing': `rivetconsole://connect?origin=${enc('https://a.example')}&code=${CODE}`,
  'origin missing': `rivetconsole://connect?v=1&code=${CODE}`, 'code missing': `rivetconsole://connect?v=1&origin=${enc('https://a.example')}`,
  'duplicate v': link() + '&v=1', 'duplicate origin': link() + '&origin=' + enc('https://b.example'), 'duplicate code': link() + '&code=' + CODE,
  'unknown param': link() + '&kind=desktop', 'old kind+node link': 'rivetconsole://connect?kind=desktop&node=node//AAAAAAAAAAAAAAAAAAAAAAAA',
  'trailing &': link() + '&', 'trailing junk (encoded)': link() + '%20junk', 'double &&': link().replace('&origin', '&&origin'), 'param without value': link() + '&x',
  'uppercase scheme': link().replace('rivetconsole', 'RIVETCONSOLE'), 'mixed-case scheme': link().replace('rivetconsole', 'RivetConsole'),
  'wrong host': link().replace('//connect', '//evil'), 'host with port': link().replace('//connect', '//connect:80'), 'host with userinfo': link().replace('//connect', '//u@connect'),
  'extra path': link().replace('connect?', 'connect/x?'), 'fragment on link': link() + '#frag', 'no query': 'rivetconsole://connect', 'empty query': 'rivetconsole://connect?',
  'wrong scheme': link().replace('rivetconsole', 'https'), 'newline': link() + '\n', 'NUL': link().replace('v=1', 'v=1\u0000'), 'space': ' ' + link(), 'non-ascii': link().replace('connect', 'connеct'),
  'whitespace in code': link('https://a.example', 'A'.repeat(42) + ' '), 'plus as space': link().replace('v=1', 'v=1+'), 'empty string': '', 'non-string': 42, 'null': null, 'object': {},
  'v=01': link(undefined, undefined, '01'), 'v empty': link(undefined, undefined, ''), 'v=1 uppercase key': link().replace('v=1', 'V=1'),
};
for (const [n, l] of Object.entries(bad)) { const r = parseLink(l); ok(`refused: ${n}`, r.ok === false, r.ok ? JSON.stringify(r).slice(0, 80) : r.reason); }
ok('wrong v is reported as version', parseLink(link(undefined, undefined, '2')).reason === 'version' && parseLink(`rivetconsole://connect?v=2&x=y`).reason === 'version');
ok('v=1 with other junk is malformed, not version', parseLink(link() + '&x=1').reason === 'malformed');
ok('dev localhost refused without flag', !parseLink(link('http://localhost:9000')).ok);
p = parseLink(link('http://localhost:9000'), { allowDevLocalhost: true }); ok('dev localhost allowed with flag', p.ok && p.origin === 'http://localhost:9000');
ok('dev flag does not allow other http hosts', !parseLink(link('http://rivet.example.com'), { allowDevLocalhost: true }).ok && !parseLink(link('http://localhost.evil.example'), { allowDevLocalhost: true }).ok);
ok('error results never echo the link', !JSON.stringify(parseLink(link() + '&x=1')).includes(CODE));

// ---- redeem response validation ---------------------------------------------------------------------------------------
const O = 'https://rivet.example.com';
const NODE = 'node//' + 'A'.repeat(64);

const good = () => ({ ok: true, session_id: 's1', node: NODE, kind: 'terminal', technician: { username: 'tech', display: 'Tech' },
  mesh: { server: 'https://mesh.example.com', domain: '', cookie: 'x'.repeat(100), userid: 'user//tech' }, notice: null, expires_in: 60,
  report: { url: O + '/api/v1/endpoint_console/events', token: 'tok-' + 'z'.repeat(30), paths: false }, extra_unknown: { a: 1 } });
const v = (mut, origin = O) => { const b = good(); mut(b); return validateRedeem(b, origin); };
ok('valid response accepted, unknown fields ignored', validateRedeem(good(), O).ok);
let r = validateRedeem(good(), O).value; ok('value normalised', r.mesh.host === 'mesh.example.com' && r.expiresIn === 60 && r.notice === null && r.report.paths === false);
ok('notify accepted', v((b) => { b.notice = 'notify'; }).value.notice === 'notify');
ok('missing notice = null', v((b) => { delete b.notice; }).value.notice === null);
ok('named domain consistent accepted', v((b) => { b.node = 'node/dom1/' + 'A'.repeat(64); b.mesh.domain = 'dom1'; b.mesh.userid = 'user/dom1/tech'; }).ok);
const goodWith = (o) => ({ ...good(), ...o });
const refuse = {
  'ok false': (b) => { b.ok = false; }, 'ok string': (b) => { b.ok = 'true'; },
  'bad node pattern': (b) => { b.node = 'node//short'; }, 'node wrong prefix': (b) => { b.node = 'mesh//' + 'A'.repeat(64); }, 'node number': (b) => { b.node = 5; },
  'kind chat': (b) => { b.kind = 'chat'; }, 'kind background': (b) => { b.kind = 'background'; }, 'kind unknown': (b) => { b.kind = 'shell'; }, 'kind number': (b) => { b.kind = 1; },
  'mesh.server http': (b) => { b.mesh.server = 'http://mesh.example.com'; }, 'mesh.server with path': (b) => { b.mesh.server = 'https://mesh.example.com/x'; },
  'mesh.server userinfo': (b) => { b.mesh.server = 'https://u@mesh.example.com'; }, 'mesh.server trailing slash': (b) => { b.mesh.server = 'https://mesh.example.com/'; },
  'mesh.server javascript': (b) => { b.mesh.server = 'javascript:1'; },
  'domain bad chars': (b) => { b.mesh.domain = 'a/b'; }, 'domain too long': (b) => { b.mesh.domain = 'a'.repeat(33); },
  'node domain mismatch': (b) => { b.node = 'node/other/' + 'A'.repeat(64); }, 'user domain mismatch': (b) => { b.mesh.userid = 'user/other/tech'; },
  'mesh.domain vs node mismatch': (b) => { b.mesh.domain = 'dom1'; b.mesh.userid = 'user/dom1/tech'; },
  'userid pattern': (b) => { b.mesh.userid = 'tech'; }, 'cookie missing': (b) => { delete b.mesh.cookie; }, 'cookie short': (b) => { b.mesh.cookie = 'abc'; }, 'cookie bad chars': (b) => { b.mesh.cookie = '<script>'.repeat(5); },
  'expires_in string': (b) => { b.expires_in = '60'; }, 'expires_in 0': (b) => { b.expires_in = 0; }, 'expires_in negative': (b) => { b.expires_in = -5; }, 'expires_in NaN-ish': (b) => { b.expires_in = null; },
  'report.url other host': (b) => { b.report.url = 'https://evil.example/api/v1/endpoint_console/events'; }, 'report.url http': (b) => { b.report.url = 'http://rivet.example.com/e'; },
  'report.url subdomain': (b) => { b.report.url = 'https://x.rivet.example.com/e'; }, 'report.url other port': (b) => { b.report.url = 'https://rivet.example.com:8443/e'; },
  'report.url userinfo': (b) => { b.report.url = 'https://u:p@rivet.example.com/e'; }, 'report.url relative': (b) => { b.report.url = '/e'; },
  'report.url lookalike': (b) => { b.report.url = 'https://rivet.example.com.evil.example/e'; },
  'report.paths string': (b) => { b.report.paths = 'false'; }, 'report.paths missing': (b) => { delete b.report.paths; }, 'report missing': (b) => { delete b.report; },
  'report.token missing': (b) => { delete b.report.token; }, 'report.token whitespace': (b) => { b.report.token = 'a b c d e f g h'; },
  'notice other string': (b) => { b.notice = 'approve'; }, 'notice number': (b) => { b.notice = 1; }, 'notice true': (b) => { b.notice = true; },
  'technician missing': (b) => { delete b.technician; }, 'technician.username number': (b) => { b.technician.username = 5; }, 'session_id missing': (b) => { delete b.session_id; },
  'mesh missing': (b) => { delete b.mesh; }, 'mesh array': (b) => { b.mesh = []; },
};
for (const [n, m] of Object.entries(refuse)) ok(`response refused: ${n}`, !v(m).ok, v(m).reason);
ok('body not an object', !validateRedeem('x', O).ok && !validateRedeem(null, O).ok && !validateRedeem([], O).ok);
ok('expires_in capped', v((b) => { b.expires_in = 99999; }).value.expiresIn <= 300);
ok('dev http report.url only with dev flag and same origin', validateRedeem({ ...good(), report: { ...good().report, url: 'http://localhost:9/e' } }, 'http://localhost:9', { allowDevLocalhost: true }).ok && !validateRedeem({ ...good(), report: { ...good().report, url: 'http://localhost:9/e' } }, 'http://localhost:9').ok);

// ---- error mapping ----------------------------------------------------------------------------------------------------
ok('400 -> invalid_or_expired', mapRedeemError(400, { ok: false, error: 'invalid_or_expired' }).code === 'invalid_or_expired');
ok('400 with any body is still generic', mapRedeemError(400, { message: 'secret detail' }).code === 'invalid_or_expired' && !mapRedeemError(400, { message: 'x' }).message);
let m = mapRedeemError(403, { error: 'approval_required', message: 'Needs\u0000 approval‮ <b>x</b>\n' + 'y'.repeat(400) });
ok('403 approval_required message sanitised and capped', m.code === 'approval_required' && !/[\u0000-\u001f‮]/.test(m.message) && m.message.length <= 200, m.message.slice(0, 40));
ok('403 other error is generic', mapRedeemError(403, { error: 'forbidden', message: 'x' }).code === 'failed');
ok('403 tls_required (Core) is its own code and carries no server text', mapRedeemError(403, { ok: false, error: 'tls_required', message: 'evil' }).code === 'tls_required' && !mapRedeemError(403, { error: 'tls_required', message: 'evil' }).message);
ok('503 unavailable (Core) is its own code', mapRedeemError(503, { ok: false, error: 'unavailable' }).code === 'unavailable');
ok('503 or 500 with other bodies stay generic', mapRedeemError(503, {}).code === 'failed' && mapRedeemError(500, { ok: false, error: 'internal' }).code === 'failed');
ok('405/415 from Core stay generic', mapRedeemError(405, { error: 'method_not_allowed' }).code === 'failed' && mapRedeemError(415, { error: 'unsupported_media_type' }).code === 'failed');
ok('426 min_version', mapRedeemError(426, { error: 'client_too_old', min_version: '1.2.3' }).minVersion === '1.2.3');
ok('426 hostile min_version dropped', mapRedeemError(426, { min_version: '<script>' }).minVersion === undefined);
ok('429 rate_limited', mapRedeemError(429, {}).code === 'rate_limited');
ok('500/502/404 generic', [500, 502, 404, 401, 418].every((s) => mapRedeemError(s, {}).code === 'failed'));
ok('sanitiseText strips controls and caps', sanitiseText('a\u0007b​c', 200) === 'abc' && sanitiseText('x'.repeat(500)).length === 200 && sanitiseText(5) === '');

// ---- redeem() with an injected transport ------------------------------------------------------------------------------
(async () => {
  const CI = { app: 'rivet-console', version: '0.1.0', platform: 'linux' };
  let seen;
  const t = (status, body, raw) => async (req) => { seen = req; return { status, headers: {}, body: raw !== undefined ? raw : JSON.stringify(body) }; };
  let x = await redeem(O, CODE, CI, t(200, good()));
  ok('redeem ok', x.ok && x.value.kind === 'terminal' && typeof x.receivedAt === 'number');
  ok('redeem request shape', seen.url === O + '/api/v1/endpoint_console/redeem' && seen.method === 'POST' && seen.timeoutMs === 10000 && seen.maxBytes === 65536 && JSON.parse(seen.body).code === CODE && JSON.parse(seen.body).client.app === 'rivet-console' && seen.headers['content-type'] === 'application/json');
  ok('redeem sends no other credential', !Object.keys(seen.headers).some((h) => /auth|cookie/i.test(h)));
  ok('redeem 200 + invalid body -> generic failure', (await redeem(O, CODE, CI, t(200, { ok: true }))).code === 'failed');
  ok('redeem 200 + malformed JSON -> generic failure', (await redeem(O, CODE, CI, t(200, null, '{not json'))).code === 'failed');
  ok('redeem 400', (await redeem(O, CODE, CI, t(400, { ok: false, error: 'invalid_or_expired' }))).code === 'invalid_or_expired');
  ok('redeem 429', (await redeem(O, CODE, CI, t(429, {}))).code === 'rate_limited');
  ok('redeem 426', (await redeem(O, CODE, CI, t(426, { min_version: '9.0.0' }))).minVersion === '9.0.0');
  for (const k of ['timeout', 'network', 'too_large', 'redirect']) { const e = await redeem(O, CODE, CI, async () => { throw new HttpError(k); }); ok(`redeem transport ${k} -> no crash, error code`, e.ok === false && !!e.code, e.code); }
  ok('error results never contain the code', !JSON.stringify(await redeem(O, CODE, CI, t(400, {}))).includes(CODE));

  // ---- origin store ---------------------------------------------------------------------------------------------------
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orig-')); const f = path.join(dir, 'sub', 'trusted-origins.json');
  let s = new OriginStore(f);
  ok('empty store trusts nothing', !s.isTrusted(O) && s.list().length === 0);
  s.approveOrigin(O); ok('approved origin trusted', s.isTrusted(O) && !s.isMeshPinned(O, 'mesh.example.com', ''));
  s.pinMesh(O, 'mesh.example.com', '', undefined);
  ok('mesh pinned', s.isMeshPinned(O, 'mesh.example.com', ''));
  ok('different host not pinned', !s.isMeshPinned(O, 'other.example.com', ''));
  ok('different domain not pinned', !s.isMeshPinned(O, 'mesh.example.com', 'dom1'));
  ok('lookalike origin not trusted', !s.isTrusted('https://xn--pple-43d.com') && !s.isTrusted('https://rivet.example.com:8443'));
  s.pinMesh(O, 'mesh.example.com', '', 'ab'.repeat(48));
  ok('cert pin required to match when cert is not publicly trusted', s.isMeshPinned(O, 'mesh.example.com', '', 'ab'.repeat(48)) && !s.isMeshPinned(O, 'mesh.example.com', '', 'cd'.repeat(48)));
  ok('publicly trusted cert ignores stored pin', s.isMeshPinned(O, 'mesh.example.com', ''));
  const s2 = new OriginStore(f); ok('persisted and reloaded', s2.isTrusted(O) && s2.get(O).meshHost === 'mesh.example.com' && typeof s2.get(O).approvedAt === 'string');
  ok('no temp files left (atomic rename)', fs.readdirSync(path.dirname(f)).every((n) => !n.endsWith('.tmp')));
  ok('file has no secrets, only the documented fields', Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).origins[0]).every((k) => ['origin', 'meshHost', 'meshDomain', 'certPin', 'approvedAt'].includes(k)));
  fs.writeFileSync(f, '{broken'); ok('corrupt file = nothing trusted (fails closed)', !new OriginStore(f).isTrusted(O));
  fs.writeFileSync(f, JSON.stringify({ origins: [{ origin: O }, 5, null] })); ok('malformed entries ignored', !new OriginStore(f).isTrusted(O));
  s2.remove(O); ok('remove', !new OriginStore(f).isTrusted(O));
  fs.rmSync(dir, { recursive: true, force: true });
  const pt = originPromptText({ origin: 'https://xn--pple-43d.com', originUnicode: 'https://аpple.com', ipLiteral: false });
  ok('origin prompt shows punycode and Unicode forms', pt.message.includes('Allow Rivet at https://xn--pple-43d.com to open remote sessions?') && pt.detail.includes('xn--pple-43d.com') && pt.detail.includes('аpple.com'));
  const mt = meshPromptText({ origin: O, originUnicode: O, meshHost: 'mesh.example.com', meshDomain: 'dom1' });
  ok('mesh prompt shows origin, host, domain (strings only, no fingerprint, says nothing was contacted)', mt.detail.includes(O) && mt.detail.includes('mesh.example.com') && mt.detail.includes('dom1') && !mt.detail.includes('SHA-384') && /not contacted it yet/.test(mt.detail));
  const ct = certPromptText({ meshHost: 'mesh.example.com', fingerprint: 'ab'.repeat(48), changed: false });
  ok('certificate prompt shows host and SHA-384 fingerprint', ct.detail.includes('mesh.example.com') && ct.detail.includes('ab'.repeat(48)) && ct.detail.includes('SHA-384') && !/changed/.test(ct.message));
  ok('certificate prompt says so when the certificate changed', /changed/.test(certPromptText({ meshHost: 'm', fingerprint: 'cd'.repeat(48), changed: true }).message));
  ok('host-changed mesh prompt says the server changed', /has changed/.test(meshPromptText({ origin: O, originUnicode: O, meshHost: 'm', meshDomain: '', changed: 'host' }).message));
  // staged pinning: host first (no cert), then cert; host change drops the cert pin, re-approving the same host keeps it
  { const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'orig2-')); const st = new OriginStore(path.join(dir2, 'o.json')); st.approveOrigin(O);
    st.pinMeshHost(O, 'm.example.com', ''); ok('stage 1: host+domain pinned, certificate not', st.isMeshHostPinned(O, 'm.example.com', '') && !st.isCertPinned(O, 'ab'.repeat(48)) && st.isCertPinned(O, undefined));
    st.pinCert(O, 'ab'.repeat(48)); ok('stage 2: certificate pinned', st.isCertPinned(O, 'ab'.repeat(48)) && !st.isCertPinned(O, 'cd'.repeat(48)));
    st.pinMeshHost(O, 'm.example.com', ''); ok('re-approving the same host keeps the certificate pin', st.isCertPinned(O, 'ab'.repeat(48)));
    st.pinMeshHost(O, 'other.example.com', ''); ok('a different host drops the certificate pin', !st.isCertPinned(O, 'ab'.repeat(48)) && !st.isMeshHostPinned(O, 'm.example.com', ''));
    fs.rmSync(dir2, { recursive: true, force: true }); }

  // ---- finding 4: mesh.userid exactly as the contract says ------------------------------------------------------------------
  const uidOk = (u) => validateRedeem(goodWith({ mesh: { ...good().mesh, userid: u } }), O).ok;
  ok('userid: normal name accepted', uidOk('user//testadmin') && uidOk('user//rivet-12'));
  ok('userid: 128 characters accepted, 129 and 256 refused', uidOk('user//' + 'a'.repeat(128)) && !uidOk('user//' + 'a'.repeat(129)) && !uidOk('user//' + 'a'.repeat(256)));
  ok('userid: empty name refused', !uidOk('user//'));
  ok('userid: control characters refused (NUL, BEL, DEL, C1)', ['\u0000', '\u0007', '\u007f', '\u0085', '\u009f', '\n', '\t'].every((c) => !uidOk(`user//ab${c}c`)));
  ok('userid: bidi and format characters refused (RLO, LRM, ALM U+061C, WJ U+2060, U+2064, soft hyphen, U+180E, U+FFF9, ZWSP, BOM)', ['\u202e', '\u200e', '\u061c', '\u2060', '\u2064', '\u00ad', '\u180e', '\ufff9', '\ufffb', '\u200b', '\ufeff', '\u2066'].every((c) => !uidOk(`user//ab${c}c`) && !uidOk(`user//ab${c}`)));
  ok('userid: U+2028 / U+2029 refused', !uidOk('user//a\u2028b') && !uidOk('user//a\u2029b'));
  ok('userid: slash in the name refused', !uidOk('user//a/b') && !uidOk('user///x'));
  ok('userid: leading or trailing whitespace refused (space, tab, NBSP, ideographic space)', [' x', 'x ', '\u00a0x', 'x\u3000'].every((n) => !uidOk('user//' + n)));
  ok('userid: an inner space is allowed (contract only forbids leading/trailing)', uidOk('user//John Smith'));
  ok('userid: domain part as before (must match mesh.domain, charset)', !uidOk('user/dom1/x') && !uidOk('user/' + 'a'.repeat(33) + '/x') && !uidOk('usr//x') && validUserName('abc'));
  ok('userid: non-Latin letters are fine', uidOk('user//\u00fcser') && uidOk('user//\u7528\u6237'));

  // ---- finding 5: sanitiseText strips every format character --------------------------------------------------------------
  const allCf = ['\u061c', '\u2060', '\u2061', '\u2062', '\u2063', '\u2064', '\u00ad', '\u180e', '\ufff9', '\ufffa', '\ufffb', '\u200b', '\u200f', '\u202e', '\u2066', '\u2069', '\ufeff', '\u0000', '\u0007', '\u009f', '\u2028'];
  ok('sanitiseText strips U+061C, U+2060-2064, U+00AD, U+180E, U+FFF9-FFFB and the rest', allCf.every((c) => sanitiseText(`a${c}b`) === 'ab'), allCf.filter((c) => sanitiseText(`a${c}b`) !== 'ab').map((c) => c.charCodeAt(0).toString(16)).join());
  ok('sanitisePath strips the same set', allCf.every((c) => sanitisePath(`/a${c}b`) === '/ab'));
  { const cf = []; for (let c = 0; c < 0x10ffff; c++) { if (c >= 0xd800 && c < 0xe000) continue; const ch = String.fromCodePoint(c); if (/\p{Cf}/u.test(ch)) cf.push(ch); } ok(`every Unicode Cf character is stripped (${cf.length} checked)`, cf.every((ch) => sanitiseText(`a${ch}b`) === 'ab' && sanitisePath(`a${ch}b`) === 'ab')); }
  ok('sanitiseText keeps ordinary text, caps length', sanitiseText('Hello w\u00f6rld') === 'Hello w\u00f6rld' && sanitiseText('x'.repeat(500)).length === 200);

  // ---- finding 4/5: report.url is the normalised validated URL --------------------------------------------------------------
  { const r1 = validateRedeem(goodWith({ report: { url: 'HTTPS://Rivet.Example.COM:443/api/v1/endpoint_console/events', token: 'rpt_abcdefgh', paths: false } }), O);
    ok('report.url stored as the normalised href (what was validated is what is sent)', r1.ok && r1.value.report.url === new URL('https://rivet.example.com/api/v1/endpoint_console/events').href && r1.value.report.url === 'https://rivet.example.com/api/v1/endpoint_console/events', r1.ok && r1.value.report.url);
    const r2 = validateRedeem(goodWith({ report: { url: 'https://rivet.example.com/a/../api/v1/endpoint_console/events?x=1\t', token: 'rpt_abcdefgh', paths: false } }), O);
    ok('report.url dot-segments and tab are normalised away, same origin', r2.ok && r2.value.report.url === 'https://rivet.example.com/api/v1/endpoint_console/events?x=1', r2.ok && r2.value.report.url);
    ok('report.url on another origin, other port, or http still refused', ['https://evil.example/e', 'https://rivet.example.com:8443/e', 'http://rivet.example.com/e',].every((u) => !validateRedeem(goodWith({ report: { url: u, token: 'rpt_abcdefgh', paths: false } }), O).ok));
    const r3 = validateRedeem(goodWith({ report: { url: 'https://rivet.example.com\\@evil.example/e', token: 'rpt_abcdefgh', paths: false } }), O);
    ok('report.url backslash trick: what is sent is the normalised URL on the approved origin only', r3.ok && new URL(r3.value.report.url).origin === O && r3.value.report.url === 'https://rivet.example.com/@evil.example/e', r3.ok && r3.value.report.url); }

  // ---- finding 2: Core-supplied mesh.server host rules ---------------------------------------------------------------------
  const srvOk = (u, dev = false) => validateRedeem(goodWith({ mesh: { ...good().mesh, server: u } }), O, { allowDevLocalhost: dev }).ok;
  ok('mesh.server: a normal public name or public IP is accepted', srvOk('https://mesh.example.com') && srvOk('https://mesh.example.com:8443') && srvOk('https://8.8.8.8') && srvOk('https://[2606:4700::1111]'));
  const internal = ['https://127.0.0.1', 'https://127.1.2.3', 'https://10.0.0.5', 'https://172.16.0.1', 'https://172.31.255.255', 'https://192.168.1.1', 'https://169.254.169.254', 'https://169.254.0.1', 'https://0.0.0.0', 'https://100.64.0.1', 'https://224.0.0.1', 'https://255.255.255.255', 'https://[::1]', 'https://[::]', 'https://[fe80::1]', 'https://[fd00:ec2::254]', 'https://[fc00::1]', 'https://[::ffff:127.0.0.1]', 'https://[::ffff:169.254.169.254]', 'https://[::ffff:10.0.0.1]', 'https://[ff02::1]', 'https://localhost', 'https://localhost:22', 'https://foo.localhost', 'https://metadata.google.internal'];
  ok('mesh.server: loopback, private, link-local, metadata, CGNAT, unspecified, multicast and localhost names are refused', internal.every((u) => !srvOk(u)), internal.filter((u) => srvOk(u)).join());
  ok('mesh.server: a public address next to a private range is accepted (172.32, 192.169, 11.0.0.1)', srvOk('https://172.32.0.1') && srvOk('https://192.169.0.1') && srvOk('https://11.0.0.1') && srvOk('https://169.255.0.1'));
  ok('mesh.server: dev exception (unpackaged + dev flag) allows the localhost test Mesh', srvOk('https://localhost:4431', true) && srvOk('https://127.0.0.1:4431', true));
  ok('mesh.server: port 0, 65536, leading zero, http and path forms are refused', ['https://mesh.example.com:0', 'https://mesh.example.com:65536', 'https://mesh.example.com:08443', 'http://mesh.example.com', 'https://mesh.example.com/x', 'https://mesh.example.com:99999'].every((u) => !srvOk(u)) && srvOk('https://mesh.example.com:65535') && srvOk('https://mesh.example.com:1'));
  ok('isInternalAddress / meshHostAllowed direct', isInternalAddress('10.1.1.1') && !isInternalAddress('1.1.1.1') && !meshHostAllowed('localhost', false) && meshHostAllowed('mesh.example.com', false) && meshHostAllowed('localhost', true));

  // ---- report sanitisation and behaviour ------------------------------------------------------------------------------
  ok('sanitisePath strips controls and caps at 256', sanitisePath('/a/\u0000b\n/c‮') === '/a/b/c' && sanitisePath('x'.repeat(1000)).length === 256);
  const sent = []; let mode = 200;
  const tr = async (req) => { sent.push(req); if (mode === 'throw') throw new HttpError('network'); return { status: mode, headers: {}, body: '{}' }; };
  const mk = (paths) => new Reporter({ url: O + '/e', token: 'TOKEN-SECRET-123', sessionId: 's1', kind: 'files', node: NODE, paths, transport: tr, flushMs: 3600000 });
  let rp = mk(false);
  rp.add('file_upload', { result: 'ok', bytes: 10, path: '/secret/path', clipboardText: 'LEAK', text: 'LEAK' }); rp.add('session_start'); rp.add('bogus_type'); rp.add('chat_start'); rp.add('file_delete', { count: 3 });
  await rp.end();
  let body = JSON.parse(sent[0].body);
  ok('batch format and bearer header', sent[0].headers.authorization === 'Bearer TOKEN-SECRET-123' && body.session_id === 's1' && body.events.length === 3);
  ok('no path when report.paths=false', body.events.every((e) => !('path' in e)) && !sent[0].body.includes('/secret/path'));
  ok('unknown and reserved types dropped; extra fields never copied', !sent[0].body.includes('LEAK') && !sent[0].body.includes('chat_start') && !sent[0].body.includes('bogus'));
  ok('events carry type, ts, kind, node, result', body.events.every((e) => e.type && /^\d{4}-/.test(e.ts) && e.kind === 'files' && e.node === NODE && e.result));
  ok('token not in body', !sent[0].body.includes('TOKEN-SECRET'));
  sent.length = 0; rp = mk(true); rp.add('file_upload', { path: '/ok/\u0007path' + 'p'.repeat(400), bytes: 5.7, count: -1 }); await rp.end();
  body = JSON.parse(sent[0].body);
  ok('path included only when paths=true, sanitised and capped', body.events[0].path.length === 256 && !/\u0007/.test(body.events[0].path) && body.events[0].bytes === 5 && !('count' in body.events[0]));
  sent.length = 0; mode = 'throw'; rp = mk(false); rp.add('session_start'); await rp.end();
  ok('failing Core never throws and gives up after retries', rp.pending === 0 && sent.length >= 2);
  sent.length = 0; mode = 401; rp = mk(false); rp.add('session_start'); await rp.flush(true); rp.add('session_end'); await rp.flush(true);
  ok('401 stops reporting for the session', rp.dead && sent.length === 1);
  sent.length = 0; mode = 400; rp = mk(false); rp.add('session_start'); await rp.flush(true);
  ok('400 drops the batch without retry', sent.length === 1 && rp.pending === 0 && !rp.dead);
  sent.length = 0; mode = 200; rp = mk(false); for (let i = 0; i < 700; i++) rp.add('file_upload');
  ok('queue capped at 500 (oldest dropped)', rp.pending === 500); await rp.end();
  ok('batches of at most 100 events and 32 KB', sent.length === 5 && sent.every((q) => JSON.parse(q.body).events.length <= 100 && q.body.length < 32768), `requests=${sent.length}`);

  // ---- direct-mode policy ---------------------------------------------------------------------------------------------
  ok('reg output DWORD 1 -> on', parseRegQuery('\r\nHKEY_LOCAL_MACHINE\\Software\\RivetConsole\r\n    AllowDirectMode    REG_DWORD    0x1\r\n\r\n'));
  ok('reg output DWORD 0 / 2 / string / missing -> off', ['0x0', '0x2', '0x10'].every((x) => !parseRegQuery(`    AllowDirectMode    REG_DWORD    ${x}\r\n`)) && !parseRegQuery('    AllowDirectMode    REG_SZ    1\r\n') && !parseRegQuery('ERROR: The system was unable to find the specified registry key or value.') && !parseRegQuery(''));
  const win = { isPackaged: true, platform: 'win32' };
  ok('packaged win32 reads registry (on)', await readDirectMode({ ...win, runReg: async () => '    AllowDirectMode    REG_DWORD    0x1\r\n' }));
  ok('registry error -> off', !(await readDirectMode({ ...win, runReg: async () => { throw new Error('boom'); } })));
  ok('registry hang -> off after timeout (never blocks)', await (async () => { const t0 = Date.now(); const rv = await Promise.race([readDirectMode({ ...win, runReg: () => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 50)) }), new Promise((r) => setTimeout(() => r('hung'), 2000))]); return rv === false && Date.now() - t0 < 1500; })());
  ok('env RIVET_CONSOLE_DIRECT ignored when packaged', !(await readDirectMode({ ...win, env: { RIVET_CONSOLE_DIRECT: '1' }, runReg: async () => '' })));
  ok('env RIVET_CONSOLE_DIRECT honoured when not packaged', await readDirectMode({ isPackaged: false, platform: 'linux', env: { RIVET_CONSOLE_DIRECT: '1' } }));
  ok('non-windows, no env -> off', !(await readDirectMode({ isPackaged: false, platform: 'linux', env: {} })));
  ok('env value other than 1 -> off', !(await readDirectMode({ isPackaged: false, platform: 'linux', env: { RIVET_CONSOLE_DIRECT: 'true' } })));

  // ---- finding 1: reg.exe is a fixed absolute path; a hostile environment cannot change which binary runs -----------------------
  { const calls = []; const spawn = (file, args, opts, cb) => { calls.push({ file, args, env: opts.env }); cb(null, '    AllowDirectMode    REG_DWORD    0x1\r\n'); };
    const hostile = { SystemRoot: 'C:\\Users\\tech\\evil', windir: 'C:\\Users\\tech\\evil', SYSTEMROOT: 'D:\\x', PATH: 'C:\\Users\\tech\\bin', PATHEXT: '.CMD' };
    const saved = { ...process.env }; Object.assign(process.env, hostile);
    const on = await readDirectMode({ isPackaged: true, platform: 'win32', env: hostile, execFile: spawn, exists: () => true });
    for (const k of Object.keys(hostile)) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; }
    ok('REG_EXE is the fixed absolute C:\\Windows\\System32\\reg.exe', REG_EXE === 'C:\\Windows\\System32\\reg.exe');
    ok('hostile SystemRoot / windir / PATH (process env and deps env) cannot change which binary runs', calls.length === 1 && calls[0].file === REG_EXE && calls[0].args.join(' ') === 'query HKLM\\Software\\RivetConsole /v AllowDirectMode', calls[0] && calls[0].file);
    ok('the child gets a fixed environment, not the technician\'s', calls[0].env.SystemRoot === 'C:\\Windows' && !('PATH' in calls[0].env) && !JSON.stringify(calls[0].env).includes('evil'));
    ok('the (spawned) answer still decides: 1 -> on', on === true);
    let ran = 0; const off = await readDirectMode({ isPackaged: true, platform: 'win32', execFile: (f, a, o, cb) => { ran++; cb(null, ''); }, exists: (f) => f !== REG_EXE });
    ok('reg.exe missing at the fixed path -> OFF, and nothing is run (fail closed, no search elsewhere)', off === false && ran === 0);
    ok('spawn error -> off', !(await readDirectMode({ isPackaged: true, platform: 'win32', execFile: (f, a, o, cb) => cb(new Error('x'), ''), exists: () => true })));
    const fsPolicy = fs.readFileSync(path.join(__dirname, '..', 'src', 'policy.ts'), 'utf8').replace(/\/\/.*$/gm, '');
    ok('policy.ts source never reads SystemRoot/windir/PATH', !/SystemRoot\s*\|\||process\.env\.(SystemRoot|windir|PATH)/i.test(fsPolicy)); }

  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();
