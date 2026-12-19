# syntax=docker/dockerfile:1

FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# 构建前端静态资源 ./dist 并预打包 Worker 单文件产物 docker/dist/worker.mjs
RUN npm run build:frontend && node docker/build-worker.mjs

# 精简仅构建期依赖与调试 source map，保留 miniflare / workerd 及其运行期依赖
RUN rm -rf \
      node_modules/wrangler \
      node_modules/vite \
      node_modules/@vitejs \
      node_modules/vite-plugin-mkcert \
      node_modules/vue \
      node_modules/vue-router \
      node_modules/@vue \
      node_modules/chart.js \
      node_modules/esbuild \
      node_modules/@esbuild \
      node_modules/rollup \
      node_modules/@rollup \
      node_modules/fs-extra \
      node_modules/@simplewebauthn \
      node_modules/cloudflare-smtp \
      node_modules/miniflare/dist/local-explorer-ui \
      && find node_modules/miniflare -type f -name '*.map' -delete

FROM node:22-slim AS runtime

WORKDIR /app

# 安装 CA 根证书以保障告警通知、Cloudflare DDNS、Webhook 等 HTTPS 出站校验正常
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/docker ./docker

VOLUME ["/data"]

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p = process.env.PORT || '8787'; fetch('http://127.0.0.1:' + p + '/api/config').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"

CMD ["node", "docker/server.mjs"]
