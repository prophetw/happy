# Standalone happy-server: single container, no external dependencies
# Uses PGlite (embedded Postgres), local filesystem storage, no Redis

# Stage 1: install dependencies (scoped strictly to happy-server + @slopus/happy-wire with isolated linker)
FROM node:20 AS deps
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN test "$NPM_REGISTRY" = "https://registry.npmmirror.com"
ENV COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
ENV NPM_CONFIG_REGISTRY=https://registry.npmmirror.com

RUN apt-get update && apt-get install -y python3 make g++ build-essential && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.11.0 --activate

WORKDIR /repo

RUN printf 'registry=https://registry.npmmirror.com/\nnode-linker=isolated\nshamefully-hoist=false\nstrict-peer-dependencies=false\nauto-install-peers=true\n' > .npmrc
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/postinstall.cjs ./scripts/postinstall.cjs
COPY patches ./patches

RUN mkdir -p packages/happy-server packages/happy-wire

COPY packages/happy-server/package.json packages/happy-server/
COPY packages/happy-wire/package.json packages/happy-wire/

# Server prisma schema required for postinstall prisma generate
COPY packages/happy-server/prisma packages/happy-server/prisma

RUN SKIP_HAPPY_WIRE_BUILD=1 pnpm install --frozen-lockfile --filter happy-server... --config.node-linker=isolated --config.shamefully-hoist=false \
  && SKIP_HAPPY_WIRE_BUILD=1 node scripts/postinstall.cjs \
  && node patches/verify.cjs relay

# Stage 2: copy source and type-check
FROM deps AS builder

COPY packages/happy-wire ./packages/happy-wire
COPY packages/happy-server ./packages/happy-server

RUN pnpm --filter @slopus/happy-wire --fail-if-no-match build
RUN pnpm --filter happy-server --fail-if-no-match build

# Stage 3: runtime
FROM node:20-slim AS runner

WORKDIR /repo

RUN apt-get update && apt-get install -y ffmpeg curl && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV DATA_DIR=/data
ENV PGLITE_DIR=/data/pglite

COPY --from=builder /repo/node_modules /repo/node_modules
COPY --from=builder /repo/packages/happy-wire /repo/packages/happy-wire
COPY --from=builder /repo/packages/happy-server /repo/packages/happy-server
COPY --from=builder /repo/patches /repo/patches

VOLUME /data
EXPOSE 3005

WORKDIR /repo/packages/happy-server

CMD ["sh", "-c", "if [ \"${DB_PROVIDER:-pglite}\" = postgres ]; then ./node_modules/.bin/prisma migrate deploy --schema prisma/schema.prisma; else ./node_modules/.bin/tsx sources/standalone.ts migrate; fi && exec ./node_modules/.bin/tsx sources/standalone.ts serve"]
