# Lightweight container for Glama.ai MCP server introspection and headless CLI usage.
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
RUN npm run compile

FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/out ./out
RUN mkdir -p /workspace

ENTRYPOINT ["node", "/app/out/mcp/server.js", "--workspace", "/workspace"]
