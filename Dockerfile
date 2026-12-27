# free-llm-router 针对 VPS / NAS / ARM64 / 生产容器化的高性能极简镜像
# 产物已由 esbuild 预编译为单文件 dist/server.mjs，无需冗余 node_modules
# node:22-alpine 官方镜像同时提供 linux/amd64 与 linux/arm64（aarch64）

FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=11451 \
    HOST=0.0.0.0 \
    DATABASE_PATH=/app/data/router.db

# 创建持久化数据目录，并在 bundled-dist 保留一份镜像内置产物，
# 当用户挂载空 ./dist 目录遮盖镜像内 ./dist 时，bootstrap.mjs 可自动补齐入口文件
RUN mkdir -p /app/data /app/bundled-dist /app/dist && chown -R node:node /app

COPY --chown=node:node dist/server.mjs ./dist/server.mjs
COPY --chown=node:node dist/server.mjs ./bundled-dist/server.mjs
COPY --chown=node:node scripts/bootstrap-server.mjs ./bootstrap.mjs

USER node

EXPOSE 11451

VOLUME ["/app/data"]

CMD ["node", "bootstrap.mjs"]
