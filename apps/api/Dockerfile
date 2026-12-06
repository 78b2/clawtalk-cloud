# @azidtalk/api image (spec 19 §6): NestJS 12 ESM, `pnpm deploy --prod`, non-root runtime.
# Build from the repo root:  docker build -f apps/api/Dockerfile .
# Base: node:26.13.1-trixie-slim, pinned to its multi-arch index digest (docker buildx imagetools inspect, 2026-11-22).
#
# pnpm 12.21.0 deploy (verified 2026-11-22): the default (non-legacy) `pnpm deploy` works with neither `--legacy`
# nor `injectWorkspacePackages`. It writes a self-contained dir with workspace deps (shared-types) copied in,
# not symlinked.

FROM node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS base
ENV CI=true \
    PNPM_STORE_DIR=/pnpm/store
RUN npm install -g pnpm@12.21.0 && pnpm --version

FROM base AS build
WORKDIR /repo
# Manifests first, so the dependency layer stays cached until a manifest or the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/config/package.json packages/config/
COPY packages/shared-types/package.json packages/shared-types/
COPY tests/package.json tests/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter "@azidtalk/api..."
COPY packages/config packages/config
COPY packages/shared-types packages/shared-types
COPY apps/api apps/api
# `prisma generate` reads prisma.config.ts, which resolves DATABASE_MIGRATE_URL. .env is never in the build
# context, so give this one step a non-secret placeholder. generate doesn't connect to the database.
RUN DATABASE_MIGRATE_URL=postgresql://build:build@127.0.0.1:5432/build \
    pnpm --filter @azidtalk/api run db:generate \
 && pnpm --filter "@azidtalk/api..." run build \
 && test -f apps/api/dist/main.js
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @azidtalk/api deploy --prod --store-dir /pnpm/store /out

FROM node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS runtime
ENV NODE_ENV=production \
    PORT=4000
WORKDIR /app
# Root-owned and read-only for the `node` user. dist comes from the build tree: deploy follows packlist rules,
# and dist/ is gitignored.
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
# Config comes from the environment (compose/k8s). No .env inside the image.
CMD ["node", "dist/main.js"]
