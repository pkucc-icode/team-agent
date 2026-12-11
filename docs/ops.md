# 宿主机开发与内网部署

| 环境 | 宿主机工程目录 | 开发入口 |
| --- | --- | --- |
| 当前开发主机 | `192.168.31.14:/home/ubuntu/team-agent` | [31.14:5173](http://192.168.31.14:5173/) |
| 原开发主机 | `192.168.200.181:/srv/agent-dev` | 旧工作目录及参考资料来源 |

源码、Git 历史、参考资料和离线交付包保存在宿主机。Docker 卷只保存 PostgreSQL 和 MinIO 服务数据。用 `findmnt -T /home/ubuntu/team-agent` 查看当前承载文件系统。原主机用 `findmnt -T /srv/agent-dev` 核对 /dev/vdb 的挂载，再用 `test -w /srv/agent-dev` 核对写权限。

## 参考资料

当前资料位于 `/home/ubuntu/team-agent/.reference/`。迁移或另建工作区时从现有宿主机复制这个目录，并核对文件校验和。Git 忽略该目录，运行和构建也不依赖它。

| 子目录 | 用途 |
| --- | --- |
| `ai-agent-handbook/` | 智能体工程手册 |
| `shadcn-admin/` | 平台界面骨架和管理台布局 |
| `shadcn-registry/` | select、dialog、scroll-area 等基础组件的注册表快照 |
| `chat-registry/` | 对话、问卷、输入框、附件和运行轨迹的组件与文档快照 |

## 开发态

在工程根目录通过 PM2 管理 Vite 和 Uvicorn。当前开发主机使用 Node 20.19.2、pnpm 10.28.2、Python 3.11。若非交互 shell 的 PATH 找不到 Node 或 pnpm，先用 nvm 加载 Node。PM2 CLI 来自根目录的依赖，脚本使用同一默认守护进程目录 `~/.pm2`。可用 `sh scripts/pm2.sh status` 检查。

```sh
cd /home/ubuntu/team-agent
npm ci
(cd backend && uv sync --frozen --python 3.11)
pnpm --dir frontend install --frozen-lockfile
./start-dev.sh
```

首次启动前按持久化服务说明准备 `.env`。之后直接执行 `./start-dev.sh`，统一启动 Compose 的 PostgreSQL 和 MinIO，以及 PM2 的 API、对话 Worker 和 Vite。脚本会等待服务健康，已运行的 PM2 进程在重复启动时继续运行。API 和 Worker 的健康检查入口分别监听回环地址的 8000 和 8001，Vite 对内网开放 5173。排查时区分 `/api/v1/health` 的 API 进程状态和 `/api/v1/storage/status` 的数据库、对象存储状态。

## Compose 部署

正式环境使用 [deploy 目录](../deploy/README.md) 内的 Compose、Nginx 配置、环境文件和镜像归档。deploy/.env 管理监听地址、初始管理员、PostgreSQL、MinIO 和平台密钥。根目录的 Compose 供现有开发态使用。

## Docker 部署验收

在构建机准备 Docker Buildx、deploy/.env 和 PostgreSQL 16、MinIO 源镜像。运行以下脚本。

```sh
scripts/package-deploy.sh
```

脚本构建 Linux x86_64 的 API 与 Web，检验交付镜像的架构，把全部镜像和 SHA-256 校验写入 deploy/images。默认使用 postgres:16-alpine 和 agent-dev-minio:local，可用 POSTGRES_SOURCE_IMAGE 和 MINIO_SOURCE_IMAGE 指定其他兼容的本地镜像。已有通过测试的同版本 API 和 Web 镜像时可使用 --skip-build。

用单独的项目名、回环地址和空闲端口验收，首次启动应创建独立的 PostgreSQL 和 MinIO 数据卷。

```sh
cd deploy
WEB_BIND=127.0.0.1 WEB_PORT=18180 docker compose -p team-agent-test up -d --wait --wait-timeout 180
docker compose -p team-agent-test ps
curl -fsS http://127.0.0.1:18180/api/v1/health
curl -fsS http://127.0.0.1:18180/api/v1/storage/status
docker compose -p team-agent-test down
```

首次部署用 .env 配置的租户和管理员验收登录。再通过文件上传、下载和 SHA-256 比对验收存储，使用原项目名重新启动后验证数据仍可读取。模型对话验收需要配置容器能访问的测试供应商。

## 对话队列与排查

每个对话 Worker 的并发轮数由 `CHAT_WORKER_SLOTS` 控制，默认 4，可配置 1–32。等待用户回答问卷的轮次也占一个名额。每个用户最多等待 8 轮，达到上限后新提交返回 HTTP 429。等待超过 5 分钟的轮次显示中断。此并发配置的单位是执行轮次，实际容量还取决于模型供应商和共享存储。

开发态升级时先运行 `./start-dev.sh`，补启动新增加的 Worker，再执行 `pnpm run restart`，让原来正在运行的 API 与 Worker 都读取当前进程配置。重启前可等待正在执行的轮次结束。待执行的轮次可保留在 PostgreSQL，已经开始的轮次在进程中断后需要用户决定是否重跑。

```sh
sh scripts/pm2.sh status
sh scripts/pm2.sh logs agent-dev-chat-worker --lines 50 --nostream
curl -fsS http://127.0.0.1:5173/api/v1/storage/status
curl -fsS http://127.0.0.1:8001/api/v1/storage/status
```

```sh
docker compose ps api chat-worker
docker compose logs --tail 50 api chat-worker
```

| 现象 | 排查方式 |
| --- | --- |
| 一直显示「正在排队」 | 检查 Worker 是否运行、数据库是否可用，并查看执行名额是否被模型请求或问卷占用。工作台可访问仅说明 Web 与 API 链路可用。 |
| 收到 HTTP 429 | 等待已有任务开始，或取消不再需要的排队轮次。 |
| 已领取的轮次中断 | 查看 Worker 的退出及模型调用日志。先确认文件写入或外部操作的结果，再决定是否重新执行。 |
| 轮次执行前提示登录或权限已变更 | 确认原登录会话仍有效，账号权限和智能体绑定仍允许执行。恢复权限后可重新提交。 |

API 和 Worker 必须访问同一 PostgreSQL 与 MinIO，并使用同一套解密密钥和本地连接器配置。高并发验收应混合测试对话、自动化和 512 MiB 上传，记录排队耗时、执行耗时、完成率及数据库连接占用。当前未给出压测容量上限。

## 离线部署

把 deploy 目录完整复制到目标主机。按照 [离线部署步骤](../deploy/README.md#2-导入并启动) 校验归档、导入镜像和启动。Compose 使用随包镜像，首次部署无需访问外部仓库。

## 持久化服务

Compose 提供 postgres 与 minio 两个服务，仅绑定回环地址，供容器与宿主机开发态共用：

| 服务 | 容器内地址 | 宿主机地址 |
| --- | --- | --- |
| PostgreSQL | postgres:5432 | 127.0.0.1:55432 |
| MinIO S3 | minio:9000 | 127.0.0.1:9000 |
| MinIO 控制台 | minio:9001 | 127.0.0.1:9001 |

`docker/minio/Dockerfile` 使用构建上下文中的 `minio` 二进制生成 `agent-dev-minio:local`。裸 Git 工作区缺少二进制，可使用已有的交付镜像或在构建机提供匹配目标架构的二进制。

开发态由 `ecosystem.config.cjs` 读取根目录 `.env`，使用 `DATABASE_URL` 和 `S3_ENDPOINT` 连接宿主机端口。Compose 中的 API 与对话 Worker 使用容器服务名连接同一组服务，参数以 `compose.yaml` 为准。移机时分别备份 PostgreSQL、MinIO 数据和部署密钥。

## 身份初始化与加密

开发环境的 .env 由 PM2 读取，保持文件权限为 0600。AGENT_SECRET_KEY 由运维生成一次并在 API 与对话 Worker 进程使用相同值，随其他环境密钥一起备份。可在新主机的终端中运行以下命令，把生成值直接写入 .env。已有值时继续使用该值，已保存的智能体 API Key 需要原值解密。

```sh
cd /home/ubuntu/team-agent
chmod 600 .env
if ! grep -Eq '^AGENT_SECRET_KEY=.+$' .env; then
  sed -i '/^AGENT_SECRET_KEY=$/d' .env
  python3 -c 'import secrets; print("\nAGENT_SECRET_KEY=" + secrets.token_urlsafe(48))' >> .env
fi
```

首次使用时可按 [身份初始化说明](../backend/app/identity/README.md) 通过部署配置自动创建租户和初始管理员，也可在受控终端手动初始化。登录后可从知识库的文档页发起分片上传，单文件上限为 512 MiB。内网入口经代理时保留原请求的 Host 与端口，单个分片的请求体上限为 5 MiB。新的文本文档元数据与对象路径均按租户区分。旧文档仅对 TENANT_ID 对应租户内持有 documents.legacy 权限的用户可见。

更改 `.env` 后，应让使用该配置的 API 和 Worker 重新读取环境变量。开发环境在工程根目录运行 `pnpm run restart`。Compose 环境在部署目录运行 `docker compose up -d --force-recreate api chat-worker`。

## 自定义模型供应商

1. 在「平台配置 → 模型管理」填写供应商的 HTTP 或 HTTPS API 基础地址，例如 `http://models.intra:8000/v1`，并保存对应的 API Key。API 测试连接时和 Worker 执行对话时都必须能解析并访问该地址。
2. 在供应商详情测试连接、发现或同步模型。填写模型时使用供应商返回的模型 ID，并可点击「测试连通性」发起模型请求。平台自动拼接具体接口路径，模型请求不会跟随重定向。
3. 为供应商设置默认 LLM，并在智能体配置中选择该供应商。供应商与 API Key 按租户管理。

平台模型管理已允许自定义 HTTP 和 HTTPS 供应商。API 和 Worker 所在宿主机或容器都需能访问该地址，容器内的 `localhost` 指向容器自身。知识库 BM25 和本地 OCR 无需配置 Embedding。
