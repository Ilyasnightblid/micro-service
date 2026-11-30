# Shared image for every Node.js service: docker build --build-arg SERVICE=order-service .
# Each service depends on libs/common through "file:../../libs/common", which resolves to /libs/common from /app.
ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS build
ARG SERVICE
# 1. Shared library (compiled to dist/, production dependencies only)
WORKDIR /libs/common
COPY libs/common/package.json libs/common/package-lock.json ./
RUN npm ci
COPY libs/common/ ./
RUN npm run build && npm prune --omit=dev
# 2. Service: sources, tsconfig and SQL migrations (node_modules, dist and *.md are excluded by .dockerignore)
WORKDIR /app
COPY services/${SERVICE}/package.json services/${SERVICE}/package-lock.json ./
RUN npm ci
COPY services/${SERVICE}/ ./
RUN npm run build && npm prune --omit=dev && mkdir -p migrations

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
COPY --from=build --chown=node:node /libs/common/package.json /libs/common/package.json
COPY --from=build --chown=node:node /libs/common/node_modules /libs/common/node_modules
COPY --from=build --chown=node:node /libs/common/dist /libs/common/dist
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
