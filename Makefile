# Higress 系统级模型授权管理系统 —— Makefile
#
# 交付模型（无 CI 服务器）：本地 make offline 打包 → 生成离线包(tar.gz) → 人工传到生产 Linux → install.sh
# 生产环境已自带一套 Higress 网关，故本流水线只交付【主应用】(Next.js consumer portal)；
# deploy/local 的联调栈与网关三合一镜像仅供本地开发，不进生产交付。
#
# 常用：
#   make up        一键起开发环境（依赖 + .env.local + 本地 Higress 联调栈 + dev 服务）
#   make down      一键停开发环境
#   make logs      跟看 dev 服务与联调栈日志
#   make ci        质量门禁：typecheck + test（合并前必须全绿）
#   make offline   一键出离线包：ci + 构建镜像 + 组装离线包 + SHA256 自检
#   make clean     清理构建产物
#
# 本地网关三合一镜像（低频，非生产交付）：bash deploy/local/single-image/build.sh
#
# 可覆盖变量（make VAR=值 或 环境变量）：
#   IMAGE=higress-consumer-portal  镜像名
#   TAG=latest                     镜像 tag（保持 latest 以匹配 deployment.yaml）
#   VERSION=<git describe>         版本/溯源标识，用于离线包命名与镜像 label
#   PLATFORM=linux/amd64           目标平台（离线交付须与生产节点架构一致）
#   BASE_PATH=/myapp1              网关前缀，构建期烘进镜像（basePath 不可运行期变更）
#   DIST=dist                      产物目录

SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

IMAGE    ?= higress-consumer-portal
TAG      ?= latest
PLATFORM ?= linux/amd64
DIST     ?= dist
# 网关前缀（/{应用ID}/）：构建期注入镜像（basePath 是 next build 行为，运行期不可改）。
# 部署到统一应用网关后必填且须与 configmap 的 BASE_PATH 一致；留空 = 无前缀（本地/直连）。
BASE_PATH ?=

# —— 溯源信息（打包时注入镜像 label 与 bundle.env，便于生产追溯）——
VERSION    ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
GIT_COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
BUILD_TIME := $(shell date -u +%Y-%m-%dT%H:%M:%SZ)

FULL_IMAGE    := $(IMAGE):$(TAG)
BUNDLE_NAME   := $(IMAGE)-$(VERSION)-offline
BUNDLE_DIR    := $(DIST)/$(BUNDLE_NAME)
BUNDLE_TARBALL := $(DIST)/$(BUNDLE_NAME).tar.gz

# OCI 标准 label：版本/修订/构建时间随镜像走，生产可 docker inspect 溯源
LABELS := --label org.opencontainers.image.title=$(IMAGE) \
          --label org.opencontainers.image.version=$(VERSION) \
          --label org.opencontainers.image.revision=$(GIT_COMMIT) \
          --label org.opencontainers.image.created=$(BUILD_TIME) \
          --label org.opencontainers.image.platform=$(PLATFORM)

# 本地联调用的 Higress all-in-one 栈（三容器 compose）
COMPOSE_FILE := deploy/local/docker-compose.yml
COMPOSE      := docker compose -f $(COMPOSE_FILE)
# 联调栈启动前置检查用：Console env 文件与发布到宿主的端口（须与 docker-compose.yml 的 ports 保持一致）
HIGRESS_ENV         := deploy/local/higress.env
HIGRESS_ENV_EXAMPLE := deploy/local/higress.env.example
STACK_PORTS         := 8001 8080 8443 15020 19090

# dev 服务运行时文件（PID / 日志）与端口（须与 next dev 默认端口一致）
RUN_DIR  := .run
DEV_PID  := $(RUN_DIR)/dev.pid
DEV_LOG  := $(RUN_DIR)/dev.log
DEV_PORT := 3000

# 离线包内附带的 K8s 清单（不含 secret.yaml：真实凭证不入库、不打包）
DEPLOY_FILES := pvc.yaml configmap.yaml secret.example.yaml deployment.yaml service.yaml

# 校验和工具：Linux 用 sha256sum，macOS 用 shasum -a 256
SHA256 := $(shell command -v sha256sum >/dev/null 2>&1 && echo sha256sum || echo "shasum -a 256")

.DEFAULT_GOAL := help
.PHONY: help up down logs ci offline clean

help: ## 显示本帮助
	@awk 'BEGIN{FS=":.*##"; printf "\n可用目标：\n"} \
		/^[a-zA-Z_-]+:.*##/ {printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@printf "\n变量： IMAGE=%s  TAG=%s  VERSION=%s  PLATFORM=%s  BASE_PATH=%s\n  镜像： %s\n  离线包： %s\n\n" \
		"$(IMAGE)" "$(TAG)" "$(VERSION)" "$(PLATFORM)" "$(if $(BASE_PATH),$(BASE_PATH),无前缀)" "$(FULL_IMAGE)" "$(BUNDLE_TARBALL)"

## —— 开发环境：一键起停 ——

up: ## 一键起开发环境（依赖 + .env.local + 本地 Higress 联调栈 + dev 服务，均后台运行）
	@command -v docker >/dev/null 2>&1 || { echo "✗ 未安装 docker"; exit 1; }
	@if [ ! -d node_modules ]; then echo "==> 安装依赖"; npm ci; fi
	@if [ ! -f .env.local ]; then cp .env.example .env.local; echo "==> 已从 .env.example 生成 .env.local，请按需填写后重启（make down && make up）"; fi
	@test -f $(HIGRESS_ENV) || { \
		echo "✗ 缺少 $(HIGRESS_ENV)"; \
		echo "  请先基于模板创建并按需填写： cp $(HIGRESS_ENV_EXAMPLE) $(HIGRESS_ENV)"; \
		exit 1; \
	}
	@mkdir -p $(RUN_DIR)
	@if [ -f $(DEV_PID) ] && kill -0 "$$(cat $(DEV_PID))" 2>/dev/null; then \
		echo "==> dev 服务已在运行 (PID $$(cat $(DEV_PID)))，日志： $(DEV_LOG)"; dev_running=1; \
	else \
		rm -f $(DEV_PID); dev_running=0; \
	fi; \
	stack_running=$$($(COMPOSE) ps --status running -q 2>/dev/null | grep -c . || true); \
	conflict=0; \
	check_port() { \
		if ! (exec 3<>/dev/tcp/127.0.0.1/$$1) 2>/dev/null; then return 0; fi; \
		pid=$$(lsof -nP -iTCP:$$1 -sTCP:LISTEN -t 2>/dev/null | head -1 || true); \
		if [ -n "$$pid" ]; then \
			cmd=$$(ps -o comm= -p "$$pid" 2>/dev/null | xargs basename 2>/dev/null || echo unknown); \
			echo "✗ 端口 $$1 已被占用： PID=$$pid ($$cmd)"; \
		else \
			echo "✗ 端口 $$1 已被占用（占用进程属其它用户，可用 sudo lsof -iTCP:$$1 查看）"; \
		fi; \
		conflict=1; \
	}; \
	if [ "$$dev_running" -eq 0 ]; then check_port $(DEV_PORT); fi; \
	if [ "$$stack_running" -eq 0 ]; then for p in $(STACK_PORTS); do check_port $$p; done; fi; \
	if [ "$$conflict" -ne 0 ]; then \
		echo ""; \
		echo "  以上端口被其它进程占用，make up 会失败（bind: address already in use）。"; \
		echo "  请确认可安全停止后释放端口（如 kill <PID>），再重试 make up。"; \
		exit 1; \
	fi; \
	$(COMPOSE) up -d; \
	bash deploy/local/init-console-admin.sh \
	  || echo "⚠ Console 管理员/Basic Auth 未就绪：模型目录路由列表与审批同步会 401，修复后可单独重跑 deploy/local/init-console-admin.sh"; \
	if [ "$$dev_running" -eq 0 ]; then \
		(nohup npm run dev > $(DEV_LOG) 2>&1 & echo $$! > $(DEV_PID)); \
		echo "==> 正在等待 dev 服务监听 $(DEV_PORT) 端口..."; \
		for i in $$(seq 1 60); do \
			lsof -nP -iTCP:$(DEV_PORT) -sTCP:LISTEN -t >/dev/null 2>&1 && break; sleep 1; \
		done; \
	fi
	@echo "==> 申请门户： http://localhost:$(DEV_PORT)   管理端： http://localhost:$(DEV_PORT)/admin/login"
	@echo "    Higress Console: http://localhost:8001  网关: http://localhost:8080  Prometheus: http://localhost:19090"
	@echo "    日志： make logs   停止： make down"

down: ## 一键停开发环境（dev 服务 + 本地联调栈）
	@if [ -f $(DEV_PID) ]; then \
		pid=$$(cat $(DEV_PID)); \
		kill_tree() { for c in $$(pgrep -P "$$1" 2>/dev/null || true); do kill_tree "$$c"; done; kill "$$1" 2>/dev/null || true; }; \
		kill_tree $$pid; \
		for i in $$(seq 1 50); do \
			(exec 3<>/dev/tcp/127.0.0.1/$(DEV_PORT)) 2>/dev/null || break; sleep 0.1; \
		done; \
		rm -f $(DEV_PID); echo "==> 已停止 dev 服务 (PID $$pid)"; \
	fi
	@$(COMPOSE) down
	@echo "==> 已停止本地联调栈"

logs: ## 跟看 dev 服务与联调栈日志（Ctrl-C 退出）
	@test -f $(DEV_LOG) || { echo "缺少 $(DEV_LOG)，请先 make up"; exit 1; }
	@tail -n 20 -f $(DEV_LOG) & t=$$!; \
	$(COMPOSE) logs -f --tail 20 & c=$$!; \
	trap 'kill $$t $$c 2>/dev/null; exit 0' INT TERM; \
	wait

## —— 质量门禁 ——

ci: ## 质量门禁：typecheck + test（合并前必须全绿）
	npx tsc --noEmit
	npm test
	@echo "==> ci 通过：typecheck + test  (VERSION=$(VERSION) COMMIT=$(GIT_COMMIT))"

## —— 一键离线交付包 ——

offline: ci ## 一键出离线包：ci + 构建镜像 + 组装离线包 + SHA256 自检 → DIST/IMAGE-VERSION-offline.tar.gz
	@command -v docker >/dev/null 2>&1 || { echo "✗ 未安装 docker"; exit 1; }
	docker build --platform=$(PLATFORM) --build-arg BASE_PATH=$(BASE_PATH) $(LABELS) -t $(FULL_IMAGE) .
	@echo "==> 已构建镜像： $(FULL_IMAGE)  (platform=$(PLATFORM) version=$(VERSION) basePath=$(if $(BASE_PATH),$(BASE_PATH),无前缀))"
	@rm -rf $(BUNDLE_DIR)
	@mkdir -p $(BUNDLE_DIR)/deploy
	docker save $(FULL_IMAGE) -o $(BUNDLE_DIR)/image.tar
	@for f in $(DEPLOY_FILES); do cp deploy/$$f $(BUNDLE_DIR)/deploy/$$f; done
	@cp deploy/offline/install.sh $(BUNDLE_DIR)/install.sh
	@chmod +x $(BUNDLE_DIR)/install.sh
	@{ \
	  echo "FULL_IMAGE=$(FULL_IMAGE)"; \
	  echo "PLATFORM=$(PLATFORM)"; \
	  echo "VERSION=$(VERSION)"; \
	  echo "BASE_PATH=$(BASE_PATH)"; \
	  echo "GIT_COMMIT=$(GIT_COMMIT)"; \
	  echo "BUILD_TIME=\"$(BUILD_TIME)\""; \
	} > $(BUNDLE_DIR)/bundle.env
	@cd $(BUNDLE_DIR) && $(SHA256) image.tar install.sh bundle.env deploy/*.yaml > SHA256SUMS
	@cd $(BUNDLE_DIR) && $(SHA256) -c SHA256SUMS
	@cd $(DIST) && tar czf $(BUNDLE_NAME).tar.gz $(BUNDLE_NAME)
	@echo "==> 离线包已生成并通过 SHA256 自检： $(BUNDLE_TARBALL)"
	@echo "    版本溯源： VERSION=$(VERSION) COMMIT=$(GIT_COMMIT) basePath=$(if $(BASE_PATH),$(BASE_PATH),无前缀) BUILT=$(BUILD_TIME)"
	@echo "    传到生产后： tar xzf $(BUNDLE_NAME).tar.gz && cd $(BUNDLE_NAME) && ./install.sh"

## —— 清理 ——

clean: ## 清理构建产物（.next 与 DIST）
	rm -rf .next $(DIST)
	@echo "==> 已清理 .next $(DIST)"
