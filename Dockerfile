ARG SERVICE=web
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN npm ci
COPY apps ./apps
RUN npm run build

# Keep only production dependencies, including workspace-local modules.
FROM node:24-alpine AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-alpine AS production
WORKDIR /app
COPY --from=dependencies /app/ ./
ENV NODE_ENV=production
USER node

FROM production AS api
WORKDIR /app/apps/api
COPY --from=build /app/apps/api/dist ./dist
ENV PORT=4000 API_BIND_ADDRESS=0.0.0.0
CMD ["node", "dist/main.js"]

FROM production AS web
WORKDIR /app/apps/web
COPY --from=build /app/apps/web/next.config.ts ./
COPY --from=build /app/apps/web/public ./public
COPY --from=build --chown=node:node /app/apps/web/.next ./.next
CMD ["node", "../../node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"]

FROM api AS migrate
CMD ["node", "/app/apps/api/dist/migrate.js"]

FROM ${SERVICE} AS runtime
