# Shared image for every Node.js service: docker build --build-arg SERVICE=order-service .
ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS build
ARG SERVICE
# Shared library first: services depend on it as file:../../libs/common (npm links it).
WORKDIR /app/libs/common
COPY libs/common/package.json libs/common/package-lock.json libs/common/tsconfig.json ./
RUN npm ci
COPY libs/common/src ./src
RUN npm run build
# Service.
WORKDIR /app/services/${SERVICE}
COPY services/${SERVICE}/package.json services/${SERVICE}/package-lock.json ./
RUN npm ci
COPY services/${SERVICE}/tsconfig.json ./
COPY services/${SERVICE}/src ./src
RUN npm run build \
 && npm prune --omit=dev \
 && cd /app/libs/common && npm prune --omit=dev

FROM ${NODE_IMAGE}
ARG SERVICE
ENV NODE_ENV=production
# Same layout as the build stage: the service's node_modules/@shop/common is a relative link
# to /app/libs/common, so the library must sit at the same place.
COPY --from=build --chown=node:node /app/libs/common/package.json /app/libs/common/package.json
COPY --from=build --chown=node:node /app/libs/common/dist /app/libs/common/dist
COPY --from=build --chown=node:node /app/libs/common/node_modules /app/libs/common/node_modules
WORKDIR /app/services/${SERVICE}
COPY --from=build --chown=node:node /app/services/${SERVICE}/package.json ./
COPY --from=build --chown=node:node /app/services/${SERVICE}/node_modules ./node_modules
COPY --from=build --chown=node:node /app/services/${SERVICE}/dist ./dist
# SQL migrations applied at startup (empty directory for stateless services).
COPY --chown=node:node services/${SERVICE}/migrations ./migrations/
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
