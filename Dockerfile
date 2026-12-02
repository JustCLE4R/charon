# syntax=docker/dockerfile:1

# ---- build: compile TypeScript, then strip dev dependencies -----------------
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime: slim image, non-root, no compilers or FFmpeg -----------------
FROM node:24-slim AS runtime
ENV NODE_ENV=production \
    STATE_FILE=/app/data/state.json
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node assets/charon-river-512.png ./assets/
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME ["/app/data"]
CMD ["node", "--enable-source-maps", "dist/index.js"]
