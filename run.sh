#!/bin/bash
# free-llm-router —— 生产启动 / 重启脚本（VPS / Docker）
#
# ⚠️ 与 docker-compose.yml **必须保持一致**。两份配置各写一份就会分叉：
#    线上真实发生过「compose 写 0.0.0.0:11451 对公网、本脚本写 127.0.0.1:11452」，
#    误用 compose 会把面板直接暴露出去。
#
# 用法：
#   bash run.sh                    # 重启（数据与挂载都保留）
#   bash run.sh --rebuild-image    # 连镜像一起重建（改了 Dockerfile 时用）
#
# 手动更新流程（在线更新由镜像内的 bootstrap.mjs 负责启动校验与回滚）：
#   本地   npm run build:node
#   服务器 先备份 dist/server.mjs，确认容器内 node 用户（UID 1000）可读写 dist/ 目录
#   上传   scp dist/server.mjs user@<YOUR_VPS_IP>:/opt/free-llm-router/dist/
#   服务器 bash run.sh
set -euo pipefail

cd "$(dirname "$0")"

# 挂载整个 dist/ 以支持原子替换，目录会遮盖镜像内的产物，启动前需检查入口文件。
if [ ! -f dist/server.mjs ]; then
  echo "❌ dist/server.mjs 不存在 —— 先在本地跑 npm run build:node 并上传" >&2
  exit 1
fi

if [ "${1:-}" = "--rebuild-image" ]; then
  echo "🔨 重建镜像..."
  sudo docker build -t free-llm-router:latest .
fi

# ⚠️ 重启前留一份旧产物，出问题能立刻回滚：
#    cd dist && cp server.mjs.bak-YYYYmmdd-HHMMSS server.mjs && bash ../run.sh
echo "🛑 停止旧容器..."
sudo docker stop free-llm-router 2>/dev/null || true
sudo docker rm free-llm-router 2>/dev/null || true

echo "🚀 启动..."
sudo docker run -d \
  --name free-llm-router \
  --restart unless-stopped \
  --memory 512m \
  --memory-swap 768m \
  -p 127.0.0.1:11452:11451 \
  --env-file "$PWD/.env" \
  -v "$PWD/data:/app/data" \
  -v "$PWD/dist:/app/dist" \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  free-llm-router:latest

sleep 5
sudo docker ps --filter name=free-llm-router --format '✅ {{.Names}}  {{.Status}}  {{.Ports}}'
echo
echo "查看日志：sudo docker logs -f free-llm-router"
