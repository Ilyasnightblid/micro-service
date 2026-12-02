# Shared image for every Node.js service: docker build --build-arg SERVICE=order-service .
ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS build
ARG SERVICE
WORKDIR /app
# Shared library (services reference it as file:../../libs/common).
COPY libs/common/package.json libs/common/package-lock.json* libs/common/tsconfig.json ./libs/common/
COPY libs/common/src ./libs/common/src
RUN cd libs/common && npm ci && npm run build
# Service.
WORKDIR /app/services/${SERVICE}
COPY services/${SERVICE}/package.json services/${SERVICE}/package-lock.json ./
RUN npm ci
COPY services/${SERVICE}/tsconfig.json ./
COPY services/${SERVICE}/src ./src
RUN npm run build && npm prune --omit=dev

FROM ${NODE_IMAGE}
ARG SERVICE
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/services/${SERVICE}/package.json ./
COPY --from=build --chown=node:node /app/services/${SERVICE}/node_modules ./node_modules
COPY --from=build --chown=node:node /app/services/${SERVICE}/dist ./dist
# SQL migrations applied at startup by node-pg-migrate (empty dir for stateless services).
COPY --chown=node:node services/${SERVICE}/migrations ./migrations/
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
