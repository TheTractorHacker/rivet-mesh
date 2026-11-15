#!/usr/bin/env bash
# Start a user-mode Linux MeshAgent against the throwaway test server (run test-env.sh up first).
set -euo pipefail
export PATH=$HOME/opt/node/bin:$PATH
T=${TEST_DIR:-$HOME/.cache/bgconsole-test}; A=$T/agent; mkdir -p $A; cd $A
S=https://localhost:4431
AUTH="x-meshauth: $(printf testadmin | base64),$(printf 'Test-Pass-123!' | base64)"
cat > mk.js <<'JS'
const { MeshClient, probeCert } = require(process.env.HOME + '/bgconsole/console/dist/mesh.js');
(async () => {
  const S = 'https://localhost:4431', p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const r = await c.request({ action: 'createmesh', meshname: 'Lab', meshtype: 2 }).catch(() => null);
  let id = r && r.meshid;
  if (!id) { const m = await new Promise((res) => { c.send({ action: 'meshes' }); const t = setInterval(() => {}, 1e3); c.on('event', () => {}); setTimeout(() => res(null), 100); }); }
  console.log(id || ''); c.close(); process.exit(0);
})();
JS
MESHID=$(node mk.js)
[ -n "$MESHID" ] || { echo "group 'Lab' exists already; reusing existing agent files"; MESHID=""; }
if [ -n "$MESHID" ]; then
  E=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1][6:],safe=''))" "$MESHID")
  curl -sk -H "$AUTH" "$S/meshagents?id=6" -o meshagent && chmod +x meshagent
  curl -sk -H "$AUTH" "$S/meshsettings?id=$E" -o meshagent.msh
  sed -i 's#^MeshServer=.*#MeshServer=wss://127.0.0.1:4431/agent.ashx#' meshagent.msh
fi
pgrep -x Xvfb >/dev/null || { (Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &); sleep 2; }
(DISPLAY=:99 nohup ./meshagent connect > agent.log 2>&1 &)
sleep 10; node list.js 2>/dev/null | grep -E '"(name|online)"' || echo "agent not visible yet; see $A/agent.log"
