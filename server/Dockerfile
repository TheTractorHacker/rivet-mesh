# Rivet Mesh server: pinned MeshCentral (see package.json / package-lock.json) with Rivet configuration. No MeshCentral code is modified.
# Base image pinned by digest (the multi-arch index of node:22-bookworm-slim, checked 2026-12). Update it deliberately: Dependabot (docker ecosystem)
# or by hand, then run the tests and the CI smoke test; see docs/RELEASING.md, "Updating the base image".
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
# Set by the release workflow (--build-arg VERSION=...); "dev" for a local build.
ARG VERSION=dev
LABEL org.opencontainers.image.title="Rivet Mesh server" \
      org.opencontainers.image.description="Rivet-branded distribution of stock MeshCentral (pinned, unmodified) with a validated configuration and a hardened container" \
      org.opencontainers.image.source="https://github.com/TheTractorHacker/rivet-mesh" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="GPL-3.0-only"
ENV NODE_ENV=production RIVET_MESH_DATA=/data
WORKDIR /opt/rivet-mesh
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY scripts ./scripts
COPY provisioner ./provisioner
COPY branding ./branding
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4430
# 4440 is the optional provisioner (off unless RIVET_PROVISIONER_SECRET is set); nothing listens there otherwise.
EXPOSE 4440
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["node", "scripts/healthcheck.js"]
CMD ["node", "scripts/start.js"]
