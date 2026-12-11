# Team Agent 离线部署

适用 Linux x86_64，要求已安装 Docker Engine 和 Docker Compose v2。交付目录中的镜像归档包含 Nginx Web、API 和 Worker 共用镜像、PostgreSQL 16、MinIO。

## 1. 配置

在首次部署的 Ubuntu 主机上，复制整个 deploy 目录，包含隐藏文件和 images。进入 deploy 后准备环境文件。

    test -f .env || cp .env.example .env
    chmod 600 .env

编辑 .env。已有随包生成的 .env 时可直接修改其中的初始账号、密码和监听地址。使用模板时，填写留空的密码和平台密钥。模型等可选项可留空。

| 配置项 | 用途 |
| --- | --- |
| IMAGE_TAG | 必须与 images 归档中的镜像标签一致 |
| WEB_BIND、WEB_PORT | Nginx 宿主机监听地址和端口，默认对内网开放 8180。仅供本机上级代理访问时设为 127.0.0.1 |
| TENANT_ID、INITIAL_ADMIN_USERNAME、INITIAL_ADMIN_PASSWORD | 首次创建租户及管理员的登录信息，初始密码至少 8 个字符 |
| DEFAULT_USER_PASSWORD | 用户管理中新建用户的初始密码，至少 8 个字符 |
| POSTGRES_DB、POSTGRES_USER、POSTGRES_PASSWORD | PostgreSQL 库名、用户名和密码 |
| S3_ACCESS_KEY、S3_SECRET_KEY、S3_BUCKET | MinIO 账号、密钥和存储桶，密钥至少 8 个字符 |
| AGENT_SECRET_KEY | 平台密钥，可用 openssl rand -hex 32 生成，升级时保留原值 |

有美元符号、井号或空格的 .env 值请用单引号包裹。数据库、MinIO、API、Worker 均仅通过 Compose 网络访问。Nginx 配置位于 nginx.conf，可按内网入口需求调整，修改后执行 docker compose restart web。

## 2. 导入并启动

    (cd images && sha256sum -c SHA256SUMS)
    docker image load -i "images/team-agent-images-$(sed -n 's/^IMAGE_TAG=//p' .env).tar.gz"
    docker compose config --quiet
    docker compose up -d --wait --wait-timeout 180
    docker compose ps

打开 http://部署主机IP:8180，填写 .env 中的租户、初始管理员名和密码。也可用 curl 检查 /api/v1/health 和 /api/v1/storage/status。后者的 database 和 object_store 应均为 true。

## 3. 维护

- 查看近期日志：docker compose logs --tail 80 web api chat-worker postgres minio
- 停止并保留数据：docker compose down
- 升级前备份 PostgreSQL、MinIO 和 .env，保留 Compose 项目名 team-agent。替换镜像与配置文件后沿用原 .env，再更新 IMAGE_TAG，重新执行导入和启动命令。
- PostgreSQL 账号参数和平台初始账号只在相应数据首次初始化时生效。已有的数据库凭据应在 PostgreSQL 内更改，已有的管理员密码在平台内修改。
- 模型供应商可在平台配置中设置。容器访问内网服务请使用对应的内网 IP 或域名。
