# @azidtalk/web image (spec 19 §6): Next 16 standalone output, non-root runtime.
# Build from the repo root:  docker build -f apps/web/Dockerfile .
# Base: node:26.13.1-trixie-slim, pinned to its multi-arch index digest (docker buildx imagetools inspect, 2026-11-22).

FROM node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS base
ENV CI=true \
    NEXT_TELEMETRY_DISABLED=1 \
    PNPM_STORE_DIR=/pnpm/store
RUN npm install -g pnpm@12.21.0 && pnpm --version

FROM base AS build
WORKDIR /repo
# Manifests first, so the dependency layer stays cached until a manifest or the lockfile changes.
# Every workspace manifest is copied so the workspace matches pnpm-lock.yaml.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/config/package.json packages/config/
COPY packages/shared-types/package.json packages/shared-types/
COPY tests/package.json tests/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter "@azidtalk/web..."
COPY packages/config packages/config
COPY packages/shared-types packages/shared-types
COPY apps/web apps/web
# Topological: shared-types (tsc → dist) first, then `next build` (output: 'standalone').
# L-f (spec 21 §11.1): explicitly blank dev-tools flag before build so `/dev/call` and `__azidPhone` are stripped.
# NEXT_PUBLIC_API_URL is inlined by `next build` (apps/web/next.config.ts). Empty means the client falls back to
# http://localhost:4000, so production builds must pass the API origin as a build argument (compose.prod.yaml does).
ARG NEXT_PUBLIC_API_URL=""
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ENV NEXT_PUBLIC_AZID_DEV_TOOLS=""
RUN pnpm --filter "@azidtalk/web..." run build \
 && mkdir -p apps/web/public

FROM node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
WORKDIR /app
# The app files stay root-owned, so the `node` user can't modify them. Only the Next cache dir is writable.
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /repo/apps/web/public ./apps/web/public
RUN mkdir -p apps/web/.next/cache && chown node:node apps/web/.next/cache
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
