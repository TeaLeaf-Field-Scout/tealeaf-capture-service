# syntax=docker/dockerfile:1
# Capture service image. Official node image only; the tag matches .nvmrc (26.15.0).
# No secrets, .env files, tests or docs are copied in. Configuration (DATABASE_URL, ...)
# is passed at run time as environment variables.

# ---- build: full dependencies, compile TypeScript ----
FROM node:26.15.0-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: dependency install scripts are never run.
RUN npm ci --ignore-scripts
COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- deps: production dependencies only ----
FROM node:26.15.0-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# ---- runtime ----
FROM node:26.15.0-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# The official image ships an unprivileged "node" user.
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main"]
