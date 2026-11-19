# Sector 001 demo image: simulated data only, no secrets, runs as non-root.
# Build:  docker build -t sector001-demo .     (podman build works the same)
FROM node:22-slim AS build
WORKDIR /app
RUN npm i -g pnpm@10 && npm cache clean --force
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/daemon/package.json packages/daemon/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages packages
RUN pnpm --filter @sector-001/ui exec vite build

FROM node:22-slim
ENV NODE_ENV=production SECTOR_CONFIG=config/demo-container.yaml HOME=/tmp
WORKDIR /app
COPY --from=build --chown=root:root /app/node_modules node_modules
COPY --from=build --chown=root:root /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build --chown=root:root /app/packages packages
COPY --chown=root:root config/demo-container.yaml config/demo-container.yaml
# Files are root-owned and read-only to the app; only /data and /tmp (tmpfs in compose) are writable.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8001
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8001/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
WORKDIR /app/packages/daemon
CMD ["node_modules/.bin/tsx", "src/main.ts"]
