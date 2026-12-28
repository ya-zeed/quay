# Quay in a container: no Node.js needed on the host, only Docker.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
# The docker CLI and compose plugin are used for Deploy and for checking exported files;
# openssl makes self-signed certificates for the MQTT broker.
RUN apk add --no-cache docker-cli docker-cli-compose openssl
WORKDIR /app
ENV NODE_ENV=production \
    QUAY_HOST=0.0.0.0 \
    QUAY_IN_DOCKER=1 \
    QUAY_DATA_DIR=/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY server ./server
COPY shared ./shared
COPY simulators ./simulators
VOLUME /data
EXPOSE 4477
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4477/api/health >/dev/null || exit 1
CMD ["node", "server/index.js"]
