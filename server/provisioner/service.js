'use strict';
// The provisioner's operations, expressed as MeshCentral control-channel actions (checked against meshuser.js of the pinned commit):
//   users / meshes (list), adduser, edituser, deleteuser, createmesh, addmeshuser, removemeshuser, createInviteLink.
// `control` is anything with request(action, params, expectActions) and a `connected` flag (MeshControl, or a fake in tests).
// Every write is idempotent: it looks the resource up first and only acts when the state differs. Writes on the same resource are serialised.
const { MeshError } = require('./mesh');
const V = require('./validate');

class ApiError extends Error { constructor(status, code, detail) { super(code); this.status = status; this.code = code; this.detail = detail; } }

const FULL_ADMIN = 0xFFFFFFFF;
const siteRights = (u) => (u && typeof u.siteadmin === 'number' ? u.siteadmin >>> 0 : 0);
const accountName = (userid) => String(userid).split('/')[2] || '';

function createService({ control, queue, cfg, log = () => {}, now = Date.now }) {
  const reserved = new Set([cfg.serviceAccount, cfg.bootstrapAccount]);

  // A Mesh reply that is not the expected success: Mesh's own text goes to the log only, the caller gets a generic code.
  function fail(action, res) { throw new ApiError(502, 'mesh_error', `${action}: ${String(res && res.result).slice(0, 120)}`); }
  async function call(action, params, expect) { const res = await control.request(action, params, expect); return res; }

  // Each Mesh list call is a full dump. Concurrent callers share ONE in-flight request per list (so a burst of N API calls costs one Mesh call, never N), and any
  // write drops the shared result before and after it runs, so a read that follows a completed write never sees pre-write data.
  const inflight = { users: null, meshes: null };
  const shared = (key, load) => {
    if (!inflight[key]) { const p = load(); inflight[key] = p; const clear = () => { if (inflight[key] === p) inflight[key] = null; }; p.then(clear, clear); }
    return inflight[key];
  };
  const dropShared = () => { inflight.users = null; inflight.meshes = null; };
  async function write(action, params) { dropShared(); try { return await call(action, params); } finally { dropShared(); } }

  const listUsers = () => shared('users', async () => {
    const res = await call('users', {});
    if (!Array.isArray(res.users)) fail('users', res);
    return res.users;
  });
  const listMeshes = () => shared('meshes', async () => {
    const res = await call('meshes', {});
    if (!Array.isArray(res.meshes)) fail('meshes', res);
    return res.meshes.filter((m) => m && m.mtype === 2 && !m.deleted);
  });
  const findUser = async (name) => (await listUsers()).find((u) => u._id === 'user//' + name);
  const findGroups = async (name) => (await listMeshes()).filter((m) => m.name === name);
  async function oneGroup(name) {
    const g = await findGroups(name);
    if (g.length > 1) throw new ApiError(409, 'group_ambiguous', `${g.length} groups named ${name}`);
    return g[0];
  }

  // An account the provisioner may change or remove needs POSITIVE evidence that it created it: the realname marker set at adduser, plus the technician site right
  // "no new groups" (64) and no site bit beyond lock / no-new-groups / no-tools. Site rights 0 or undefined (an ordinary human account) is NOT enough, nor is an
  // account with the right rights but no marker. Reserved and administrator accounts are refused as well.
  function managed(u) {
    if (!u || typeof u._id !== 'string' || !u._id.startsWith('user//') || reserved.has(accountName(u._id))) return false;
    if (u.realname !== V.MANAGED_REALNAME || typeof u.siteadmin !== 'number') return false;
    const s = siteRights(u);
    return s !== FULL_ADMIN && (s & V.TECH_SITE_RIGHTS) !== 0 && ((s & ~V.PROVISIONABLE_SITE_MASK) >>> 0) === 0;
  }
  const protectedAccount = (name) => new ApiError(409, 'protected_account', name);

  return {
    ApiError,

    health() { return { ok: true, ready: !!control.connected }; },

    // ---- accounts ----
    putAccount(name) {
      if (reserved.has(name)) throw protectedAccount(name);
      return queue.run(['acct:' + name], async () => {
        const userid = 'user//' + name;
        const u = await findUser(name);
        if (u) { if (!managed(u)) throw protectedAccount(name); return { userid, created: false }; }
        // randomPassword: MeshCentral generates a password nobody (including us) ever sees. The account signs in with login cookies only.
        const r = await write('adduser', { username: name, randomPassword: true, siteadmin: V.TECH_SITE_RIGHTS, realname: V.MANAGED_REALNAME });
        if (r.result === 'ok') return { userid, created: true };
        if (r.result === 'User already exists') { const again = await findUser(name); if (managed(again)) return { userid, created: false }; throw protectedAccount(name); }
        return fail('adduser', r);
      });
    },
    // Removal is the only offboarding offered: a Mesh "locked" account can still open control sessions with a login cookie (verified by test), so locking would not
    // stop Rivet-signed sign-ins. Deleting also removes the account's links from every device group.
    deleteAccount(name) {
      if (reserved.has(name)) throw protectedAccount(name);
      return queue.run(['acct:' + name], async () => {
        const userid = 'user//' + name;
        const u = await findUser(name);
        if (!u) return { userid, deleted: false };
        if (!managed(u)) throw protectedAccount(name);
        const r = await write('deleteuser', { userid });
        if (r.result !== 'ok' && r.result !== 'User does not exists') fail('deleteuser', r);
        return { userid, deleted: true };
      });
    },

    // ---- groups ----
    async listGroups() { return (await listMeshes()).map((m) => ({ name: m.name, meshid: m._id })); },
    putGroup(name) {
      return queue.run(['group:' + name], async () => {
        const g = await oneGroup(name);
        if (g) return { meshid: g._id, created: false };
        const r = await write('createmesh', { meshname: name, meshtype: 2, desc: 'Provisioned by Rivet' });
        if (r.result === 'ok' && typeof r.meshid === 'string') return { meshid: r.meshid, created: true };
        return fail('createmesh', r);
      });
    },

    // ---- memberships ----
    async listMembers(group) {
      const g = await oneGroup(group); if (!g) throw new ApiError(404, 'group_not_found');
      return Object.entries(g.links || {}).filter(([id]) => id.startsWith('user/')).map(([id, l]) => {
        const rights = (l.rights >>> 0);
        const preset = Object.keys(V.PRESETS).find((k) => V.PRESETS[k] === rights) || 'custom';
        return { account: accountName(id), preset, rights };
      });
    },
    putMember(group, account, preset) {
      if (!V.PRESETS[preset]) throw new ApiError(400, 'invalid_preset');
      if (reserved.has(account)) throw protectedAccount(account);
      return queue.run(['group:' + group, 'acct:' + account], async () => {
        const g = await oneGroup(group); if (!g) throw new ApiError(404, 'group_not_found');
        const u = await findUser(account); if (!u) throw new ApiError(404, 'account_not_found');
        if (!managed(u)) throw protectedAccount(account);
        const userid = 'user//' + account, want = V.PRESETS[preset] >>> 0;
        const have = g.links && g.links[userid] ? (g.links[userid].rights >>> 0) : null;
        if (have === want) return { group, account, preset, rights: want, changed: false };
        const r = await write('addmeshuser', { meshid: g._id, userids: [userid], meshadmin: want });
        if (!(r.success === 1 && r.failed === 0)) fail('addmeshuser', r);
        // Read it back: the stored rights must be exactly the preset (never trust the reply alone).
        const g2 = await oneGroup(group);
        const stored = g2 && g2.links && g2.links[userid] ? (g2.links[userid].rights >>> 0) : null;
        if (stored !== want) throw new ApiError(502, 'mesh_error', `rights readback ${stored} != ${want}`);
        return { group, account, preset, rights: want, changed: true };
      });
    },
    deleteMember(group, account) {
      if (reserved.has(account)) throw protectedAccount(account);
      return queue.run(['group:' + group, 'acct:' + account], async () => {
        const g = await oneGroup(group); if (!g) throw new ApiError(404, 'group_not_found');
        const u = await findUser(account);
        if (u && !managed(u)) throw protectedAccount(account);
        const userid = 'user//' + account;
        if (!g.links || !g.links[userid]) return { group, account, removed: false };
        const r = await write('removemeshuser', { meshid: g._id, userid });
        if (r.result !== 'ok' && r.result !== 'User not in group') fail('removemeshuser', r);
        return { group, account, removed: r.result === 'ok' };
      });
    },

    // ---- agent install link ----
    async agentLink(group, os, hours) {
      if (os !== 'windows') throw new ApiError(400, 'unsupported_os');
      const g = await oneGroup(group); if (!g) throw new ApiError(404, 'group_not_found');
      // agents:1 = the invitation page offers the Windows installers only; flags:0 = the standard install (no extra install options).
      const r = await call('createInviteLink', { meshid: g._id, expire: hours, flags: 0, agents: 1 });
      if (typeof r.cookie !== 'string' || !/^[A-Za-z0-9@$+\/=_-]{20,2048}$/.test(r.cookie)) return fail('createInviteLink', r);
      const port = cfg.aliasPort === 443 ? '' : ':' + cfg.aliasPort;
      return { url: `https://${cfg.hostname}${port}/agentinvite?c=${r.cookie}`, expires: new Date(now() + hours * 3600000).toISOString(), expires_hours: hours, meshid: g._id };
    },
  };
}

module.exports = { createService, ApiError, MeshError };
