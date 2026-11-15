// What does eager require() cost at startup? Runs inside Electron (modules import 'electron'):
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/perf-modules.js --no-sandbox --disable-gpu
// Marginal cost of each top-level module in main.ts's import order (first-require cost, includes its own dependencies not yet loaded),
// repeated in fresh processes by perf-startup.js via the app's own 'requires took' mark. Prints the order-dependent table once.
const { app } = require('electron');
const path = require('path');
const d = path.join(__dirname, '..', 'dist');
const order = ['log', 'store', 'mesh', 'terminal', 'files/host', 'desktop', 'chat', 'launch', 'launch/origins', 'launch/http', 'launch/banner', 'policy'];
app.whenReady().then(() => {
  const rows = []; const t00 = process.hrtime.bigint();
  for (const m of order) { const t = process.hrtime.bigint(); require(path.join(d, m)); rows.push([m, Number(process.hrtime.bigint() - t) / 1e6]); }
  const total = Number(process.hrtime.bigint() - t00) / 1e6;
  if (process.env.PERF_JSON) { console.log(JSON.stringify({ rows, total })); } else { for (const [m, ms] of rows) console.log(m.padEnd(16), ms.toFixed(1) + ' ms'); console.log('total'.padEnd(16), total.toFixed(1) + ' ms'); }
  app.exit(0);
});
