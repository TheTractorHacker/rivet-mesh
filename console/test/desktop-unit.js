// Pure unit tests for the KVM codec, key mapping, rights and clipboard serialization. Run: node test/desktop-unit.js
const assert = require('assert');
const { kvm, KvmDecoder, parseDisplays, parseGeometry, sniffImage } = require('../dist/desktop/kvm.js');
const { KeyTranslator, vkFromCode } = require('../dist/desktop/keymap.js');
const { desktopRights } = require('../dist/desktop/session.js');
const { RemoteClipboard } = require('../dist/desktop/clipboard.js');
let fails = 0;
const t = async (name, f) => { try { await f(); console.log('PASS ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + e.message); } };
const hex = (b) => b.toString('hex');

(async () => {
  await t('compression/pause/refresh/cad packets', () => {
    assert.strictEqual(hex(kvm.compression(1, 40, 1024, 50)), '0005000a0128040000' + '32');
    assert.strictEqual(hex(kvm.pause(false)), '0008000500'); assert.strictEqual(hex(kvm.pause(true)), '0008000501');
    assert.strictEqual(hex(kvm.refresh()), '00060004'); assert.strictEqual(hex(kvm.ctrlAltDel()), '000a0004');
    assert.strictEqual(hex(kvm.setDisplay(65535)), '000c0006ffff'); assert.strictEqual(hex(kvm.inputLock(2)), '0057000502');
  });
  await t('mouse packets (move, down, up, dbl, wheel +/-)', () => {
    assert.strictEqual(hex(kvm.mouse('move', 100, 200)), '0002000a0000006400c8');
    assert.strictEqual(hex(kvm.mouse('down', 1, 2, 0x02)), '0002000a0002' + '00010002');
    assert.strictEqual(hex(kvm.mouse('up', 1, 2, 0x02)), '0002000a0004' + '00010002');
    assert.strictEqual(hex(kvm.mouse('up', 1, 2, 0x20)), '0002000a0040' + '00010002');
    assert.strictEqual(hex(kvm.mouse('dblclick', 1, 2)), '0002000a0088' + '00010002');
    assert.strictEqual(hex(kvm.mouse('wheel', 5, 6, 0, 120)), '0002000c00000005' + '00060078');
    assert.strictEqual(hex(kvm.mouse('wheel', 5, 6, 0, -120)), '0002000c00000005' + '0006ff88');
  });
  await t('keymap: letters, digits, numpad, arrows, F keys, modifiers', () => {
    assert.strictEqual(vkFromCode('KeyA'), 65); assert.strictEqual(vkFromCode('Digit5'), 53); assert.strictEqual(vkFromCode('Numpad3'), 99);
    assert.strictEqual(vkFromCode('ArrowLeft'), 37); assert.strictEqual(vkFromCode('F12'), 123); assert.strictEqual(vkFromCode('MetaLeft'), 91);
    assert.strictEqual(vkFromCode('ControlRight'), 17); assert.strictEqual(vkFromCode('Nope'), undefined);
  });
  await t('key translator: unicode for printable, VK for ctrl combos, release-all', () => {
    const k = new KeyTranslator();
    assert.strictEqual(hex(k.translate({ code: 'KeyA', key: 'a', down: true })[0]), '0055000700' + '0061');
    assert.strictEqual(hex(k.translate({ code: 'KeyA', key: 'a', down: false })[0]), '0055000701' + '0061');
    assert.strictEqual(hex(k.translate({ code: 'KeyC', key: 'c', down: true, ctrl: true })[0]), '000100060043');
    assert.strictEqual(hex(k.translate({ code: 'ControlLeft', key: 'Control', down: true })[0]), '000100060011');
    const rel = k.releaseAll(); assert.strictEqual(rel.length, 2); // KeyC and ControlLeft held
    assert.strictEqual(k.releaseAll().length, 0);
    assert.strictEqual(k.releaseAll(true).length, 5);
    assert.strictEqual(k.translate({ code: 'Unknown', key: 'Unidentified', down: true }).length, 0);
    // key-up of a printable key releases the same char that went down even if modifiers changed meanwhile
    k.translate({ code: 'KeyB', key: 'B', down: true }); assert.strictEqual(hex(k.translate({ code: 'KeyB', key: 'b', down: false, shift: false })[0]), '0055000701' + '0042');
  });
  await t('decoder: padded packet trimmed, split packet accumulated, jumbo unwrapped', () => {
    const got = []; const d = new KvmDecoder((p) => got.push(p));
    const sz = Buffer.from([0, 7, 0, 8, 0x05, 0x00, 0x03, 0x20]); d.feed(Buffer.concat([sz, Buffer.alloc(8)])); // padded to 16
    assert.strictEqual(got.length, 1); assert.strictEqual(got[0].cmd, 7); assert.strictEqual(got[0].data.length, 8);
    const tile = Buffer.concat([Buffer.from([0, 3, 0, 14, 0, 1, 0, 2]), Buffer.from('abcdef')]);
    d.feed(tile.subarray(0, 6)); assert.strictEqual(got.length, 1); d.feed(tile.subarray(6));
    assert.strictEqual(got.length, 2); assert.strictEqual(got[1].cmd, 3); assert.strictEqual(got[1].data.length, 14);
    // jumbo: [27][8][0][len24] then real packet starting [cmd][?][x][y][img]
    const big = Buffer.alloc(70000, 7); const inner = Buffer.concat([Buffer.from([0, 3, 0, 0, 0, 5, 0, 6]), big]);
    const jumbo = Buffer.concat([Buffer.from([0, 27, 0, 8, 0, (inner.length >> 16) & 255, (inner.length >> 8) & 255, inner.length & 255]), inner]);
    d.feed(jumbo.subarray(0, 30000)); d.feed(jumbo.subarray(30000, 60000)); d.feed(jumbo.subarray(60000));
    assert.strictEqual(got.length, 3); assert.strictEqual(got[2].cmd, 3); assert.strictEqual(got[2].size, inner.length);
    assert.strictEqual(got[2].data.readUInt16BE(4), 5); assert.strictEqual(got[2].data.readUInt16BE(6), 6); assert.strictEqual(got[2].data.length - 8, 70000);
    d.feed(Buffer.from([1, 2])); assert.strictEqual(got.length, 3); // runt ignored
  });
  await t('display list + geometry parsing', () => {
    const dl = Buffer.from([0, 11, 0, 14, 0, 3, 0, 1, 0, 2, 255, 255, 0, 2]);
    assert.deepStrictEqual(parseDisplays(dl), { displays: [1, 2, 65535], selected: 2 });
    const g = Buffer.from([0, 82, 0, 24, 0, 1, 0, 0, 0, 0, 7, 128, 4, 56, 0, 2, 7, 128, 0, 0, 7, 128, 4, 56]);
    assert.deepStrictEqual(parseGeometry(g), [{ id: 1, x: 0, y: 0, w: 1920, h: 1080 }, { id: 2, x: 1920, y: 0, w: 1920, h: 1080 }]);
    assert.deepStrictEqual(parseGeometry(Buffer.from([0, 82, 0, 7, 1, 2, 3])), []);
  });
  await t('image sniffing', () => {
    assert.strictEqual(sniffImage(Buffer.from([0xff, 0xd8, 0xff])), 'image/jpeg'); assert.strictEqual(sniffImage(Buffer.from([0x89, 0x50, 0x4e])), 'image/png');
    assert.strictEqual(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), 'image/webp');
  });
  await t('rights: view only / no desktop / admin', () => {
    assert.deepStrictEqual(desktopRights(0xffffffff), { allowed: true, viewOnly: false });
    assert.deepStrictEqual(desktopRights(8), { allowed: true, viewOnly: false });
    assert.deepStrictEqual(desktopRights(0x100), { allowed: true, viewOnly: true });
    assert.deepStrictEqual(desktopRights(8 | 0x100), { allowed: true, viewOnly: true });
    assert.deepStrictEqual(desktopRights(8 | 0x10000), { allowed: false, viewOnly: false });
    assert.deepStrictEqual(desktopRights(0x10), { allowed: false, viewOnly: false });
    assert.deepStrictEqual(desktopRights(undefined), { allowed: true, viewOnly: false });
  });
  await t('clipboard: serialized sets, timeouts, size cap, reply matching', async () => {
    const sent = []; const waiters = [];
    const client = { send: (m) => sent.push(m), waitFor: (match, ms) => new Promise((res, rej) => { const w = { match, res }; waiters.push(w); setTimeout(() => rej(new Error('timeout')), ms); }) };
    const reply = (m) => { for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); return; } };
    const c = new RemoteClipboard(client, 'node//x', 300);
    const g = c.get(); reply({ action: 'msg', type: 'getclip', nodeid: 'node//other', data: 'wrong' }); reply({ action: 'msg', type: 'getclip', data: 'hello' });
    assert.deepStrictEqual(await g, { ok: true, text: 'hello' }); assert.strictEqual(sent[0].tag, 3);
    const s1 = c.set('one'), s2 = c.set('two'); await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(sent.filter((m) => m.type === 'setclip').length, 1, 'second set must wait for first');
    reply({ action: 'msg', type: 'setclip', success: true }); assert.strictEqual((await s1).ok, true);
    await new Promise((r) => setTimeout(r, 20)); assert.strictEqual(sent.filter((m) => m.type === 'setclip').length, 2);
    const r2 = await s2; assert.strictEqual(r2.ok, false); assert.match(r2.error, /No confirmation/); // never answered -> timeout
    assert.strictEqual((await c.set('x'.repeat(300000))).ok, false);
    const e = await c.get(); assert.strictEqual(e.ok, false);
  });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();
