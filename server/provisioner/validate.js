'use strict';
// Input validation and the rights presets. No input is ever interpolated into a shell command or a path; everything is matched against these patterns first.
const ACCOUNT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

// Device group rights (MESHRIGHT_* in meshuser.js of the pinned MeshCentral).
const R = {
  REMOTECONTROL: 0x8, AGENTCONSOLE: 0x10, REMOTEVIEWONLY: 0x100, NOTERMINAL: 0x200, NOFILES: 0x400, CHATNOTIFY: 0x4000,
  REMOTECOMMAND: 0x20000, DEVICEDETAILS: 0x100000, NOREGISTRY: 0x400000, NOSOFTWARE: 0x800000,
  EDITMESH: 0x1, MANAGEUSERS: 0x2, MANAGECOMPUTERS: 0x4,
};
// Site rights (SITERIGHT_*): the service account holds MANAGEUSERS only; technician accounts get NONEWGROUPS.
const SITE = { MANAGEUSERS: 0x2, LOCKED: 0x20, NONEWGROUPS: 0x40, NOMESHCMD: 0x80 };
const TECH_SITE_RIGHTS = SITE.NONEWGROUPS;
// Positive marker: every account the provisioner creates carries this realname (MeshCentral stores it at adduser and returns it in the users list). The provisioner
// only ever acts on accounts that carry it AND the technician site rights, so ordinary human accounts (site rights 0 or undefined) are never touched.
const MANAGED_REALNAME = 'Rivet technician (provisioned)';
const PROVISIONABLE_SITE_MASK = SITE.LOCKED | SITE.NONEWGROUPS | SITE.NOMESHCMD;   // the only site bits an account may carry to be managed by the provisioner

const PRESETS = Object.freeze({
  // remote control (desktop, keyboard, clipboard, file manager), terminal and agent console, chat/notify, device details. No group administration.
  support: R.REMOTECONTROL | R.AGENTCONSOLE | R.CHATNOTIFY | R.REMOTECOMMAND | R.DEVICEDETAILS,
  // see the screen and device details only: view-only desktop, and terminal, files, registry and software are explicitly denied.
  view: R.REMOTEVIEWONLY | R.NOTERMINAL | R.NOFILES | R.NOREGISTRY | R.NOSOFTWARE | R.DEVICEDETAILS,
});
const FORBIDDEN_PRESET_BITS = R.EDITMESH | R.MANAGEUSERS | R.MANAGECOMPUTERS;   // group administration and user management, never granted

const isAccount = (s) => typeof s === 'string' && ACCOUNT_RE.test(s);
const isGroup = (s) => typeof s === 'string' && GROUP_RE.test(s) && !s.endsWith(' ');

/** Parses a path segment: percent-decoding must succeed. Returns null for anything that does not decode cleanly. */
function decodeSegment(seg) { try { return decodeURIComponent(seg); } catch { return null; } }

module.exports = { ACCOUNT_RE, GROUP_RE, R, SITE, TECH_SITE_RIGHTS, MANAGED_REALNAME, PROVISIONABLE_SITE_MASK, PRESETS, FORBIDDEN_PRESET_BITS, isAccount, isGroup, decodeSegment };
