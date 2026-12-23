# Lightweight container for Glama.ai MCP server introspection and headless CLI usage.
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json esbuild.js ./
RUN npm ci --legacy-peer-deps

COPY src ./src
RUN npm run bundle

FROM node:22-alpine
WORKDIR /app

COPY --from=builder /app/out/mcp/server.js ./out/mcp/server.js
RUN mkdir -p /workspace

ENV CHRONEX_WORKSPACE=/workspace

ENTRYPOINT ["node", "/app/out/mcp/server.js"]
