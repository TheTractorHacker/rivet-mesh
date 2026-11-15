# Console performance

Report: "the Windows app runs like crap" (freezes, Not Responding, slow, laggy). We cannot run on real Windows here, so this pass fixes what could be
**proven by measurement on Linux** (Electron 45 under Xvfb, `--disable-gpu` in tests only) and makes the rest self-diagnosing
(`<userData>/logs/console.log` has `startup: ... +N ms` marks, `MAIN PROCESS STALL`, `window UNRESPONSIVE`).

Every change below has a before number and an after number from the same script. Scripts are `console/test/perf-*.js`; `test/run-all.sh` runs short
versions with generous thresholds (they fail on real regressions, not noise). Tables show medians of the stated runs, with min-max where there were
several. The machine has 4.8 GB and is often near its memory limit, so **absolute numbers drift between sessions by 10-20 %**: only compare numbers taken
in the same session (the startup before/after below are not comparable for exactly this reason, and no startup change was made).

## Method

| What | Script | How |
|---|---|---|
| Startup | `perf-startup.js [N]` | launches the real app N+1 times (first discarded), reads the app's own `startup:` marks (ms since the OS created the process) |
| Module cost | `perf-modules.js` | first-require cost of each module in `main.ts` import order |
| Desktop stream | `perf-desktop.js` | real KVM session against the DeskLab agent, or `SYNTH=<tiles/s>` real decoder -> IPC -> renderer with synthetic 64x64 JPEG tiles (the Linux agent only sends ~13 tiles/s). CPU per Chromium process type from `/proc`, per-tile main cost, renderer decode/draw, tile-to-frame latency, queue depth, event-loop lag. `QUIET=1` removes the harness's own timers for idle measurements. `BURST=16` = ms between synthetic feed bursts (a socket read carries several tiles) |
| Decode | `perf-decode.js` | createImageBitmap variants, us per tile |
| Idle | `perf-idle.js` | CPU of the real app with no session; `perf-desktop.js QUIET=1 MOTION=none` for an open, static session |
| Hidden windows | `perf-terminal-bg.js` | time for `seq 1 N` to arrive and render in a terminal window that is shown vs hidden |
| Logging | `perf-log.js`, `log-unit.js` | us per log line; rotation and recovery |
| File manager | `perf-files.js` | big local folder (ENTRIES) and the same folder through the remote pane: main listing time, time to first rows, long tasks, cost of a click |

## Fixed (measured)

### 1. Static remote-desktop session burned CPU forever
`desktop.js` ran a permanent `requestAnimationFrame` loop and re-set `document.title` every second. Now a frame is requested only after something was drawn,
and the title is only rewritten when fps or state changed.

| Open, static desktop session, 20 s, 3 runs | before | after |
|---|---|---|
| renderer CPU (% of one core) | 2.20 / 2.30 / 2.59 | 0.10 / 0.05 / 0.05 |
| GPU process CPU | 1.45 / 1.55 / 1.50 | 0.00 / 0.05 / 0.00 |
| main CPU | 0.20 / 0.20 / 0.25 | 0.25 / 0.20 / 0.25 (unchanged) |

On a laptop battery this is the difference between a technician's idle session waking the GPU 60 times a second and not.

### 2. Tile batching (one IPC message and one copy per batch instead of per tile, one ack per batch)
`desktop/index.ts` collects tiles that arrive in the same event-loop turn (`setImmediate`, max 64 tiles / 1 MB) into one `tiles` message with a single
ArrayBuffer and a small metadata array; any other event (screen resize, state) flushes the batch first so ordering is unchanged. The renderer decodes the
batch in parallel, draws it in order in one synchronous run and sends a single `tileAck(n)`. Backpressure (`TileFlow`) counts tiles as before.
Synthetic tiles, 1.7 KB, feed bursts every 16 ms, 15 s, 2 runs each:

| | before main / renderer CPU | after main / renderer CPU | IPC msgs/s main->renderer | p95 tile->frame |
|---|---|---|---|---|
| 300 tiles/s | 24.8, 23.9 / 35.9, 35.4 % | 19.5, 19.6 / 32.2, 32.2 % | 300 -> 60 | 19.6 -> 19.8 ms |
| 1000 tiles/s | 58.4, 58.0 / 88.3, 88.4 % | 42.8, 43.9 / 72.7, 74.0 % | 990 -> 60 | 27.7 -> 26.6 ms |

About 20-26 % less main CPU and 9-17 % less renderer CPU, latency unchanged. Real agent, heavy motion (13 tiles/s): renderer 5.5 -> 3.6 % (single run each).
The always-on counters in the renderer (`window.__perf`) are a few integer adds; per-sample arrays are only filled when a test sets `__perf.detail`.

### 3. Hidden / minimised session windows stalled (backgroundThrottling)
Chromium throttles timers of hidden pages to 1 Hz. xterm.js parses output from timers and the terminal acks bytes only after xterm parsed them, so the
tunnel's flow control starved: `seq 1 50000` (about 340 KB) in a hidden terminal window did not finish within **30 s** (2 of 2 runs timed out) versus
0.4 s when shown. Session windows (desktop, terminal, files, chat) now set `backgroundThrottling: false`:

| `seq 1 50000`, window hidden | before | after |
|---|---|---|
| time to complete | > 30 s (timed out, 2/2) | 0.4 s, 0.6 s |
| window shown (control) | 0.41, 0.42 s | 0.42, 0.41 s |

This is the most likely real-world cause of "it is slow until I click on it". Not measured for the desktop window (its acks run from promises, not
timers); the setting covers it anyway. `spellcheck: false` is set on all windows (no measurement: it simply removes the spellchecker from every window).

### 4. File manager with big folders
The table was rebuilt from scratch (5 cells per entry) for every listing **and for every click** (selection). Above 400 entries only the visible rows (+15
buffer) are in the DOM between two spacer rows; selection toggles a CSS class on the rows that exist; a ResizeObserver repaints on window resize.
Folders of 400 entries or fewer render exactly as before.

| Local folder, software rendering | before | after |
|---|---|---|
| 900 entries: click -> next frame | 281 ms (163-386) | not re-measured (renders everything, as before) |
| 2,200 entries: first rows painted | 1862 ms (1275-2449) | 157 ms (148-199) |
| 2,200 entries: click -> next frame | 1044 ms (822-1267) | 11 ms |
| 4,200 entries: click -> next frame | 25.7 s (7.0-62.4, 3 runs; long tasks to 1.5 s) | not run |
| 20,200 entries | renderer killed (ran out of memory on this box) | first rows 963 ms (923-1239), click 26 ms, 36 rows in DOM |
| 10,200 entries | not run | first rows 512 ms; same folder via the remote pane 777 ms (692-860); click 16 ms |

The 4,200 and 20,200 "before" rows come from runs whose first-rows timer was flawed (fixed afterwards); the click and kill observations do not depend on it.
Main-process listing itself (readdir + lstat of every entry): 20,200 entries 498-560 ms, 10,200 entries 373 ms, async, event-loop lag during it at most 96 ms.
`renameLocal` used `existsSync`; it is now async.

### 5. Logging: one open + write instead of open/append/close per line
`log.ts` kept `appendFileSync` per line. It now holds one descriptor and `writeSync`s (still straight to the OS, nothing buffered in-process, so crash-time
lines survive), rotates at 2 MB while running (it only did at start), and recovers if the file or folder is deleted. `perf-log.js`: 12.3 us -> 4.3 us per
line (2.9x, 7 x 20,000 lines). On Linux this is microseconds; the point is that the open/close pair is what real-time antivirus hooks on Windows (see below).

### 6. Packaging: unused xterm package shipped in app.asar
`renderer/terminal/vendor/` already holds the xterm files the page loads (byte-identical to the npm package), yet `@xterm/xterm` and `@xterm/addon-fit` were
`dependencies`, so electron-builder packed them too. Moved to `devDependencies` (package-lock updated; `npm ls --omit=dev` now lists only `ws` and
`electron-updater`). From the extracted release asar: 430 files / 5.2 MB -> about 272 files / 2.7 MB (-37 % files, -48 % bytes); node_modules 4.3 MB -> 1.8 MB.
This was computed from the existing build's tree, not by rebuilding (a Windows package build needs wine, which we do not run here). Fewer small files helps
install and every antivirus scan of the install folder on Windows; it was not measurable here, startup time did not change (asar is read by offset).

## Measured, no change needed

* **Idle, no session:** main 0.1-0.2 %, renderer 0.0 %, GPU 0.0 % (3 runs of 20 s). The 500 ms stall watchdog is cheap.
* **Startup (7 runs, quiet machine):** Electron boot to `main script start` 951 ms, `app ready` 1023, window created 1063, page loaded 1102, first paint 1109 ms
  (min 1088, max 1200). Our own part, `app ready` -> first paint, is about 90 ms. The console's `require()`s total 38-57 ms (session dependent).
* **Hardware acceleration:** nothing in `src/` disables it or appends Chromium switches; `--disable-gpu` appears only in test commands.
* **Desktop decode path:** per tile about 0.58 ms of renderer CPU for 64x64 JPEGs even when all are decoded in parallel, 0.78 ms sequentially; the fixed
  per-call cost dominates (256x128 tiles cost 0.7-1.1 ms). The existing design already creates all bitmaps up front. At saturation (3000 tiles/s offered) the
  pipeline settles at about 1300 tiles/s with p95 tile-to-frame 46 ms and the in-flight cap of 48 tiles holding, so a backlog cannot build.

## Tried / considered and rejected

* **Lazy `require` of terminal/files/desktop/chat:** those four cost 2.2 + 4.8 + 2.8 + 1.7 = 11.5 ms of about 1,100 ms (1 %), below the run-to-run noise
  (+-100 ms). `mesh` (21 ms, ws + crypto) is needed by the first launch anyway. Not done.
* **createImageBitmap options** (`colorSpaceConversion/premultiplyAlpha: 'none'`, no blob type, batch 64): 578 / 581 / 556 us vs 582 us per tile. No gain.
  `ImageDecoder` is not available in this Electron build.
* **Dropping stale tiles / adaptive quality under backlog:** the queue is already bounded by `TileFlow` and latency stayed under 50 ms at saturation. Nothing to fix.
* **Sending the tile Buffer without the copy:** V8's structured clone serialises the whole backing ArrayBuffer of a view, so a slice of a larger buffer would
  ship the whole buffer; the batch copy is one memcpy per tile into a tight buffer.
* **Larger `lstat` batches / `Intl.Collator` in `listLocal`:** batch 16/64/256 = 557/549/479 ms (inside noise, test ran with the default 4-thread pool); sorting 20,200
  entries is 1-4 ms either way.
* **Origins store / credentials / policy sync file calls:** read once (cached) or written on a user approval; not on a hot path.

## Could NOT be measured without real Windows

* GPU rasterisation and real hardware decode (tests run with `--disable-gpu`, software rendering): tile decode and canvas costs there will differ.
* DPI scaling (125-200 %): bigger canvases, more pixels to scale per frame.
* Antivirus / Defender scanning of the install folder and of `userData` (first-launch cost, per-file open cost; the logging and file-count changes target this).
* OneDrive-redirected profile, network home folders, slow or encrypted disks (all `userData` and log writes).
* Real Windows agent tile rates and sizes, real WAN latency and jitter.
* Windows timer resolution (15.6 ms default) for the `setImmediate` tile batch, window occlusion behaviour with a real window manager (we simulate with `hide()`).
* Cold-start cost of the installer's first launch (SmartScreen, signature checks).

If the freezes continue on a real Windows machine, the log already says what to look at: `MAIN PROCESS STALL` (main thread blocked), `window UNRESPONSIVE`
(renderer), `render-process-gone`, and the `startup:` marks (slow start).
