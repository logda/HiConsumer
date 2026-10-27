# 离线单镜像：Higress all-in-one + Prometheus + global-auth-watcher 三合一。
#
# 设计要点：
#   all-in-one 镜像的 ENTRYPOINT 本就是 supervisord，已管理 apiserver/controller/pilot/
#   gateway/console 等进程。这里不改造入口，只往 supervisord.conf 追加两个 program
#   （prometheus、global-auth-watcher），由同一个 supervisord 统一拉起与守护。
#   单容器内进程走 localhost 通信：prometheus 抓 localhost:15020(/stats/prometheus)。
#
# 构建（全程离线，不访问外网）：prometheus 二进制直接从本地 prom/prometheus 镜像多阶段 COPY，
#   无需从 GitHub 下载；两个基础镜像本地已具备即可 build。
#   bash build.sh            # 见同目录脚本，内部用 buildx 按目标架构构建并 docker save
#
# 多架构：prom/prometheus:v2.45.6 与 all-in-one 均为 multi-arch manifest，buildx --platform
#   会自动选取对应架构层，COPY 出的 prometheus 二进制架构随之匹配，无需手工指定 TARGETARCH。

# 阶段一：仅作为 prometheus 二进制的来源（与 docker-compose 栈同版本 v2.45.6）。
FROM prom/prometheus:v2.45.6 AS prom-source

# 阶段二：最终镜像，基于 Higress all-in-one。
FROM higress-registry.cn-hangzhou.cr.aliyuncs.com/higress/all-in-one:latest

# 1) 从阶段一 COPY 出 prometheus 静态二进制并自检版本。
COPY --from=prom-source /bin/prometheus /usr/local/bin/prometheus
RUN chmod +x /usr/local/bin/prometheus && /usr/local/bin/prometheus --version

# 2) Prometheus 抓取配置（单容器版：target 指向 localhost:15020）。
COPY prometheus.yml /etc/prometheus/prometheus.yml

# 3) global-auth-watcher 脚本（补偿 Console 把 global_auth 重置为 false 的行为）。
COPY global-auth-watcher.sh /watcher/global-auth-watcher.sh
RUN chmod +x /watcher/global-auth-watcher.sh

# 4) 向 supervisord.conf 追加 prometheus / global-auth-watcher 两个 program 段。
#    基础镜像 conf.d 无 [include]，故直接追加到主配置文件末尾。
COPY supervisord-additions.conf /tmp/supervisord-additions.conf
RUN cat /tmp/supervisord-additions.conf >> /etc/supervisor/conf.d/supervisord.conf \
    && rm -f /tmp/supervisord-additions.conf

# 端口：8001 Console / 8080 网关 HTTP / 8443 网关 HTTPS / 15020 Envoy 指标 / 9090 Prometheus。
EXPOSE 8001 8080 8443 15020 9090

# 沿用基础镜像的 ENTRYPOINT(supervisord) 与 CMD，无需覆盖。
