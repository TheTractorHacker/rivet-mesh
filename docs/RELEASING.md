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
   - `SHA256SUMS.txt`,
   - and, in the same run, the server container image `ghcr.io/thetractorhacker/rivet-mesh-server:<version>` (see below).
4. A tag containing `-` (for example `-rc.1`) is published as a **pre-release**; a plain `vX.Y.Z` becomes the **latest** release.

## The server container image

The `image` job builds `server/Dockerfile` (linux/amd64) on every push and pull request and runs a smoke test: metadata and labels, a non-root user, refusal of an invalid configuration (exit code 2), start-up with `--read-only` and a tmpfs data volume, and HTTP 200 from `/health.ashx`. It also proves the read-only root (writes to a root-owned path and to a path owned by the `node` user must both fail), that `/data` and `/tmp` are writable by `node`, and that nothing listens on 4440 while `RIVET_PROVISIONER_SECRET` is unset. The `server` job additionally runs `server/test/compose-drift.py`, which fails if `docker-compose.image.yml` and `docker-compose.yml` differ in anything but `build`/`image`, so the published-image compose keeps the same hardening, ports and provisioner settings. Nothing is pushed from those runs and the job has a read-only token.

On a `v*` tag the tested image is handed (as a run artifact) to the `image-push` job, the only job with `packages: write`. It checks out no code, tags the image `:<version>` and, for a plain `vX.Y.Z` only, `:latest`, and pushes to `ghcr.io/<owner>/rivet-mesh-server`. The `release` job needs `image-push`, so a GitHub Release is only created when the image was published.

**Recovery.** The image artifact is kept for 7 days. If `image-push` fails (for example a 403 from package settings), fix the cause and use "Re-run failed jobs" within 7 days. After that the artifact is gone and re-running only `image-push` fails at the download step: re-run the whole workflow run instead, or delete and re-push the tag.

**Version tags are not overwritten.** Before pushing `:<version>`, `image-push` runs `docker manifest inspect` and fails if that tag already exists on ghcr (and also fails if it cannot tell, rather than guess). `:latest` moves with each plain `vX.Y.Z`; pin exact versions. To deliberately replace a published version, run the workflow manually (Actions, "Windows installer", Run workflow) with the tag selected as the ref and `overwrite_image_tag` ticked.

**`workflow_dispatch` on a `v*` ref.** Manual runs on a tag run the whole pipeline again, including `image-push` (so the override above works) and the `release` job, but never `signed` (it only runs for pushes). `gh release create` fails if the release already exists, so a manual re-run on an already released tag will push the image (subject to the rule above) and then fail at `release`; that failure is expected. Do not use a manual run to create a first release when signing is configured: it would publish the unsigned installer. A manual run on a branch builds and tests only.

### Base image and updates

`server/Dockerfile` pins the base `node:22-bookworm-slim` by digest, so a build does not change with the registry's floating tag (and the workflow does not use `--pull`). The cost is that OS and Node security updates arrive only when the digest is updated: do that at least before every release, either by a Dependabot `docker` update for `/server` or by hand (look up the current digest of the tag, replace it in the `FROM` line, run the CI). Look the digest up from the registry, not from a third party.

Facts to know:

- No third-party action is used for the image (plain `docker` commands), so there is nothing extra to pin. The existing pinned `checkout`, `upload-artifact` and `download-artifact` actions are reused.
- Build provenance and SBOM attestations are **not enabled** (they need `id-token`/`attestations` permissions and a push-by-digest build). Add them as a separate step later.
- arm64 is **not built**: the pinned MeshCentral install has not been proven on arm64.
- A package created by `GITHUB_TOKEN` is **private** the first time. After the first successful push, open the package page on GitHub (Packages, `rivet-mesh-server`, Package settings), confirm it is linked to this repository (the `org.opencontainers.image.source` label does this), set visibility to Public, and check that `docker pull` works without logging in. Without this, nobody else can pull it.

### First tag run: what to check

1. The `image` job: build succeeds; the Smoke test step prints `smoke test passed` (this is the first time it has run anywhere, so expect it may need a fix).
2. `image-push` runs only for the tag, logs in, pushes `:<version>` (and `:latest` for a plain tag), and prints a digest. A 403 means the repository's Actions workflow permissions or package settings forbid `GITHUB_TOKEN` from writing packages.
3. The package is linked to the repository and set to Public (above); `docker pull` works from a machine that is not logged in; `docker image inspect` shows the version and license labels.
4. A pull request run shows `image` building and testing but no `image-push` and no `packages: write` anywhere.
5. The `release` job ran after `image-push` and its notes contain the correct `docker pull` line.
   Also confirm: the `Compose files do not drift` step passed in the `server` job; `docker manifest inspect` on a not-yet-published version is treated as "not found" by the push step (the wording of ghcr's answer is the one thing the check matches on); pushing the same tag again is refused; and the `docker build` accepts the digest-pinned `FROM` and applies the `VERSION` build argument to the version label.
6. `docker compose -f server/docker-compose.image.yml up -d` with the published image starts and reports healthy.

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
