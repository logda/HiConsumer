#!/usr/bin/env bash
# 离线交付包安装脚本 —— 在生产环境（已解包目录内）执行。
#
# 作用：把开发环境 docker save 出的镜像加载进本地容器运行时，并打印手动部署到 K8s 的步骤。
# 该脚本由 `make offline` 复制进离线包根目录；镜像名/平台从同目录 bundle.env 读取。
#
# 用法：
#   tar xzf <bundle>.tar.gz && cd <bundle> && ./install.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 读取打包时写入的镜像元信息（FULL_IMAGE / PLATFORM）
if [[ -f "$HERE/bundle.env" ]]; then
  # shellcheck disable=SC1091
  source "$HERE/bundle.env"
fi
FULL_IMAGE="${FULL_IMAGE:-higress-consumer-portal:latest}"
PLATFORM="${PLATFORM:-linux/amd64}"

echo "==> 离线包镜像： $FULL_IMAGE  (platform=$PLATFORM)"

# 校验和（若存在则核对，防止传输损坏）
if [[ -f "$HERE/SHA256SUMS" ]]; then
  echo "==> 校验 SHA256SUMS"
  ( cd "$HERE" && if command -v sha256sum >/dev/null 2>&1; then
        sha256sum -c SHA256SUMS
     else
        shasum -a 256 -c SHA256SUMS
     fi ) || echo "    warn: 校验失败，请重新传输离线包"
fi

# 加载镜像：优先 docker，其次 containerd 的 nerdctl
echo "==> 加载镜像 image.tar"
if command -v docker >/dev/null 2>&1; then
  docker load -i "$HERE/image.tar"
  if docker image inspect "$FULL_IMAGE" >/dev/null 2>&1; then
    echo "    ok: 已加载 $FULL_IMAGE"
  else
    echo "    warn: docker 中未找到 $FULL_IMAGE，请检查 image.tar 是否与 bundle.env 一致"
  fi
elif command -v nerdctl >/dev/null 2>&1; then
  nerdctl load -i "$HERE/image.tar"
  echo "    ok: 已用 nerdctl 加载（containerd 运行时）"
else
  echo "    未检测到 docker/nerdctl，请手动执行： docker load -i $HERE/image.tar"
fi

cat <<TIP

==> 镜像已就绪。生产 K8s 手动部署步骤：

  1) 准备 Secret（真实凭证，勿提交版本库）：
       cp deploy/secret.example.yaml deploy/secret.yaml
       \$EDITOR deploy/secret.yaml     # Console 凭证 / 管理员账密 / JWT_SECRET

  2) 编辑 deploy/configmap.yaml：
       CONSOLE_URL / PROMETHEUS_URL / TIMEZONE / SQLITE_PATH=/data/app.sqlite 等

  3) 编辑 deploy/deployment.yaml（离线关键项）：
       image: $FULL_IMAGE            # 必须与已加载镜像完全一致
       imagePullPolicy: IfNotPresent  # 或 Never —— 离线环境不能拉取远端仓库
       replicas: 1 + strategy: Recreate（单副本硬约束，勿改大）

  4) 按序应用清单：
       kubectl apply -f deploy/pvc.yaml
       kubectl apply -f deploy/configmap.yaml
       kubectl apply -f deploy/secret.yaml
       kubectl apply -f deploy/deployment.yaml
       kubectl apply -f deploy/service.yaml

  5) 校验：
       kubectl get pods -l app=higress-consumer-portal
       kubectl logs -l app=higress-consumer-portal | grep reaper        # 期望 "[reaper] started"
       kubectl logs -l app=higress-consumer-portal | grep consistency   # 期望 "[consistency] started"

TIP
