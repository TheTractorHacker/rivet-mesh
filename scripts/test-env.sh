#!/usr/bin/env bash
# Throwaway MeshCentral (port 4431, own data dir) + a user-mode Linux MeshAgent for protocol tests.
# Never touches the real server. Usage: test-env.sh up|down
set -euo pipefail
export PATH=$HOME/opt/node/bin:$PATH
MC=$HOME/meshcentral-fork
T=${TEST_DIR:-$HOME/.cache/bgconsole-test}
PORT=4431
case "${1:-}" in
 up)
  mkdir -p $T/data $T/files $T/agent
  if [ ! -f $T/data/.created ]; then
    (cd $MC && node meshcentral --datapath $T/data --filespath $T/files --createaccount testadmin --pass 'Test-Pass-123!' --admin --domain "" >/dev/null 2>&1) && touch $T/data/.created
  fi
  (cd $MC && nohup node meshcentral --datapath $T/data --filespath $T/files --cert localhost --port $PORT --mpsport 0 --redirport 0 > $T/server.log 2>&1 &)
  for i in $(seq 1 60); do ss -ltn | grep -q ":$PORT " && break; sleep 1; done
  ss -ltn | grep -q ":$PORT " && echo "server up on https://localhost:$PORT (testadmin / Test-Pass-123!)" || { echo "server failed"; tail $T/server.log; exit 1; } ;;
 down)
  # Match only processes whose command line carries THIS test data dir; never the real server.
  for p in $(pgrep -f -- "--datapath $T/data" || true); do [ "$p" != "$$" ] && kill $p 2>/dev/null || true; done
  for p in $(pgrep -f -- "$T/agent/meshagent" || true); do [ "$p" != "$$" ] && kill $p 2>/dev/null || true; done
  echo down ;;
 *) echo "usage: $0 up|down"; exit 2 ;;
esac
