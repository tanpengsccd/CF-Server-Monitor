[← 返回首页 README](../README.md)

# 部署与运维配置指南

CFSMX 基于单 Cloudflare Worker 全栈架构（`wrangler.toml`），静态前端产出 `./dist` 绑定 `ASSETS`，数据库绑定 `DB`（D1 `server-monitor-db`），实时广播绑定 `METRICS_BROADCASTER`（Durable Object `MetricsBroadcaster`），并内置每分钟与每小时 Cron 巡检任务，可在 **Cloudflare Free Plan** 上零服务器运行。

---

## 1. 部署方式

### 方式一：Cloudflare Workers 连接 GitHub（推荐）

1. **Fork 本仓库**至你的 GitHub 账号。
2. 登录 Cloudflare Dashboard → **Workers & Pages** → **Create** → 导入你 Fork 的仓库。
3. 填写构建与部署命令：
   - **Build command**：`npm run build:frontend`
   - **Deploy command**：`npx wrangler deploy`
4. 部署完成后，进入 Worker 的 **Settings → Variables and Secrets** 添加必填变量 `API_SECRET`，并确认 D1 绑定 `DB` 指向 `server-monitor-db`（首次部署会自动完成 D1 建表与 Durable Object 迁移）。

### 方式二：本地 Wrangler CLI 部署

环境要求：Node.js `>= 20.0.0`。

```bash
git clone https://github.com/tanpengsccd/CFSMX.git
cd CFSMX
npm ci

# 首次创建 D1 数据库，并将返回的 database_id 填入 wrangler.toml
npx wrangler d1 create server-monitor-db

# 配置必填密钥并构建部署（等同于 npm run build:frontend && wrangler deploy）
npx wrangler secret put API_SECRET
npm run deploy
```

### 方式三：GitHub Actions 自动部署

仓库内置 [.github/workflows/deploy.yml](../.github/workflows/deploy.yml)，推送至 `main` 分支（跳过纯文档改动）或手动触发 `workflow_dispatch` 即可自动构建并发布。在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中配置以下 Secrets：

| Secret 名称 | 必填 | 说明 |
| :--- | :---: | :--- |
| `CF_API_TOKEN` | **是** | 具备 Workers Scripts、D1、Durable Objects 权限的 Cloudflare API Token |
| `CF_ACCOUNT_ID` | **是** | Cloudflare 账号 ID（未配置时自动跳过 Push 部署） |
| `D1_DATABASE_ID` | **是** | 已创建的 `server-monitor-db` 数据库 ID |
| `API_SECRET` | **是** | 探针上报密钥及后台首次登录初始密码 |
| `API_USER_NAME` | 否 | 自定义初始管理员用户名（默认 `admin`） |
| `CORS_ALLOWED_ORIGINS` | 否 | 跨域白名单（独立前台或多站点聚合时填写） |

### 方式四：静态前台 / GitHub Pages 独立托管

如需将监控展示页单独托管在 GitHub Pages 或其他静态空间（并可聚合多个 Worker 后端）：

- **本地构建**：设置 `API_BASE=https://panel.example.com`（多站点用英文逗号分隔）后执行 `npm run build:github-page`，将生成的 `./dist` 上传至静态托管。
- **GitHub Pages 自动部署**：使用仓库内置 [.github/workflows/deploy-github-page.yml](../.github/workflows/deploy-github-page.yml)，在 Actions Secrets 中配置 `API_BASE`（可选配置 `TITLE`、`BACKGROUND_IMAGE`、`CSP_STATIC`、`CSP_API`），同时确保各后端 Worker 已在 `CORS_ALLOWED_ORIGINS` 中放行静态站点来源。

---

## 2. 完整环境变量说明

| 变量名 | 必填 | 说明 |
| :--- | :---: | :--- |
| `API_SECRET` | **是** | Agent 单向上报密钥，同时作为首次登录管理台的初始密码（建议使用随机强密码，避免易转义特殊字符） |
| `CORS_ALLOWED_ORIGINS` | 否 | 允许浏览器跨域访问 API 的来源白名单（独立前台或多站点聚合时填写，英文逗号分隔） |
| `MCP_API_KEY` | 否 | `/mcp` 与 `/api/v1/*` 的静态环境变量兜底密钥（长度 ≥ 16 位，具备 `full` 权限；更推荐在管理台签发可随时吊销的独立 Token） |
| `API_USER_NAME` | 否 | 未在管理台设置自定义管理员账号时的默认登录名（默认为 `admin`） |
| `API_BASE` | 否 | 仅静态前台模式使用：指定后端 Worker API 地址，支持英文逗号分隔聚合多站点 |

---

## 3. 首次登录与安全加固

1. **首次登录**：部署完成后访问 `https://panel.example.com/admin#/admin`，默认用户名 `admin`（或 `API_USER_NAME`），初始密码为 `API_SECRET`。
2. **立即改密**：登录后第一时间前往 **安全设置** 修改独立管理员账号与密码；系统会自动生成并持久化 32 字节随机 JWT Secret，所有后续配置（Passkey、Turnstile、通知渠道、Cloudflare DDNS、主题外观）均安全存入 D1，无需写入仓库代码。
3. **推荐安全组合**：
   - 绑定 **Passkey（FIDO2）** 免密硬件/生物登录；
   - 开启 **Cloudflare Turnstile** 人机校验与自定义 **User-Agent 防扫规则**；
   - 为第三方 App / iOS 小组件设置独立 **App 访问口令**（`X-App-Password`，16–32 位只读凭证）；
   - 高危操作（签发/吊销 Token、清空历史等）内置 **Tier 2 管理员密码复核** 与全量 **操作审计日志**。
4. **私有 CMDB 数据隔离**：厂商、实例 ID、SSH 别名/端口/用户、续费与控制面板链接存储在独立侧挂表 `server_asset_meta`，公开首页 API 零泄露，仅管理后台与受权 API/MCP 可见。

---

## 4. Cloudflare Free Plan 额度防护要点

CFSMX 针对 Cloudflare 免费额度做了多项内建护航，建议按需在管理台核查 **用量看板**：

- **按需 WSS 时段调度**：仅在配置的高峰时段或有前台活跃订阅时启用 Agent WSS 上报，其余时段自动降频回落 HTTP POST，避免空耗 Durable Objects 时长；并支持设置 `frontend_ws_timeout_minutes` 限制单条前端长连接寿命。
- **Isolate 120s 鉴权缓存 & Token 写库节流**：高频 API/MCP 请求命中 Isolate 内存缓存，`last_used_at` 写库做 60 分钟节流，大幅压低 D1 写入行数。
- **历史数据按月分表轮换**：由每小时 Cron 自动完成月表轮换与旧表清理，保持查询稳定与 D1 存储体积可控。
- **版本升级建表**：升级代码若涉及新增字段，在后台或通过 `POST /updateDatabase` 执行一键结构迁移。

---

## 5. 探针安装与延伸文档

- **Go 探针部署**：[huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent)（单向上报，无 WebSSH / 无远程命令通道，支持 Linux / Alpine / OpenWrt / macOS / Windows / 群晖 DSM / 飞牛 fnOS / 非 root 与 Docker）；管理台添加节点后可直接复制一键安装命令。
- **AI & MCP 接入**：[docs/AI-MCP.md](AI-MCP.md)
- **完整接口与数据结构手册**：[API.md](../API.md)
- **主题开发与 AI 提示词**：[theme-develop.md](../theme-develop.md) · [theme-ai-prompt.md](../theme-ai-prompt.md)
- **iOS Scriptable 桌面小组件**：[ios-scriptable-widget.js](../scripts/ios-scriptable-widget.js) · [ios-scriptable-widget-multi.js](../scripts/ios-scriptable-widget-multi.js) · [ios-scriptable-widget-ping.js](../scripts/ios-scriptable-widget-ping.js)
- **本地开发与测试指南**：[test/README.md](../test/README.md)
