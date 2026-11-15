#!/usr/bin/env bash
# Runs every suite one at a time (they share one test agent). Needs: test-env.sh up, test-agent.sh, Xvfb :99.
export PATH=$HOME/opt/node/bin:$PATH
cd "$(dirname "$0")/.."
npx tsc -p . || { echo "BUILD FAILED"; exit 1; }
fails=0
run() { local name="$1"; shift; if timeout 400 "$@" >/tmp/run-all-$$.log 2>&1; then echo "PASS  $name"; else echo "FAIL  $name"; tail -5 /tmp/run-all-$$.log | sed 's/^/        /'; fails=$((fails+1)); fi; }
for t in log-unit launch-unit launch-hardening launch-integration desktop-unit desktop-robust terminal-session terminal-hardening chat-session files-basic files-tree files-cancel files-fixes files-large desktop-live; do run "$t" node test/$t.js; done
for t in terminal-electron-main terminal-electron-hardening desktop-electron desktop-clip-electron chat-electron; do run "$t" env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/$t.js --no-sandbox --disable-gpu; done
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
rm -f /tmp/run-all-$$.log
[ $fails -eq 0 ] && echo "ALL SUITES PASSED" || echo "$fails SUITE(S) FAILED"; exit $fails
