#!/usr/bin/env bash
# Runs every suite one at a time (they share one test agent). Needs: test-env.sh up, test-agent.sh, Xvfb :99.
export PATH=$HOME/opt/node/bin:$PATH
cd "$(dirname "$0")/.."
npx tsc -p . || { echo "BUILD FAILED"; exit 1; }
fails=0
LOGDIR="${RUN_ALL_LOGDIR:-${TMPDIR:-/tmp}/rivet-console-run-all}"; mkdir -p "$LOGDIR"
# Each suite's FULL log is kept in $LOGDIR/<suite>.log. A failure prints every FAIL line and the last 30 lines, so an intermittent failure can be diagnosed.
# Stray xmessage windows (left on the KVM test agent's display by some suites) steal input events, so they are cleared before each suite.
run() { local name="$1"; shift; pkill -x xmessage 2>/dev/null; if timeout 400 "$@" >"$LOGDIR/$name.log" 2>&1; then echo "PASS  $name"; else echo "FAIL  $name  (full log: $LOGDIR/$name.log)"; grep -E "^(FAIL|ERROR)|FAIL " "$LOGDIR/$name.log" | head -10 | sed 's/^/        > /'; tail -30 "$LOGDIR/$name.log" | sed 's/^/        /'; fails=$((fails+1)); fi; }
for t in log-unit launch-unit launch-hardening launch-integration desktop-unit clipsync-unit desktop-wiring-unit polish-unit features-unit desktop-robust terminal-session terminal-hardening chat-session files-basic files-tree files-cancel files-fixes files-large desktop-live; do run "$t" node test/$t.js; done
for t in terminal-electron-main terminal-electron-hardening desktop-electron desktop-clip-electron chat-electron launch-parity-electron; do run "$t" env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/$t.js --no-sandbox --disable-gpu; done
run desktop-renderer-smoke env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/desktop-renderer-smoke.js --no-sandbox --disable-gpu
run renderer-extras-smoke env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/renderer-extras-smoke.js --no-sandbox --disable-gpu
run files-ui bash test/files-ui.sh
# Performance regression checks (generous thresholds; they fail on real regressions, not noise). Numbers: docs/PERFORMANCE.md.
run perf-startup env -u ELECTRON_RUN_AS_NODE node test/perf-startup.js 3
run perf-idle env -u ELECTRON_RUN_AS_NODE node test/perf-idle.js 10 1
run perf-log node test/perf-log.js
run perf-desktop env -u ELECTRON_RUN_AS_NODE SYNTH=500 DUR=8 MOTION=none  DISPLAY=:99 npx electron test/perf-desktop.js --no-sandbox --disable-gpu
run perf-terminal-bg env -u ELECTRON_RUN_AS_NODE LINES=50000 RUNS=1 CAP=20  DISPLAY=:99 npx electron test/perf-terminal-bg.js --no-sandbox --disable-gpu
run perf-files env -u ELECTRON_RUN_AS_NODE ENTRIES=10000 RUNS=2  DISPLAY=:99 npx electron test/perf-files.js --no-sandbox --disable-gpu
run app-e2e env -u ELECTRON_RUN_AS_NODE node test/app-e2e.js
run launch-e2e env -u ELECTRON_RUN_AS_NODE node test/launch-e2e.js
run launch-parity env -u ELECTRON_RUN_AS_NODE node test/launch-parity.js
[ $fails -eq 0 ] && echo "ALL SUITES PASSED" || echo "$fails SUITE(S) FAILED"; exit $fails
