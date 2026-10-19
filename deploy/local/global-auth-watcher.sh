#!/bin/sh
# global-auth-watcher.sh —— 本地验证栈专用，补偿 Higress Console 的行为。
#
# 背景（已通过 higress-console 源码核实）：
#   Console 的 /v1/consumers 在每次 create/update consumer 时，会调用
#   KeyAuthCredentialHandler.saveConsumer()，其中一行 `configurations.put(GLOBAL_AUTH, false)`
#   会把 key-auth.internal.yaml 里的 global_auth 硬编码重置为 false。
#   而本项目（智能体 TOKEN 管控）依赖"实例级 global_auth: true"（设计文档中的模式 A）：
#   建 consumer 即可访问、删 consumer 即失效、无 key 一律 401。
#   global_auth 一旦被重置为 false，AI 路由将不再强制鉴权，验证即失真。
#
# 本 watcher 持续监视该文件，一旦发现 global_auth 被重置为 false，立即改回 true。
# apiserver 以 file 存储模式（--storage file --file-root-dir /data）运行，会热加载 /data
# 下的文件变更并下发到 Envoy，无需重启容器（实测约 10s 内生效）。
#
# 注意：deleteConsumer() 只改 consumers、不动 global_auth，因此吊销流程本身不会破坏鉴权；
#       只有"建/改 consumer"会触发重置，watcher 专门兜住这一情况。
set -u

FILE=${WATCH_FILE:-/data/wasmplugins/key-auth.internal.yaml}
INTERVAL=${WATCH_INTERVAL:-2}

echo "[global-auth-watcher] started; file=$FILE interval=${INTERVAL}s"
while true; do
  if [ -f "$FILE" ] && grep -q 'global_auth: false' "$FILE"; then
    if sed -i 's/global_auth: false/global_auth: true/' "$FILE"; then
      echo "[global-auth-watcher] $(date -u +%Y-%m-%dT%H:%M:%SZ) re-asserted global_auth=true"
    fi
  fi
  sleep "$INTERVAL"
done
