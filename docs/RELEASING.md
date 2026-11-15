# Releasing

Releases are built by GitHub Actions on a Windows runner from a version tag. Nothing is built or uploaded from a developer machine.

## Cut a release

1. Make sure `main` is green (the `Windows installer` workflow: console build, server tests, server integration test).
2. Tag and push:
   - Pre-release / test build: `git tag v0.1.0-rc.1 && git push origin v0.1.0-rc.1`
   - Normal release: `git tag v0.1.0 && git push origin v0.1.0`
3. The workflow sets the app's version from the tag, builds, runs the package checks, then creates the GitHub Release with:
   - `Rivet-Console-Setup-<version>-x64.exe` (versioned file),
   - `Rivet-Console-Setup.exe` (same file, stable name),
   - `rivet-mesh-server-<version>.tar.gz` (the server distribution: container, configuration, scripts),
   - `SHA256SUMS.txt`.
4. A tag containing `-` (for example `-rc.1`) is published as a **pre-release**; a plain `vX.Y.Z` becomes the **latest** release.

## The stable download link

`https://github.com/TheTractorHacker/rivet-mesh/releases/latest/download/Rivet-Console-Setup.exe`

GitHub's "latest" **ignores pre-releases and drafts**. Until the first plain `vX.Y.Z` release exists, that link returns 404; point test installs at the pre-release page instead. Rivet stores the link in its "Console download URL" setting.

## Unsigned vs signed

Without a certificate the installer is unsigned and the release notes say so (SmartScreen will warn). To sign:

1. Create the `release-signing` environment (Settings > Environments), restrict it to `main` and `v*` tags, and add required reviewers.
2. Add secrets `WIN_CSC_LINK` (base64 `.pfx`) and `WIN_CSC_KEY_PASSWORD`, and variables `WIN_PUBLISHER_NAME` (the certificate subject CN) and `WIN_SIGNING` = `true`.
3. The next tag builds the signed installer and the release job publishes that one instead. A signed build without `WIN_PUBLISHER_NAME` fails on purpose.

Auto-update stays **off** until a signing certificate and `RIVET_UPDATE_URL` exist (see `docs/PACKAGING.md`).

## Before a normal (non-pre-release) release

- The manual Windows plan in `docs/TESTING.md` sections A to D passed on Windows 10 and 11.
- The installer is signed.
- `docs/design/rivet-console-contract.md` matches what Rivet ships.
