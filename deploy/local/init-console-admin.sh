#!/usr/bin/env bash
# 初始化本地联调栈的 Console 管理员（幂等），凭据取自 .env.local 的
# CONSOLE_ADMIN_USER / CONSOLE_ADMIN_PASSWORD，与 HigressConsoleClient 使用的 Basic Auth 一致。
#
# 为什么需要：all-in-one 的 Console 不再内置默认管理员（首启后 higress-console Secret 为空、
# system.initialized=false），须通过匿名的 POST /system/init 创建；否则所有 /v1/* 请求
# 以 Basic Auth 访问都会 401 "Login required."。Basic Auth 开关由 docker-compose 的
# HIGRESS_CONSOLE_ADMIN_BASIC_AUTH_ENABLED 打开。生产环境请在 Console 首启向导中创建管理员并开启同项配置。
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
ENV_FILE="$ROOT/.env.local"
READY_TIMEOUT_SEC=180

# 读取 KEY=VALUE 行（容忍可选的成对引号），不 source 整个文件以免执行任意内容。
env_value() {
  sed -nE "s/^${1}=(.*)\$/\1/p" "$ENV_FILE" | tail -1 | sed -E 's/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/'
}

if [ ! -f "$ENV_FILE" ]; then
  echo "✗ 缺少 $ENV_FILE，请先 make up 生成并填写"; exit 1
fi
CONSOLE_URL=$(env_value CONSOLE_URL); CONSOLE_URL=${CONSOLE_URL:-http://localhost:8001}
CONSOLE_URL=${CONSOLE_URL%/}
CONSOLE_ADMIN_USER=$(env_value CONSOLE_ADMIN_USER)
CONSOLE_ADMIN_PASSWORD=$(env_value CONSOLE_ADMIN_PASSWORD)
if [ -z "$CONSOLE_ADMIN_USER" ] || [ -z "$CONSOLE_ADMIN_PASSWORD" ]; then
  echo "✗ $ENV_FILE 缺少 CONSOLE_ADMIN_USER / CONSOLE_ADMIN_PASSWORD"; exit 1
fi

echo "==> 等待 Console 就绪（$CONSOLE_URL，最多 ${READY_TIMEOUT_SEC}s）..."
ready=0
for _ in $(seq 1 "$READY_TIMEOUT_SEC"); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$CONSOLE_URL/system/info" || true)" = "200" ]; then
    ready=1; break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "✗ Console 未就绪：$CONSOLE_URL（可用 make logs 查看 higress-ai-local 日志）"; exit 1
fi

# GET /system/config 匿名可读；system.initialized=true 表示管理员已存在。
initialized=$(curl -s -m 10 "$CONSOLE_URL/system/config" \
  | grep -oE '"system\.initialized"[[:space:]]*:[[:space:]]*(true|false)' | grep -oE 'true|false' || true)
if [ "$initialized" = "true" ]; then
  echo "==> Console 管理员已初始化，跳过"
else
  # JSON 字符串转义（反斜杠、双引号）；凭据来自单行 env，无控制字符。
  json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
  body='{"adminUser":{"name":"'"$(json_escape "$CONSOLE_ADMIN_USER")"'","displayName":"'"$(json_escape "$CONSOLE_ADMIN_USER")"'","password":"'"$(json_escape "$CONSOLE_ADMIN_PASSWORD")"'"}}'
  code=$(curl -s -o /tmp/hiconsumer-console-init.json -w '%{http_code}' -m 30 \
    -X POST -H 'Content-Type: application/json' --data "$body" "$CONSOLE_URL/system/init")
  if [ "$code" != "200" ]; then
    echo "✗ Console 管理员初始化失败（HTTP $code）：$(head -c 300 /tmp/hiconsumer-console-init.json)"
    rm -f /tmp/hiconsumer-console-init.json; exit 1
  fi
  rm -f /tmp/hiconsumer-console-init.json
  echo "==> Console 管理员已初始化（用户 $CONSOLE_ADMIN_USER）"
fi

# 复用 Basic Auth 实测一次业务接口：开关未生效或密码不一致会在这里暴露。
code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 -u "$CONSOLE_ADMIN_USER:$CONSOLE_ADMIN_PASSWORD" "$CONSOLE_URL/v1/ai/routes")
if [ "$code" = "200" ]; then
  echo "==> Console Basic Auth 验证通过（GET /v1/ai/routes 200）"
else
  echo "✗ Console Basic Auth 验证失败（GET /v1/ai/routes HTTP $code）"
  echo "  - 401：请确认 .env.local 的 CONSOLE_ADMIN_PASSWORD 与 Console 当前管理员密码一致；"
  echo "        若管理员已由他人初始化，可改 .env.local 与之一致，或在 Console「用户」页重置密码。"
  echo "  - 容器需带 HIGRESS_CONSOLE_ADMIN_BASIC_AUTH_ENABLED=true 重建：docker compose -f deploy/local/docker-compose.yml up -d higress"
  exit 1
fi
