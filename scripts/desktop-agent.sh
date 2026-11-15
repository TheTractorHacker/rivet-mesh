#!/usr/bin/env bash
# KVM-capable user-mode agent for desktop tests (mesh group 'DeskLab', display :0). Needs ~/.cache/bgconsole-test/agent-desktop (created once).
# Why: the stock agent dlopen()s unversioned libX11.so/libXext.so/libXfixes.so/libXtst.so/libxkbfile.so (dev symlinks absent here)
# and falls back to display :0 when it cannot parse the X server process (Xvfb :99 is not recognized).
T=$HOME/.cache/bgconsole-test; cd $T/agent-desktop || exit 1
ss -lx 2>/dev/null | grep -q "X11-unix/X0 " || (nohup Xvfb :0 -screen 0 1280x800x24 >/dev/null 2>&1 &)
sleep 1
(DISPLAY=:0 LD_LIBRARY_PATH=$T/xlibs nohup ./meshagent connect > agent.log 2>&1 &); sleep 8; tail -2 agent.log
