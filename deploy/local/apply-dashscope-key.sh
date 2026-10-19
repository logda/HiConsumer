#!/usr/bin/env bash
# apply-dashscope-key.sh —— 把真实 DashScope API Key 热更到 ai-proxy（本地验证栈）。
#
# 用法：
#   1) 编辑 deploy/local/higress.env，把 DASHSCOPE_API_KEY 填成真实的 sk-xxxx
#   2) bash deploy/local/apply-dashscope-key.sh
#
# 原理：首启时 config-template 已用占位 key 生成了 ai-proxy.internal.yaml 的 aliyun provider，
# 且 marker 文件 /data/.ai-gateway-configured 存在，改 env 不会重新生成。故这里直接精准替换
# aliyun provider 的 apiTokens 那一行。apiserver 以 file 存储模式热加载 /data，无需重启容器。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$HERE/higress.env"
TARGET="$HERE/data/wasmplugins/ai-proxy.internal.yaml"

[ -f "$ENV_FILE" ] || { echo "缺少 $ENV_FILE"; exit 1; }
[ -f "$TARGET" ] || { echo "缺少 $TARGET（容器是否已首启播种 /data？）"; exit 1; }

KEY="$(grep -E '^DASHSCOPE_API_KEY=' "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '"'"'"' \r')"
if [ -z "$KEY" ] || [ "$KEY" = "sk-REPLACE_WITH_YOUR_DASHSCOPE_KEY" ]; then
  echo "请先在 $ENV_FILE 里把 DASHSCOPE_API_KEY 填成真实的 sk-xxxx，再运行本脚本。"
  exit 1
fi

# 仅替换 "- id: aliyun" 块内 apiTokens: 后的第一行 token，避免误伤其它 provider。
NEW_KEY="$KEY" awk '
  /^ *- id: aliyun/ {inaliyun=1}
  inaliyun && /^ *apiTokens:/ {intok=1; print; next}
  intok && /^ *- / {
    sub(/^ *- .*/, "      - \"" ENVIRON["NEW_KEY"] "\"")
    print; intok=0; inaliyun=0; next
  }
  {print}
' "$TARGET" > "$TARGET.tmp" && mv "$TARGET.tmp" "$TARGET"

echo "已把 aliyun provider 的 apiTokens 更新为真实 key（末4位: ...${KEY: -4}）。"
echo "等待 apiserver 热加载 (~10s) 后即可用真实模型验证 token 用量。"
# 仅确认已无占位符，不回显真实 key，避免泄露到终端/日志。
if grep -q 'sk-REPLACE_WITH_YOUR_DASHSCOPE_KEY' "$TARGET"; then
  echo "警告：仍检测到占位符，替换可能未生效，请检查 $TARGET"
else
  echo "确认：aliyun provider 已不再是占位 key。"
fi
