# syntax=docker/dockerfile:1.7
# Production multi-stage Dockerfile for the AWP headless experiment runner
# and optional Streamable HTTP MCP server.

FROM node:22-slim AS builder

WORKDIR /app

# Copy workspace manifests first for layer-cached dependency installation
COPY package.json package-lock.json turbo.json tsconfig.base.json ./
COPY packages/awp-core/package.json packages/awp-core/
COPY packages/awp-utils/package.json packages/awp-utils/
COPY packages/awp-sync/package.json packages/awp-sync/
COPY packages/awp-store/package.json packages/awp-store/
COPY packages/awp-agent/package.json packages/awp-agent/
COPY packages/awp-cli/package.json packages/awp-cli/
COPY packages/awp-mcp-server/package.json packages/awp-mcp-server/
COPY packages/awp-dashboard/package.json packages/awp-dashboard/

RUN npm ci --ignore-scripts

# Copy source and build headless packages (skip Next.js dashboard in headless image)
COPY spec/ spec/
COPY examples/ examples/
COPY packages/awp-core/ packages/awp-core/
COPY packages/awp-utils/ packages/awp-utils/
COPY packages/awp-sync/ packages/awp-sync/
COPY packages/awp-store/ packages/awp-store/
COPY packages/awp-agent/ packages/awp-agent/
COPY packages/awp-cli/ packages/awp-cli/
COPY packages/awp-mcp-server/ packages/awp-mcp-server/

RUN npx turbo build --filter='!@agent-workspace/dashboard'

# ---------------------------------------------------------------------------
# Runtime stage (non-root, lean Node 22 runtime)
# ---------------------------------------------------------------------------
FROM node:22-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

RUN groupadd --system awp && useradd --system --gid awp --home-dir /app awp

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/examples ./examples
COPY --from=builder /app/packages/awp-core/package.json ./packages/awp-core/
COPY --from=builder /app/packages/awp-core/schemas ./packages/awp-core/schemas
COPY --from=builder /app/packages/awp-core/dist ./packages/awp-core/dist
COPY --from=builder /app/packages/awp-utils/package.json ./packages/awp-utils/
COPY --from=builder /app/packages/awp-utils/dist ./packages/awp-utils/dist
COPY --from=builder /app/packages/awp-sync/package.json ./packages/awp-sync/
COPY --from=builder /app/packages/awp-sync/dist ./packages/awp-sync/dist
COPY --from=builder /app/packages/awp-store/package.json ./packages/awp-store/
COPY --from=builder /app/packages/awp-store/dist ./packages/awp-store/dist
COPY --from=builder /app/packages/awp-agent/package.json ./packages/awp-agent/
COPY --from=builder /app/packages/awp-agent/dist ./packages/awp-agent/dist
COPY --from=builder /app/packages/awp-cli/package.json ./packages/awp-cli/
COPY --from=builder /app/packages/awp-cli/dist ./packages/awp-cli/dist
COPY --from=builder /app/packages/awp-mcp-server/package.json ./packages/awp-mcp-server/
COPY --from=builder /app/packages/awp-mcp-server/dist ./packages/awp-mcp-server/dist

RUN mkdir -p /data/out && chown -R awp:awp /app /data

USER awp

ENTRYPOINT ["node", "/app/packages/awp-cli/dist/index.js"]
CMD ["run-experiment", "--config", "/app/examples/experiments/red-team-2026.yaml", "--out", "/data/out"]
