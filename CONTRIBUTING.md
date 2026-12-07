# Contributing

Thanks for helping. A few ground rules keep this project safe and predictable.

* **Keep MeshCentral unmodified.** Server changes belong in configuration, scripts or our own services, not in patches to MeshCentral.
* **Rivet decides, the app obeys.** Do not add features to the console that grant rights Rivet did not issue.
* **No secrets, real hostnames or personal data** in code, tests, docs or commit messages. Use `mesh.example.com`-style placeholders.
* **Tests first.** Console: `console/test/`; server: `server/test/`. A change that touches the launch flow, links or the redeem response needs tests with hostile inputs.
* **Validate everything that comes from outside** the link, the server responses, files and the clipboard.

## Setup

```
cd server && npm ci --omit=dev --ignore-scripts && npm test && node test/integration.js
cd ../console && npm ci && npm run build && bash test/run-all.sh
```

The console suite uses a throwaway local MeshCentral (`scripts/test-env.sh up`, `scripts/test-agent.sh`) and never touches a real server.

## Pull requests

Keep them small and describe what you tested and what you could not. By contributing you agree to license your work under GPL-3.0-only.
