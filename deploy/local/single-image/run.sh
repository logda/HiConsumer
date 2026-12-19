#!/usr/bin/env bash
# run.sh —— 在（离线）目标机器上加载并启动三合一单镜像。
#
# 前置：把以下文件拷到目标机同一目录：
#   - dist/higress-aio-bundle_latest.tar.gz   （build.sh 产物）
#   - higress.env                             （从 deploy/local/higress.env 复制，填好 DASHSCOPE_API_KEY）
#
# 用法：
#   bash run.sh                # 若本地无镜像则自动 docker load，再启动
#   IMAGE=myrepo/higress-aio:1.0 bash run.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

IMAGE="${IMAGE:-higress-aio-bundle:latest}"
NAME="${NAME:-higress-aio}"
TARBALL="${TARBALL:-dist/higress-aio-bundle_latest.tar.gz}"
ENV_FILE="${ENV_FILE:-./higress.env}"

# 1) 本地没有该镜像时，从离线包加载。
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  [ -f "$TARBALL" ] || { echo "缺少离线包 $TARBALL，且本地无镜像 $IMAGE"; exit 1; }
  echo "==> docker load < $TARBALL"
  docker load < "$TARBALL"
fi

[ -f "$ENV_FILE" ] || { echo "缺少 env-file $ENV_FILE（需含 DASHSCOPE_API_KEY 等）"; exit 1; }

# 2) 持久化目录：/data 为网关配置即文件；/prometheus 为指标 TSDB。
mkdir -p data prometheus-data

# 3) 先移除同名旧容器（若存在），再启动。
docker rm -f "$NAME" >/dev/null 2>&1 || true

echo "==> 启动容器 $NAME"
# 端口均绑 127.0.0.1，仅本机可访问；如需对外暴露按需改绑定地址。
#   8001 Console / 8080 网关 HTTP / 8443 网关 HTTPS / 15020 Envoy 指标 / 19090 Prometheus（与 docker-compose.yml 一致）
docker run -d --name "$NAME" \
  --restart unless-stopped \
  --env-file "$ENV_FILE" \
  -p 127.0.0.1:8001:8001 \
  -p 127.0.0.1:8080:8080 \
  -p 127.0.0.1:8443:8443 \
  -p 127.0.0.1:15020:15020 \
  -p 127.0.0.1:19090:9090 \
  -v "$HERE/data":/data \
  -v "$HERE/prometheus-data":/prometheus \
  "$IMAGE"

echo "==> 已启动。查看进程： docker exec $NAME ps -ef | grep -E 'prometheus|watcher|envoy' | grep -v grep"
echo "    （基础镜像未配 supervisorctl socket，故用 ps 查看；supervisord 仍统一守护各进程）"
echo "    Console:    http://127.0.0.1:8001"
echo "    网关 HTTP:  http://127.0.0.1:8080  (POST /v1/chat/completions)"
echo "    Prometheus: http://127.0.0.1:19090"
echo "    日志:       docker exec $NAME tail -f /var/log/higress/prometheus.log"
