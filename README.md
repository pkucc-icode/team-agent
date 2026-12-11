# 智能体工作台

面向 Ubuntu 内网服务与 Windows 7 / Chrome 109.0.5415.120 客户端。前端使用 React、TypeScript、Vite、Tailwind CSS 和 shadcn/ui，后端使用 FastAPI。前端资源随应用部署，运行时无需访问 CDN。

## 开发态

当前开发目录是 `192.168.1.61:/home/ubuntu/team-agent`，工作台入口为 [5173 开发服务](http://192.168.1.61:5173/)。准备 Node 20、pnpm 10.28.2、Python 3.11 和 uv。在工程根目录执行：

```sh
npm ci
(cd backend && uv sync --frozen)
pnpm --dir frontend install --frozen-lockfile
./start-dev.sh
```

根目录的依赖用于 PM2，前端使用自己的 pnpm 锁文件。首次启动前按 [运维与部署](docs/ops.md) 准备 `.env`。安装依赖后，日常开发直接运行 `./start-dev.sh`。脚本会等待 PostgreSQL 和 MinIO 就绪，再通过 PM2 启动 Vite、API 和对话 Worker，并检查数据库和对象存储。Vite 监听 5173，将 `/api` 转发到本机 8000。对话 Worker 的健康检查监听本机 8001。通过 `pnpm run logs` 查看日志，通过 `pnpm run restart` 重新读取环境配置。

## Compose 部署

使用 deploy 目录中的离线部署包，按 [部署说明](deploy/README.md) 配置 .env、导入镜像并启动服务。Nginx 是默认的内网入口，监听 8180。开发态另用根目录的 Compose 配置。

## 文档入口

| 主题 | 文档 |
| --- | --- |
| 原始需求与实施进度 | [功能范围](docs/functional-scope.txt) · [实现与待办](docs/implementation.md) · [更新日志](CHANGELOG.md) |
| 系统架构、会话与问卷 | [架构说明](docs/architecture.md) · [对话队列与排查](docs/ops.md#对话队列与排查) |
| 登录、角色与共享审批 | [租户身份与授权](backend/app/identity/README.md) |
| 模型供应商 | [自定义模型供应商](docs/ops.md#自定义模型供应商) |
| 知识库 | [BM25 与 OCR](docs/implementation.md#知识库-bm25-检索) · [可选外部知识库协议](docs/knowledge-protocol.md) |
| 外部能力 | [连接器](docs/connectors.md) · [浏览器扩展](docs/browser-extension.md) · [Skills Hub](docs/skills-hub.md) |
| 前端样式与参考资料 | [界面开发标准](docs/ui-standard.md) · [宿主机参考资料](docs/ops.md#参考资料) |

在线 OpenAPI 位于工作台同源的 `/api/v1/openapi.json`。

## 验证

```sh
(cd backend && uv run --frozen pytest -q)
pnpm --dir frontend run build
docker compose config --quiet
```

前端源码在 `frontend/src`。基础组件位于 `frontend/src/components/ui`，主题颜色由 `frontend/tailwind.config.cjs` 定义。shadcn-admin 和 Handsontable 的 MIT 告示保留在 `frontend/public/licenses`。
