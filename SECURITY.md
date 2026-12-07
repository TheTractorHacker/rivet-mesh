# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's private reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. Include what you found, how to reproduce it, and the version (see **Help** in the app, or the release tag).

You will get an acknowledgement within a few days. Please give us reasonable time to fix a problem before disclosing it.

## What is in scope

* The Rivet Console (`console/`): the link handler, the redeem flow, the session windows, the installer.
* The server distribution (`server/`): configuration, container, setup scripts and any service we add.
* The release pipeline (`.github/workflows/`).

## Out of scope

* Vulnerabilities in MeshCentral or MeshAgent themselves: report those to the [MeshCentral project](https://github.com/Ylianst/MeshCentral/security). If one affects the version pinned here, tell us as well so we can update the pin.
* Rivet IT Ops products (RivetIT, RivetMSP, rivet-core): report those in their own repositories.
* Attacks that require administrator rights on the technician's own PC. The app's install folder is per user and user-writable; it is not a security boundary against the person using that PC.

## How the project handles security

* The app validates every field of every response, never follows redirects, and never logs the one-time code or the Mesh login.
* Releases are built by GitHub Actions from tags, with every action pinned by commit.
* Dependencies of the server distribution are pinned and audited (`npm audit` is clean for the pinned build).
* Installers are currently **unsigned**; verify downloads against `SHA256SUMS.txt`.
