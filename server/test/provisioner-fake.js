'use strict';
// A small in-memory stand-in for MeshCentral's control channel, shaped like the real replies (checked against meshuser.js). Used by the unit tests only;
// the integration test talks to the real thing. delayMs makes every call yield, so concurrent callers genuinely interleave.
class FakeControl {
  constructor({ delayMs = 0 } = {}) {
    this.delayMs = delayMs; this.connected = true; this.calls = []; this.active = 0; this.maxActive = 0;
    this.users = { 'user//rivet-provisioner': { _id: 'user//rivet-provisioner', name: 'rivet-provisioner', siteadmin: 2 }, 'user//root': { _id: 'user//root', name: 'root', siteadmin: 0xFFFFFFFF } };
    this.meshes = {}; this.nextMesh = 1; this.failNext = null;
  }
  async request(action, params = {}) {
    this.calls.push({ action, params: { ...params } });
    this.active++; this.maxActive = Math.max(this.maxActive, this.active);
    try { if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs)); } finally { this.active--; }
    if (this.failNext) { const f = this.failNext; this.failNext = null; throw f; }
    switch (action) {
      case 'users': return { action, users: Object.values(this.users).map((u) => ({ ...u })) };
      case 'meshes': return { action, meshes: Object.values(this.meshes).map((m) => JSON.parse(JSON.stringify(m))) };
      case 'adduser': {
        const id = 'user//' + params.username.toLowerCase();
        if (this.users[id]) return { action, result: 'User already exists' };
        this.users[id] = { _id: id, name: params.username, siteadmin: params.siteadmin, realname: params.realname }; return { action, result: 'ok' };
      }
      case 'edituser': { const u = this.users[params.userid]; if (!u) return { action, result: 'User does not exists' }; u.siteadmin = params.siteadmin; return { action, result: 'ok' }; }
      case 'deleteuser': {
        const u = this.users[params.userid]; if (!u) return { action, result: 'User does not exists' };
        delete this.users[params.userid]; for (const m of Object.values(this.meshes)) delete m.links[params.userid]; return { action, result: 'ok' };
      }
      case 'createmesh': {
        const id = 'mesh//fake' + (this.nextMesh++);
        this.meshes[id] = { _id: id, name: params.meshname, mtype: params.meshtype, links: { 'user//rivet-provisioner': { name: 'rivet-provisioner', rights: 0xFFFFFFFF } } };
        return { action, result: 'ok', meshid: id };
      }
      case 'addmeshuser': {
        const m = this.meshes[params.meshid]; if (!m) return { action, result: 'Unknown group' };
        for (const uid of params.userids) m.links[uid] = { name: uid.split('/')[2], rights: params.meshadmin };
        return { action, result: 'Added user', success: params.userids.length, failed: 0 };
      }
      case 'removemeshuser': {
        const m = this.meshes[params.meshid]; if (!m || !m.links[params.userid]) return { action, result: 'User not in group' };
        delete m.links[params.userid]; return { action, result: 'ok' };
      }
      case 'createInviteLink': {
        if (!this.meshes[params.meshid]) return { action, result: 'Invalid group id' };
        return { action, meshid: params.meshid, cookie: 'AAAA@BBBB$CCCCdddd1234567890abcdef', expire: params.expire, url: 'ignored' };
      }
      default: throw new Error('fake: unsupported action ' + action);
    }
  }
}
module.exports = { FakeControl };
