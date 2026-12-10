'use strict';
// Pure helpers for the terminal window (font size steps); required by the unit tests, loaded as a plain script by terminal.html.
(function (root, factory) { const api = factory(); if (typeof module === 'object' && module.exports) module.exports = api; else root.TermLogic = api; })(typeof self !== 'undefined' ? self : this, function () {
  const MIN = 8, MAX = 32, DEFAULT = 14;
  const clampFont = (n) => { n = (n === null || n === '' || typeof n === 'boolean') ? NaN : Math.round(Number(n)); return Number.isFinite(n) ? Math.max(MIN, Math.min(MAX, n)) : DEFAULT; };
  /** dir: +1 bigger, -1 smaller, 0 reset to the default. */
  const stepFont = (cur, dir) => (dir === 0 ? DEFAULT : clampFont(clampFont(cur) + (dir > 0 ? 1 : -1)));
  return { MIN, MAX, DEFAULT, clampFont, stepFont };
});
