# Higress 系统级模型授权管理系统 —— 本地 CI/CD 一体化 Makefile
#
# 交付模型（无 CI 服务器）：本地 make 打包 → 生成离线包(tar.gz) → 人工传到生产 Linux → install.sh
# 生产环境已自带一套 Higress 网关，故本流水线只交付【主应用】(Next.js consumer portal)；
# deploy/local/single-image 的网关三合一镜像仅供本地联调，不进生产交付（见“本地联调栈”区）。
#
# 流水线分层：
#   CI 阶段（质量门禁）： make ci      = typecheck + test + build
#   CD 阶段（构建交付）： make offline = docker-build + 组装离线包 + SHA256
#   一条龙：             make release = ci + offline + verify
#
# 常用：
#   make help           查看所有目标
#   make install dev    本地开发
#   make ci             仅跑质量门禁（供人工/外部系统调用）
#   make release        完整流水线：校验 + 打包 + 自检
#   make verify         校验已生成离线包的完整性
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

FULL_IMAGE   := $(IMAGE):$(TAG)
BUNDLE_NAME  := $(IMAGE)-$(VERSION)-offline
BUNDLE_DIR   := $(DIST)/$(BUNDLE_NAME)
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
# 本地联调用的网关三合一单镜像（single-image，非生产交付）
SINGLE_IMAGE_DIR := deploy/local/single-image

# 联调栈启动前置检查用：Console env 文件与发布到宿主的端口（须与 docker-compose.yml 的 ports 保持一致）
HIGRESS_ENV         := deploy/local/higress.env
HIGRESS_ENV_EXAMPLE := deploy/local/higress.env.example
STACK_PORTS         := 8001 8080 8443 15020 9090

# 离线包内附带的 K8s 清单（不含 secret.yaml：真实凭证不入库、不打包）
DEPLOY_FILES := pvc.yaml configmap.yaml secret.example.yaml deployment.yaml service.yaml

# 校验和工具：Linux 用 sha256sum，macOS 用 shasum -a 256
SHA256 := $(shell command -v sha256sum >/dev/null 2>&1 && echo sha256sum || echo "shasum -a 256")

.DEFAULT_GOAL := help
.PHONY: help install dev typecheck test build \
        stack-check stack-up stack-down stack-logs stack-image \
        ci docker-build offline package verify release clean

## —— 本地开发 ——

help: ## 显示本帮助
	@awk 'BEGIN{FS=":.*##"; printf "\n可用目标：\n"} \
		/^[a-zA-Z_-]+:.*##/ {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@printf "\n变量： IMAGE=%s  TAG=%s  VERSION=%s  PLATFORM=%s  DIST=%s\n  镜像： %s\n  离线包： %s\n\n" \
		"$(IMAGE)" "$(TAG)" "$(VERSION)" "$(PLATFORM)" "$(DIST)" "$(FULL_IMAGE)" "$(BUNDLE_TARBALL)"

install: ## 安装依赖（npm ci）
	npm ci

dev: ## 启动本地开发服务（http://localhost:3000）
	npm run dev

typecheck: ## TypeScript 类型检查（tsc --noEmit）
	npx tsc --noEmit

test: ## 运行单元/冒烟测试（vitest run）
	npm test

build: ## Next.js 生产构建（next build）
	npm run build

## —— 本地联调栈（非生产交付）——

stack-check: ## 联调栈启动前置检查（higress.env 存在 + 宿主端口未被其它进程占用）
	@test -f $(HIGRESS_ENV) || { \
		echo "✗ 缺少 $(HIGRESS_ENV)"; \
		echo "  请先基于模板创建并按需填写： cp $(HIGRESS_ENV_EXAMPLE) $(HIGRESS_ENV)"; \
		exit 1; \
	}
	@echo "==> higress.env 就绪： $(HIGRESS_ENV)"
	@running=$$($(COMPOSE) ps --status running -q 2>/dev/null | wc -l | tr -d ' ' || true); \
	if [ "$${running:-0}" -gt 0 ] 2>/dev/null; then \
		echo "==> 检测到联调栈已在运行（$$running 个容器），跳过端口检查（up -d 幂等）"; \
		exit 0; \
	fi; \
	conflict=0; \
	for p in $(STACK_PORTS); do \
		pid=$$(lsof -nP -iTCP:$$p -sTCP:LISTEN -t 2>/dev/null | head -1 || true); \
		if [ -n "$$pid" ]; then \
			cmd=$$(ps -o comm= -p "$$pid" 2>/dev/null | xargs basename 2>/dev/null || echo unknown); \
			echo "✗ 端口 $$p 已被占用： PID=$$pid ($$cmd)"; \
			conflict=1; \
		fi; \
	done; \
	if [ "$$conflict" -ne 0 ]; then \
		echo ""; \
		echo "  以上端口被其它进程占用，stack-up 会失败（bind: address already in use）。"; \
		echo "  请确认可安全停止后释放端口（如 kill <PID>），再重试 make stack-up。"; \
		exit 1; \
	fi; \
	echo "==> 端口检查通过： $(STACK_PORTS) 均空闲"

stack-up: stack-check ## 起本地 Higress 联调栈（deploy/local compose，三容器）
	$(COMPOSE) up -d
	@echo "==> Higress Console: http://localhost:8001  网关: http://localhost:8080  Prometheus: http://localhost:9090"

stack-down: ## 停本地 Higress 联调栈
	$(COMPOSE) down

stack-logs: ## 查看本地 Higress 栈日志（Ctrl-C 退出）
	$(COMPOSE) logs -f

stack-image: ## 构建本地网关三合一单镜像（single-image；仅本地联调，生产已有 Higress 不需此包）
	PLATFORM=$(PLATFORM) bash $(SINGLE_IMAGE_DIR)/build.sh
	@echo "==> 本地网关镜像与其离线包见 $(SINGLE_IMAGE_DIR)/dist/（非生产交付物）"

## —— CI 阶段：质量门禁 ——

ci: typecheck test build ## CI：typecheck + test + build（供人工/外部系统调用）
	@echo "==> ci 通过：typecheck + test + build  (VERSION=$(VERSION) COMMIT=$(GIT_COMMIT))"

## —— CD 阶段：构建镜像 + 离线交付包 ——

docker-build: ## 构建生产镜像（IMAGE:TAG，--platform=PLATFORM，注入溯源 label；BASE_PATH 烘进构建期）
	docker build --platform=$(PLATFORM) --build-arg BASE_PATH=$(BASE_PATH) $(LABELS) -t $(FULL_IMAGE) .
	@echo "==> 已构建镜像： $(FULL_IMAGE)  (platform=$(PLATFORM) version=$(VERSION) basePath=$(if $(BASE_PATH),$(BASE_PATH),无前缀))"

offline: docker-build ## CD：打出离线交付包到 DIST/IMAGE-VERSION-offline.tar.gz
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
	@cd $(DIST) && tar czf $(BUNDLE_NAME).tar.gz $(BUNDLE_NAME)
	@echo "==> 离线包已生成： $(BUNDLE_TARBALL)"
	@echo "    版本溯源： VERSION=$(VERSION) COMMIT=$(GIT_COMMIT) basePath=$(if $(BASE_PATH),$(BASE_PATH),无前缀) BUILT=$(BUILD_TIME)"
	@echo "    传到生产后： tar xzf $(BUNDLE_NAME).tar.gz && cd $(BUNDLE_NAME) && ./install.sh"

package: offline ## offline 的语义别名（构建镜像 + 打离线包）

verify: ## 校验离线包完整性（解包后 sha256 -c，交付前自检）
	@test -f $(BUNDLE_TARBALL) || { echo "缺少 $(BUNDLE_TARBALL)，请先 make offline"; exit 1; }
	@tmp=$$(mktemp -d); \
	 tar xzf $(BUNDLE_TARBALL) -C $$tmp; \
	 ( cd $$tmp/$(BUNDLE_NAME) && $(SHA256) -c SHA256SUMS ); \
	 rm -rf $$tmp
	@echo "==> 离线包校验通过： $(BUNDLE_TARBALL)"

release: ci offline verify ## 一条龙：CI 门禁 + 构建镜像 + 打离线包 + 自检

## —— 清理 ——

clean: ## 清理构建产物（.next 与 DIST）
	rm -rf .next $(DIST)
	@echo "==> 已清理 .next $(DIST)"
