'use strict';
// Serialises work per resource key. Two calls that share a key run one after the other, in arrival order; calls with no key in common run in parallel.
// A call that needs several resources (a membership touches an account and a group) waits for all of them, so duplicate creation is impossible.
class KeyedQueue {
  constructor() { this.tails = new Map(); }
  run(keys, fn) {
    const ks = [...new Set(keys)];
    const waits = ks.map((k) => this.tails.get(k)).filter(Boolean);
    const p = Promise.all(waits).then(() => fn());
    const tail = p.then(() => undefined, () => undefined);
    for (const k of ks) this.tails.set(k, tail);
    tail.then(() => { for (const k of ks) if (this.tails.get(k) === tail) this.tails.delete(k); });
    return p;
  }
  get size() { return this.tails.size; }
}
module.exports = { KeyedQueue };
