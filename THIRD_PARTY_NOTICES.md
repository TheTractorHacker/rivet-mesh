# Third-party notices

Rivet Console is GPL-3.0-only (see `LICENSE`). The installer also contains the following. Full licence texts ship inside the installed app (`LICENSE.electron.txt`, `LICENSES.chromium.html`) and in each package under `node_modules`.

| Component | Licence | Use |
|---|---|---|
| Electron (Chromium, Node.js) | MIT, with Chromium's third-party licences in `LICENSES.chromium.html` | application runtime |
| ws | MIT | WebSocket client |
| electron-updater | MIT | optional update check (off unless an update feed is configured) |
| xterm.js (`@xterm/xterm`, `@xterm/addon-fit`) | MIT | terminal view; vendored under `console/renderer/terminal/vendor/` |

Development-only tools (TypeScript, electron-builder, etc.) are not shipped in the installer.

## MeshCentral

MeshCentral and MeshAgent are Apache License 2.0 projects by Ylianst (https://github.com/Ylianst/MeshCentral). This repository contains **no MeshCentral or MeshAgent source code**: `server/package.json` pins the published `meshcentral` npm package, which is installed unmodified when the server is built (its `LICENSE` and `NOTICE` stay in `node_modules/meshcentral` inside the image). The Rivet Console speaks MeshCentral's network protocol. The Rivet Mesh server and agent are configured and branded through MeshCentral's own documented settings; the MeshCentral name is not used to imply endorsement. If a future version bundles or modifies MeshCentral code, its Apache-2.0 licence text and NOTICE must be kept and changes stated.

The server distribution's other runtime dependencies are those of the pinned `meshcentral` package (listed in `server/package-lock.json`, each under its own licence).
