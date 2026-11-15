// Protocol test for ChatSession against the live test server + Linux test agent.
// The "end user" is played by a raw second websocket speaking the web messenger page's protocol
// (the headless Linux agent cannot present a chat UI). Needs test-env.sh up + test-agent.sh.
const assert = require('assert');
const WebSocket = require('ws');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { ChatSession, exportTranscript, messengerId } = require('../dist/chat/session.js');
const S = 'https://localhost:4431';
const ok = (n, d) => console.log('PASS', n, d || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(50); } throw new Error('timeout waiting for ' + what); }

// End-user stand-in: joins the same relay id with NO authentication, like the page opened by the agent.
function endUser(id) {
  const ws = new WebSocket(`wss://localhost:4431/meshrelay.ashx?id=${id}`, { rejectUnauthorized: false });
  const u = { ws, frames: [], paired: false, closed: false, binary: 0 };
  ws.on('message', (d, bin) => { if (bin) { u.binary++; return; } const s = d.toString(); if (!u.paired && (s === 'c' || s === 'cr')) { u.paired = true; return; } u.frames.push(s); });
  ws.on('close', () => { u.closed = true; });
  ws.on('error', () => { u.closed = true; });
  u.chats = () => u.frames.map((f) => { try { return JSON.parse(f); } catch { return {}; } }).filter((m) => m.action === 'chat').map((m) => m.msg);
  u.send = (o) => ws.send(JSON.stringify(o));
  return u;
}

(async () => {
  const p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh' && d.online);
  assert(dev, 'dev-mesh online');
  const replies = []; c.ws.on('message', (m) => { try { const j = JSON.parse(m.toString()); if (j.type === 'openUrl' || j.action === 'openUrl') replies.push(j); } catch { /* */ } });

  // --- 1. url mode (no userid known): random relay id, agent asked to open it
  const s = new ChatSession(c, dev.id, { deviceName: 'dev-mesh', techName: 'Tester', waitMs: 60000 });
  const states = [], msgs = [], typ = [], ended = [];
  s.on('state', (x) => states.push(x.state)); s.on('message', (m) => msgs.push(m)); s.on('typing', (v) => typ.push(v)); s.on('ended', (x) => ended.push(x));
  await s.open(); ok('open() resolves, state', s.state);
  assert.strictEqual(s.state, 'waiting'); assert(/^meshmessenger\/node%2F%2F.+\/user%2F%2F[0-9a-f]{24}$/.test(s.id || s['id']), 'id format ' + s['id']);
  ok('relay id format (7 path parts after decode)', decodeURIComponent(s['id']).split('/').length + ' parts');
  assert.strictEqual(decodeURIComponent(s['id']).split('/').length, 7);
  const openUrlReply = await until(() => replies[0], 8000, 'agent openUrl reply').catch(() => null);
  console.log(openUrlReply ? 'INFO agent replied to openUrl: ' + JSON.stringify({ type: openUrlReply.type, success: openUrlReply.success, url: openUrlReply.url }) : 'INFO no openUrl reply seen from agent');

  // waiting state outlasts the relay's 15 s hold: we re-join without re-asking the agent
  await sleep(17000);
  assert.strictEqual(s.state, 'waiting'); ok('still waiting after >15 s (relay re-join works)');

  const u = endUser(s['id']);
  await until(() => s.state === 'connected' && u.paired, 8000, 'pairing');
  ok('paired with end-user client; states', states.join('>'));

  // technician -> user
  const m1 = s.send('hello from tech <b>&"\'</b>');
  assert(m1 && m1.from === 'tech');
  await until(() => u.chats().length === 1, 3000, 'user receives');
  assert.strictEqual(u.chats()[0], 'hello from tech <b>&"\'</b>');
  const raw = JSON.parse(u.frames.find((f) => f.includes('"chat"'))); assert.deepStrictEqual(Object.keys(raw).sort(), ['action', 'msg']);
  ok('message tech -> user is a TEXT frame {action:chat,msg}', JSON.stringify(raw));
  assert.strictEqual(u.binary, 0);

  // user -> technician, incl. typing + unicode + multiline
  u.send({ action: 'outtext', value: true }); await until(() => s.peerTyping, 2000, 'typing on');
  u.send({ action: 'chat', msg: 'Hi tech\nline2 \u{1F600} <img src=x onerror=alert(1)>' });
  await until(() => msgs.filter((m) => m.from === 'user').length === 1, 3000, 'tech receives');
  assert.strictEqual(msgs.filter((m) => m.from === 'user')[0].text, 'Hi tech\nline2 \u{1F600} <img src=x onerror=alert(1)>');
  assert.strictEqual(s.peerTyping, false); assert.deepStrictEqual(typ, [true, false]);
  ok('message user -> tech, typing indicator on then cleared by message');

  // our typing
  s.setTyping(true); await until(() => u.frames.some((f) => f.includes('"outtext"')), 2000, 'outtext'); s.setTyping(false);
  ok('typing indicator tech -> user');

  // ping/pong control channel
  u.send({ ctrlChannel: '102938', type: 'ping' }); // not answered by relay; our session answers pings from the relay only
  // garbage / hostile frames never crash
  u.ws.send('{not json'); u.ws.send(Buffer.from([1, 2, 3])); u.send({ action: 'chat', msg: 12345 }); u.send({ action: 'chat', msg: 'x'.repeat(20000) });
  u.send({ action: 'webRtcSdp', sdp: {}, id: 1 }); u.send({ action: 'random', random: 0.99 });
  await until(() => msgs.filter((m) => m.from === 'user').length === 2, 3000, 'oversize message truncated');
  assert.strictEqual(msgs.filter((m) => m.from === 'user')[1].text.length, 8000);
  assert.strictEqual(s.state, 'connected'); ok('malformed / binary / non-string / oversize / webrtc frames handled (truncate to 8000)');

  // limits on send
  assert.strictEqual(s.send('   '), null); assert.strictEqual(s.send(''), null);
  ok('empty message not sent');

  // transcript
  const tr = exportTranscript(s);
  assert(/Chat transcript - dev-mesh/.test(tr) && /Tester> hello from tech/.test(tr) && /User> Hi tech\n    line2/.test(tr));
  ok('exportTranscript', '\n' + tr.split('\n').slice(0, 9).join('\n'));

  // user closes page -> ended
  u.ws.close(); await until(() => ended.length === 1, 4000, 'ended');
  assert.strictEqual(ended[0].reason, 'peer-closed'); assert.strictEqual(s.state, 'ended');
  assert.strictEqual(s.send('late'), null); ok('peer close -> ended(peer-closed), send refused', JSON.stringify(ended[0]));

  // reopen keeps history
  const before = s.history.length;
  const asked0 = replies.length;
  await s.open(); assert(s.history.length > before); assert.strictEqual(s.state, 'waiting');
  const u2 = endUser(s['id']); await until(() => s.state === 'connected', 8000, 're-pair');
  ok('reopen after ended keeps history and pairs again', 'history=' + s.history.length);
  s.close(); await until(() => u2.closed, 3000, 'user side sees close');
  assert.strictEqual(ended.length, 2); assert.strictEqual(ended[1].reason, 'local'); ok('local close() -> ended(local), peer socket closed');
  s.close(); assert.strictEqual(ended.length, 2); ok('double close is a no-op');

  // --- 2. official mode (server's own meshmessenger request) with explicit userid
  const o = new ChatSession(c, dev.id, { mode: 'official', userid: 'user//testadmin', waitMs: 30000 });
  await o.open();
  assert.strictEqual(o['id'], messengerId(dev.id, 'user//testadmin'));
  const u3 = endUser(o['id']); await until(() => o.state === 'connected', 8000, 'official pair');
  o.send('official ok'); await until(() => u3.chats()[0] === 'official ok', 3000, 'official msg');
  ok('official mode: id = meshmessenger/<node>/<user>, server request accepted, chat flows', o['id']);
  o.close();

  // --- 3. no user ever shows up: ends with no-user
  const w = new ChatSession(c, dev.id, { waitMs: 3000 });
  const wend = []; w.on('ended', (x) => wend.push(x));
  await w.open(); await until(() => wend.length, 20000, 'no-user end');
  assert.strictEqual(wend[0].reason, 'no-user'); ok('no user within waitMs -> ended(no-user)', JSON.stringify(wend[0]));

  // --- 4. rejected: bad userid mode official without userid
  const bad = new ChatSession(Object.assign(Object.create(c), { userid: undefined, userinfo: undefined }), dev.id, { mode: 'official' });
  await bad.open().then(() => assert.fail('should reject'), (e) => ok('official mode without userid rejected', e.message));

  // --- 5. unpaired end user alone is held, not leaked: an unauthenticated peer cannot pair with another unauthenticated peer
  const a = endUser('meshmessenger/node%2F%2FAAAA/user%2F%2Fnobody'); const b = endUser('meshmessenger/node%2F%2FAAAA/user%2F%2Fnobody');
  await sleep(1500); assert(!a.paired && !b.paired); ok('two unauthenticated peers are never paired (server requires one authenticated side)');
  a.ws.close(); b.ws.close();

  // --- 6. auto mode never uses the predictable official id, even when the user id is known
  const au = new ChatSession(c, dev.id, { userid: 'user//testadmin', waitMs: 20000 });
  await au.open(); assert(/user%2F%2F[0-9a-f]{24}$/.test(au['id']), 'random id ' + au['id']); au.close();
  ok('mode auto with known userid -> URL mode (random relay id)');

  // --- 7. askAgain re-arms the dead timer
  const ag = new ChatSession(c, dev.id, { waitMs: 3000 }); const agEnd = []; ag.on('ended', (x) => agEnd.push(Date.now()));
  const t0 = Date.now(); await ag.open(); await sleep(2000); assert(ag.askAgain()); await sleep(2000);
  assert.strictEqual(agEnd.length, 0, 'still waiting after the ORIGINAL deadline (askAgain extended it)');
  await until(() => agEnd.length, 8000, 'extended no-user'); assert(agEnd[0] - t0 >= 4800, 'ended at ' + (agEnd[0] - t0));
  ok('askAgain re-arms the no-user timer', (agEnd[0] - t0) + ' ms');

  // --- 8. close() while connecting leaves an ended session without 'waiting' history, and nothing reconnects
  const cc = new ChatSession(c, dev.id, { waitMs: 20000 }); const op = cc.open(); cc.close(); await op.catch(() => {});
  await sleep(1500); assert.strictEqual(cc.state, 'ended'); assert(!cc.history.some((m) => /Waiting for the user/.test(m.text)), 'no waiting notice');
  ok('close() during connecting: ended, no waiting notice');

  // --- 9. failed re-join dial (relay refused) ends with network, leaves no timers/sockets after close
  let cookies = 0;
  const fake = { server: S, authCookie: async () => { cookies++; return c.authCookie(); }, wsOptions: () => c.wsOptions(), send: () => {} };
  const fj = new ChatSession(fake, dev.id, { waitMs: 120000 }); const fjEnd = []; fj.on('ended', (x) => fjEnd.push(x));
  await fj.open(); fake.server = 'https://localhost:1'; // every further dial is refused
  await until(() => fjEnd.length, 40000, 'network end after failed rejoins');
  assert.strictEqual(fjEnd[0].reason, 'network'); const n = cookies; await sleep(4000);
  assert.strictEqual(cookies, n, 'no stray retry after end'); assert(!fj['retry'] && !fj['deadTimer']);
  ok('refused re-join: ends(network) after bounded retries, no leaked chain', 'dials=' + n);
  // ...and a close() while a retry is pending stops the chain
  fake.server = S; const fk = new ChatSession(fake, dev.id, { waitMs: 120000 }); await fk.open(); fake.server = 'https://localhost:1';
  await until(() => fk['retry'], 30000, 'retry scheduled'); fk.close(); const n2 = cookies; await sleep(4000);
  assert.strictEqual(cookies, n2); assert.strictEqual(fk.state, 'ended');
  ok('close() with retry pending: no further dials');

  c.close(); console.log('ALL PASS'); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
