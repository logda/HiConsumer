#!/usr/bin/env bash
# build.sh —— 构建三合一离线单镜像，并导出为可分发的 tar.gz。
#
# 用法：
#   bash build.sh                        # 默认按本机架构构建（Apple Silicon => linux/arm64）
#   PLATFORM=linux/amd64 bash build.sh   # 为 x86_64 离线目标机构建
#   IMAGE=myrepo/higress-aio:1.0 bash build.sh
#
# 产物：dist/<name>.tar.gz，拷到离线机器后 `docker load` 即可（启动见同目录 run.sh）。
#
# 注意：全程离线——prometheus 二进制从本地 prom/prometheus:v2.45.6 镜像多阶段 COPY，不访问外网。
#       build 机需已具备两个基础镜像：all-in-one 与 prom/prometheus:v2.45.6。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

IMAGE="${IMAGE:-higress-aio-bundle:latest}"
# 目标运行架构：离线机器是 x86_64 就用 linux/amd64，ARM 用 linux/arm64。
PLATFORM="${PLATFORM:-linux/arm64}"

echo "==> 构建镜像 $IMAGE (platform=$PLATFORM)"
# buildx 据 --platform 从两个 multi-arch 基础镜像自动选取对应架构层（含 prometheus 二进制）。
# --load 把结果导入本地 docker，便于随后 docker save。
docker buildx build --platform "$PLATFORM" -t "$IMAGE" --load .

echo "==> 导出离线包"
mkdir -p dist
# 用镜像名生成安全文件名：higress-aio-bundle:latest => higress-aio-bundle_latest.tar.gz
SAFE="$(echo "$IMAGE" | tr '/:' '__')"
OUT="dist/${SAFE}.tar.gz"
docker save "$IMAGE" | gzip > "$OUT"

echo "==> 完成：$HERE/$OUT"
echo "    离线机器上执行： docker load < $(basename "$OUT")"
ls -lh "$OUT"
