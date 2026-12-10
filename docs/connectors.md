# 连接器

在「智能体 → 配置 → 能力配置 → 连接器」选择要启用的卡片。点击卡片或其开关都可切换。已勾选的连接器随智能体或模板保存，下一轮对话读取更新后的配置。

- 浏览器扩展通过当前用户连接的 Chrome 提供 `browser_action`。已有智能体的旧「浏览器控制」设置会显示为已勾选，保存后使用新的连接器配置。安装方式见[浏览器扩展](browser-extension.md)。
- MCP 连接器由部署方登记。智能体只加载所选连接器已声明且部署配置允许的工具。
- 浏览器数据连接器通过独立 Chrome 扩展执行已登记的只读查询。在「连接器 → 本地化插件」下载扩展并测试查询，随后在智能体能力配置里勾选对应业务系统。
- Office 工具集仍在「工具集」中。它通过内置适配器读写 Office 会话附件，编辑成品保存在当前会话。

## 登记 MCP 服务

在部署环境配置单行 JSON 数组 `LOCAL_MCP_CONNECTORS`。地址应当是 API 进程可访问的 Streamable HTTP MCP 端点。PM2 读取项目根目录 `.env`，Compose 会把同一变量传入 API 容器。配置更新后重新加载 API 进程。

```dotenv
LOCAL_MCP_CONNECTORS=[{"id":"catalog","name":"资料目录","description":"查询业务资料目录","url":"http://127.0.0.1:9009/mcp","tools":["read_item"],"tenants":["workspace"]}]
```

`tools` 填服务端的工具标识。配置后可在智能体抽屉看到对应卡片。设定 `tenants` 可限制显示和运行范围，省略时对平台各租户开放。地址由 API 保管。部署接入的服务应当依据自己的数据范围授权。

连接器通过 MCP `tools/list` 读取工具说明和参数结构，向模型提供带服务前缀的工具名。模型调用时服务端复查登录与智能体绑定，再向配置服务发送 `tools/call`。结果以有长度限制的文本返回给模型，工具发现和执行状态显示在对话轨迹。首版按无状态工具调用，每次调用建立独立 MCP 会话。

部署配置为空时，抽屉显示内置的浏览器扩展。给智能体手填的旧 MCP 标识在目录中找不到对应服务时显示「未接入」。

## 登记浏览器数据查询

部署方将已确认无副作用的 HTTPS GET 查询写入 `BROWSER_DATA_CONNECTORS`。每条登记包含一个工具，必须指定开放租户。PM2 和 Compose 使用项目根目录的环境配置。更新后重启 API 和对话 Worker。

```dotenv
BROWSER_DATA_CONNECTORS=[{"id":"assets","name":"资产管理系统","description":"根据关键词查询服务器资产","tool":"query_assets","url":"https://assets.example.internal/api/assets","parameters":["keyword"],"rows":["data","records"],"fields":["name","status"],"tenants":["workspace"]}]
```

1. 在 HTTPS 工作台打开「连接器 → 本地化插件」，下载浏览器数据扩展 ZIP 并完整解压。使用 Chrome 109 或更新版本，在 `chrome://extensions` 开启开发者模式并加载包含 `manifest.json` 和 `policy.json` 的解压目录，然后刷新工作台。查询配置由工作台在下载时写入。本机开发可使用 HTTP localhost。
2. 打开业务系统并完成登录。点击浏览器工具栏中的「智能工作台浏览器数据连接器」图标，接受 Chrome 的站点权限提示。可在 Chrome 扩展管理页撤销访问权限。
3. 在连接器卡片输入测试参数并点「测试查询」。确认返回字段后，在智能体能力配置中勾选该系统。对话调用期间保持发起该轮对话的标签页打开。

`parameters` 登记可传入的可选字符串查询参数。`rows` 是从 JSON 根节点到记录数组或单个对象的键路径。扩展仅返回 `fields` 中的标量值，每次最多读取 50 条结果。登录失效、权限不足和重定向会以查询错误返回。

扩展包包含下载时当前租户的查询配置和工作台地址。修改接口、参数或响应字段后，下载新版 ZIP，替换已安装扩展目录中的文件，在 Chrome 扩展管理页重新加载，再刷新工作台。网页每次执行前都会向平台复核当前账号可用的配置。业务会话凭据由浏览器按站点规则处理。
