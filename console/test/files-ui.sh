#!/usr/bin/env bash
# Runs the file-manager window test (needs test server + dev-mesh agent up, Xvfb on :99). Build first: npx tsc -p .
cd "$(dirname "$0")/.." && env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 PATH=$HOME/opt/node/bin:$PATH npx electron test/files-ui-main.js --no-sandbox --disable-gpu 2>&1 | grep -E '^(PASS|FAIL|ALL|[0-9]+ FAILED)'
