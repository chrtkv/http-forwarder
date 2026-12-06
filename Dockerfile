FROM node:26-alpine AS base

WORKDIR /app

# Node 25+ no longer bundles corepack: install the fleet's pinned version (fleet-config node_global_packages).
RUN npm install -g corepack@0.36.0 && corepack enable # review-gate: ok (package@version, not an e-mail address)

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build

RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

FROM base AS prod-deps

RUN pnpm install --frozen-lockfile --prod

FROM node:26-alpine

WORKDIR /app

RUN apk add --no-cache wget

COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

RUN addgroup -g 1001 -S forwarder && adduser -S forwarder -u 1001 -G forwarder \
  && chown -R forwarder:forwarder /app

USER forwarder

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000
ENV HEARTBEAT_PATH=/health

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:3000/health" || exit 1

CMD ["node", "--enable-source-maps", "dist/server.js"]
