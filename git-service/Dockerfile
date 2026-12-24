# Mergery's git service: native git for one project, behind a small Node
# server (server.ts). Built from the repository root (wrangler.toml sets the
# build context) because it bundles src/gitcore.ts, the merge and blame logic
# the in-Worker engine runs too.
FROM node:22-bookworm-slim AS build
WORKDIR /build
RUN npm init -y >/dev/null && npm install --no-audit --no-fund node-diff3@3.2.1 esbuild@0.25.12 >/dev/null
COPY src/gitcore.ts src/gitcore.ts
COPY git-service/server.ts git-service/server.ts
RUN npx esbuild git-service/server.ts --bundle --platform=node --format=esm --target=node22 --outfile=server.mjs

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /build/server.mjs /app/server.mjs
RUN mkdir -p /data
ENV GIT_SERVICE_REPO=/data/repo.git PORT=8080
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
