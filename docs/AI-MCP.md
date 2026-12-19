[← 返回首页 README](../README.md)

# AI & MCP 接入指南

CFSMX 在 Cloudflare Worker 内置无状态 **Streamable HTTP MCP（`/mcp`，22 个工具 + Resources + Prompts）**、完整 **OAuth 2.1** 授权服务以及 **REST API v1 / OpenAPI 3.1**，支持网页端 AI、桌面 IDE、终端 CLI 与多站点 `stdio` 客户端零门槛直连。

---

## 1. Web 端零密钥直连（OAuth 2.1 Remote MCP，推荐）

适用于 **Claude Web**（`Settings → Connectors → Add custom connector`）、支持 Remote MCP / OAuth 的 **Gemini Web 工作台** 及任意兼容 MCP OAuth 2.1 的远程客户端。

### 接入步骤

1. 在客户端的自定义 Remote MCP 连接器中直接填入你的面板地址：
   ```text
   https://panel.example.com/mcp
   ```
2. 客户端会自动通过以下标准端点完成发现与动态注册（完整遵循 RFC 9728 / RFC 8414 / RFC 7591 + PKCE `S256`）：
   - `/.well-known/oauth-protected-resource`
   - `/.well-known/oauth-authorization-server`
   - `/oauth/register`（动态客户端注册）
3. 浏览器自动跳转至本站 `/oauth/authorize` 授权页：输入管理员账号密码，按需勾选权限范围：
   - `mcp:read`：只读巡检（节点概览、账单成本、监控历史、DDNS/配置脱敏查看、审计日志）
   - `mcp:full`：完整运维（新增/编辑/批量运维/排序/删除节点、读写私有 CMDB、同步 DDNS、生成探针安装命令、修改配置）
4. 授权完成后即刻连通，**全程无需手动拷贝或粘贴静态密钥**；支持 Refresh Token 续期，并可随时在管理台 **API/MCP 服务** 中一键吊销（`/oauth/revoke`）。

### 自然语言操控示例

连通后可直接向 AI 下达运维与资产分析指令：

- *「帮我汇总所有节点健康状态、月度账单成本和 30 天内即将到期的机器」*
- *「把 Tokyo Edge 01 的 Cloudflare DDNS 同步到最新公网 IP，并补充标签 `K3s`」*
- *「新增一台 Singapore 节点并生成非 root 的 Linux 探针安装命令」*
- *「按厂商和用途整理所有节点的私有 CMDB 台账，列出缺少续费链接的机器」*

---

## 2. IDE / CLI 客户端接入（Streamable HTTP Bearer Token）

适用于 **Claude Desktop**、**Claude Code**、**Cursor**、**Gemini CLI** 等支持 Streamable HTTP 的桌面或命令行客户端。

1. 登录管理台 `/admin#/admin` → **API/MCP 服务**，签发具备 `read` 或 `full` 权限的静态 Token（或作为兜底在 Worker 环境变量中配置 ≥ 16 位的 `MCP_API_KEY`）。
2. 将以下片段加入客户端的 MCP 配置文件：

```json
{
  "mcpServers": {
    "cf-server-monitor": {
      "url": "https://panel.example.com/mcp",
      "headers": {
        "Authorization": "Bearer cfsm_demo_token_placeholder"
      }
    }
  }
}
```

> 鉴权同时支持 `Authorization: Bearer <token>` 与 `X-API-Key: <token>`，响应头会返回 `X-CFSM-Token-Scope` 标明当前令牌权限。

---

## 3. 多站点聚合与 `stdio` 桥接（`scripts/mcp-stdio-bridge.mjs`）

仓库内置零额外依赖的 Node.js（≥ 20）桥接脚本 `scripts/mcp-stdio-bridge.mjs`（也可通过 `npm run mcp:stdio` 调用），适合以下两类场景：
- 对接仅支持本地 `stdio` 传输的旧版 MCP 客户端；
- 同时聚合多个 CFSMX 面板：自动为每个工具注入可选的 `site` 站点参数，并新增 `cfsm_list_sites` 站点列表工具。

### 配额省流机制

为贴合 Cloudflare Free Plan，桥接器内置两项本地优化（可节省约 60%–75% Worker 请求）：
- 本地处理 `initialize`、`ping` 与 `notifications/*`，零远端请求；
- 内存缓存 `tools/list`、`resources/list`、`resources/templates/list`、`prompts/list` 默认 10 分钟（可通过 `--cache-ttl-ms` 调整）。

### 单站点模式

```json
{
  "mcpServers": {
    "cf-server-monitor": {
      "command": "node",
      "args": ["/path/to/CFSMX/scripts/mcp-stdio-bridge.mjs"],
      "env": {
        "CFSM_URL": "https://panel.example.com",
        "CFSM_TOKEN": "cfsm_demo_token_placeholder"
      }
    }
  }
}
```

命令行直启同样支持 `--url`、`--token`、`--alias`、`--debug` 参数。

### 多站点聚合模式

通过环境变量 `CFSM_SITES` 传入 JSON 数组：

```json
{
  "mcpServers": {
    "cf-server-monitor": {
      "command": "node",
      "args": ["/path/to/CFSMX/scripts/mcp-stdio-bridge.mjs"],
      "env": {
        "CFSM_SITES": "[{\"alias\":\"prod\",\"url\":\"https://prod.example.com\",\"token\":\"cfsm_demo_token_placeholder\"},{\"alias\":\"lab\",\"url\":\"https://lab.example.com\",\"token\":\"cfsm_demo_token_placeholder\"}]"
      }
    }
  }
}
```

或使用 `--config /path/to/sites.json` 指向本地配置文件（格式为上述数组或 `{ "sites": [...] }`）。

---

## 4. OpenAPI 3.1 与 REST API v1 接入

如需在自定义 GPTs Action、Dify、n8n、Terraform 或自动化脚本中调用 CFSMX，可直接导入实时生成的 OpenAPI 3.1 规范：

```text
https://panel.example.com/api/v1/openapi.json
```

- `/api/v1/*` 共提供 **28 个端点**（27 个业务操作 + 1 个 OpenAPI 规范端点），响应统一为 `{ "ok": true, "data": ... }`。
- 支持弱 ETag 条件请求减少重复拉取，完整接口参数、响应结构与 22 个 MCP 工具清单详见 [API.md](../API.md)。

---

## 5. 安全隔离与权限护栏

- **凭据硬隔离**：任何 API Token 与 OAuth Token（含 `full` 及 `MCP_API_KEY`）**均不可访问** `/admin/api` 的管理员凭据、Passkey、Token 签发接口，也不可修改 `username`、`password`、`jwt_secret`（强制返回 `403 credential_modification_forbidden`）。
- **敏感配置默认脱敏**：读取设置默认将 Bot Token、Cloudflare Token、Turnstile Secret、`app_password`、`api_secret` 脱敏为 `"***configured***"`；管理员密码哈希与 `jwt_secret` 永不对外返回。
- **高危写操作显式确认**：删除服务器、批量删除与清空历史表均要求显式传入 `confirm=true`。
- **全量操作审计**：所有 API / MCP 写操作自动写入审计表（保留最近 500 条），可在管理台或 `GET /api/v1/audit-logs` 随时追溯。
