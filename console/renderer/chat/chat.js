'use strict';
// All remote text goes in through textContent only; nothing is ever assigned to innerHTML.
const $ = (id) => document.getElementById(id);
const list = $('list'), input = $('input'), sendBtn = $('send'), statusEl = $('status'), dot = $('dot');
let state = 'idle', typing = false, deviceName = '', baseTitle = document.title, unread = 0;
// Unread count in the window title while the window is in the background; a jump button when a message arrives above the fold.
function paintTitle() { document.title = (unread ? '(' + unread + ') ' : '') + baseTitle; }
function toBottom() { list.scrollTop = list.scrollHeight; $('jump').hidden = true; }

const STATUS = {
  idle: ['', 'Starting...'],
  connecting: ['wait', 'Connecting...'],
  waiting: ['wait', 'Waiting for the user to open the chat window on the device...'],
  connected: ['on', 'Connected'],
  ended: ['off', 'Chat ended'],
};
function setState(s, detail) {
  state = s;
  const [cls, text] = STATUS[s] || ['', s];
  dot.className = cls; statusEl.textContent = (deviceName ? deviceName + ': ' : '') + text + (s === 'ended' && detail ? ' (' + detail + ')' : '');
  const live = s === 'connected';
  input.disabled = !live; sendBtn.disabled = !live;
  $('ask').hidden = s !== 'waiting'; $('re').hidden = s !== 'ended';
  if (live) input.focus();
  if (!live) $('typing').hidden = true;
}
const fmt = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function addMessage(m) {
  if (!m || typeof m.text !== 'string') return;
  const kind = m.from === 'tech' || m.from === 'user' ? m.from : 'system';
  const el = document.createElement('div'); el.className = 'm ' + kind; el.dataset.seq = String(m.seq);
  el.appendChild(document.createTextNode(m.text));
  if (kind !== 'system') { const t = document.createElement('span'); t.className = 't'; t.textContent = fmt(m.ts); el.appendChild(t); }
  const stick = list.scrollTop + list.clientHeight >= list.scrollHeight - 40;
  list.appendChild(el); if (stick || kind === 'tech') toBottom(); else if (kind === 'user') $('jump').hidden = false;
  if (kind === 'user' && !document.hasFocus()) { unread++; paintTitle(); }
}
function submit() {
  const t = input.value;
  if (state !== 'connected' || !t.trim()) return;
  window.chat.send(t); input.value = ''; typing = false;
}
async function start() {
  const info = await window.chat.info(); if (info) { deviceName = info.name; baseTitle = info.title; paintTitle(); }
  const h = await window.chat.history();
  list.textContent = ''; h.messages.forEach(addMessage); setState(h.state);
  const r = await window.chat.open();
  if (!r.ok) { addMessage({ seq: 0, from: 'system', text: 'Could not start chat: ' + r.error, ts: Date.now() }); setState('ended', 'failed'); }
}
window.chat.onState((s) => setState(s.state, s.detail));
window.chat.onMessage(addMessage);
window.chat.onTyping((v) => { $('typing').hidden = !(v && state === 'connected'); });
window.chat.onEnded(() => { typing = false; });
$('form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } });
input.addEventListener('input', () => { const v = input.value.length > 0; if (v !== typing) { typing = v; window.chat.typing(v); } });
$('ask').addEventListener('click', () => window.chat.askAgain());
$('re').addEventListener('click', async () => { const r = await window.chat.open(); if (!r.ok) addMessage({ seq: 0, from: 'system', text: 'Could not start chat: ' + r.error, ts: Date.now() }); });
$('copy').addEventListener('click', async () => { await window.chat.copy(); const b = $('copy'); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy transcript'; }, 1500); });
list.addEventListener('scroll', () => { if (list.scrollTop + list.clientHeight >= list.scrollHeight - 40) $('jump').hidden = true; });
$('jump').addEventListener('click', () => { toBottom(); input.focus(); });
window.addEventListener('focus', () => { unread = 0; paintTitle(); if (!input.disabled) input.focus(); });
start();
