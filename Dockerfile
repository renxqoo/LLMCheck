# syntax=docker/dockerfile:1

FROM oven/bun:1.5 AS builder
WORKDIR /app

COPY package.json bun.lock bunfig.toml tsconfig.json ./
COPY apps/cli/package.json apps/cli/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/drivers/package.json packages/drivers/package.json
COPY packages/fingerprint/package.json packages/fingerprint/package.json
COPY packages/protocols/package.json packages/protocols/package.json
COPY packages/spec/package.json packages/spec/package.json
COPY packages/suites/package.json packages/suites/package.json
COPY packages/test-fixtures/package.json packages/test-fixtures/package.json
COPY packages/wire-proxy/package.json packages/wire-proxy/package.json

RUN bun install --frozen-lockfile --no-optional

COPY apps apps
COPY packages packages
COPY examples examples

RUN bun run build:web

FROM oven/bun:1.5-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    LLMCHECK_HOST=0.0.0.0 \
    LLMCHECK_PORT=4318 \
    LLMCHECK_DATA_DIR=/data/llmcheck \
    LLMCHECK_BLOCK_PRIVATE_NETWORK=1

COPY --from=builder --chown=bun:bun /app /app

RUN mkdir -p /data/llmcheck && chown -R bun:bun /data/llmcheck

USER bun
EXPOSE 4318
VOLUME ["/data/llmcheck"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e 'const r = await fetch("http://127.0.0.1:4318/api/health"); if (!r.ok) process.exit(1);'

CMD ["bun", "run", "apps/server/src/index.ts"]
