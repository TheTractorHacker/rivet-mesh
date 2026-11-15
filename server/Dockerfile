# Rivet Mesh server: pinned MeshCentral (see package.json / package-lock.json) with Rivet configuration. No MeshCentral code is modified.
FROM node:22-bookworm-slim
ENV NODE_ENV=production RIVET_MESH_DATA=/data
WORKDIR /opt/rivet-mesh
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY scripts ./scripts
COPY branding ./branding
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4430
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["node", "scripts/healthcheck.js"]
CMD ["node", "scripts/start.js"]
