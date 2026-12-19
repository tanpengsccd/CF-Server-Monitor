<div align="center">

# CFSMX

**基于 [CF-Server-Monitor (CFSM)](https://github.com/huilang-me/CF-Server-Monitor) 扩展修改的全功能云原生 VPS 监控与运维底座**

<p>
  <a href="README.md">简体中文</a> ·
  <a href="README-en.md">English</a>
</p>

<p>
  <a href="version.json"><img src="https://img.shields.io/badge/Cloudflare%20Workers-2.8.8%20Beta3-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers"></a>
  <img src="https://img.shields.io/badge/Storage-D1%20%2B%20Durable%20Objects-059669?style=flat-square&logo=cloudflareworkers&logoColor=white" alt="D1 + Durable Objects">
  <a href="API.md"><img src="https://img.shields.io/badge/REST%20API%20v1-28%20Endpoints%20%7C%20OpenAPI%203.1-0284C7?style=flat-square" alt="REST API v1"></a>
  <a href="#2-ai-客户端直连claude-web--gemini-web--ide--cli"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-22%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
  <a href="https://github.com/tanpengsccd/cfsm-utools-plugin"><img src="https://img.shields.io/badge/Desktop-uTools%20Suite-0F766E?style=flat-square" alt="uTools Suite"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="MIT License"></a>
</p>

<p>
  <a href="#为什么做这个增强版本">演进初衷</a> ·
  <a href="#全生态三位一体用法">三位一体套件</a> ·
  <a href="#快速部署">快速部署</a> ·
  <a href="API.md">API &amp; MCP 文档</a> ·
  <a href="https://github.com/tanpengsccd/cfsm-utools-plugin">uTools 插件</a> ·
  <a href="https://github.com/huilang-me/cfsm-agent">Go 探针</a>
</p>

</div>

---

<div align="center">
  <img src="docs/screenshots/hero-split-monitor.png" alt="CFSMX 监控首页左暗黑右浅色斜线对比预览" width="100%">
  <p><sub>原生双主题监控首页实景（左：暗黑模式 / 右：浅色模式）· 多地区筛选、实时 WSS 推送、资源进度条与三网 20 点延迟丢包矩阵</sub></p>
</div>

## 为什么做这个增强版本

首先诚挚致谢上游原仓 [huilang-me/CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor) 及其独立 Go 探针 [huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent)。原项目架构清晰、部署轻盈，单向上报模型兼顾了安全与 Cloudflare 免费额度体验。

**演进初衷**：原仓主希望保持极致轻量、极简的「纯监控探针」定位；而 **CFSMX** 面向希望在自托管中实现 **「一站式全面管理」** 的用户。在完全兼容 Cloudflare Free Plan 与单 Worker 轻量部署的前提下，CFSMX 向全功能云原生运维底座演进——补齐标准 **REST API v1**、增强 **服务端运维管理（DDNS / CMDB / 批量操作）与 Gen-2 主题体验**、内置原生 **MCP Server + OAuth 2.1**（支持在 **Claude Web / Gemini Web** 等远端 AI 网页端与桌面 IDE 直连操控），并配套 **uTools 桌面插件套件**，形成「Web 面板 + AI 智能体 + 桌面速查」的完整闭环。

> [!WARNING]
> **第三方主题 / 皮肤兼容性说明**
>
> 由于 **CFSMX** 相对原版 CFSM 扩展了大量管理端能力、REST API 与交互界面，**无法逐一验证上游及社区第三方 CFSM 皮肤，因此可能不兼容原版 CFSM 第三方皮肤**。
> - **当前已验证可用**：内置默认主题，以及配套的 [**emerald-light**](https://github.com/tanpengsccd/cf-server-monitor-theme-emerald-light) 主题。
> - **使用其他第三方皮肤**：如希望使用其他原版 CFSM 第三方皮肤，**请自行 Fork 原皮肤仓库并按 CFSMX 的管理端/接口变更自行修正适配**。

| 能力维度 | CFSMX 核心特性 |
| :--- | :--- |
| **REST API v1 & OpenAPI** | 原生提供 `/api/v1/*` 共 **28 个端点**（27 个业务操作 + `/api/v1/openapi.json` OpenAPI 3.1 规范），支持 `full` / `read` 权限令牌、`X-CFSM-Token-Scope` 响应头、弱 ETag 条件缓存与全量审计日志 |
| **AI 原生 MCP + OAuth 2.1** | 无状态 Streamable HTTP `/mcp`（内置 **22 个 MCP 工具**），完整实现 OAuth 2.1 规范（RFC 9728 / 8414 / 7591 / PKCE `S256` / Refresh & Revoke），支持 **Claude Web / Gemini Web / Cursor / Claude Code** 直连，亦提供多站点本地 `stdio` 桥接 |
| **服务端运维 · DDNS · CMDB** | 内置 **Cloudflare DDNS 自动同步与 IP 漂移通知**、独立侧挂表 **私有 CMDB 资产元数据**（厂商、实例 ID、SSH 别名/端口/用户、续费与控制面板链接，公开接口零泄露）、批量编辑与拖拽排序、可插拔 Gen-2 前后台主题 |
| **uTools 桌面速查套件** | 配套 [cfsm-utools-plugin](https://github.com/tanpengsccd/cfsm-utools-plugin)，一键跳面板签发 Token，主框敲 `sm` / `vps` 秒搜节点、一键拉起 SSH、安全编辑与 10 秒撤回防误删 |
| **Cloudflare 免费额度防护** | 按需 WSS 开启时段调度（无前台订阅自动降频，避免空耗 Durable Objects 时长）、Isolate 120s 鉴权缓存、60 分钟 Token 写库节流、历史数据按月表轮换与 D1 用量看板 |

<div align="center">
  <img src="docs/screenshots/admin-api-mcp-split.png" alt="CFSMX 管理台左暗黑节点管理与右浅色 API/MCP 控制台斜线对比预览" width="100%">
  <p><sub>增强管理后台实景（左：暗黑模式节点批量运维、IP 与标签管理 / 右：浅色模式 API &amp; MCP 控制台、OAuth 2.1 端点与令牌审计）</sub></p>
</div>

---

## 全生态三位一体用法

### 1. Web 监控与增强管理台

- **单 Worker 全栈托管**：基于 Cloudflare Workers + D1 + Durable Objects，前端支持条形图、环形图、表格、地图 4 种视图与 7 种语言，Agent 仅单向上报（无 WebSSH / 无远程命令通道，支持非 root 与 Docker 部署）。
- **一站式资产与网络治理**：在 `/admin#/admin` 统一管理服务器分组、标签、账单到期与月流量配额，内置 **Cloudflare DDNS 自动同步与 IP 漂移告警**、私有 **CMDB 资产台账**、批量编辑/拖拽排序与前后台主题商店。
- **Free Plan 护航与纵深安全**：支持按时段启用 Agent WSS 上报（非高峰自动回落 HTTP POST 节省 DO 时长）；内置 **Passkey（FIDO2）**、**Cloudflare Turnstile**、自定义 UA 防扫规则，高危操作（签发/吊销 Token、清空历史等）强制 **Tier 2 管理员密码复核 + 操作审计日志**。

### 2. AI 客户端直连（Claude Web / Gemini Web / IDE / CLI）

#### 方式 A：Web 端零密钥直连（OAuth 2.1 Remote MCP，推荐）

在 **Claude Web（Settings → Connectors → Add custom connector）**、支持 Remote MCP / OAuth 的 **Gemini Web 工作台** 或其他 OAuth MCP 客户端中，直接填入远程地址：

```text
https://panel.example.com/mcp
```

客户端会自动通过 `/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server` 完成发现，经 `/oauth/register` 动态注册并跳转至本站 `/oauth/authorize` 授权页。输入管理员账号密码并勾选 `mcp:read`（只读）或 `mcp:full`（完整管理）后即刻连通——无需手动拷贝密钥，后续可随时在管理台 **API/MCP 服务** 中一键吊销（`/oauth/revoke`）。

连通后可直接用自然语言操控：
- *「帮我汇总所有节点健康状态、月度账单成本和 30 天内即将到期的机器」*
- *「把 Tokyo Edge 01 的 Cloudflare DDNS 同步到最新公网 IP，并补充标签 `K3s`」*
- *「新增一台 Singapore 节点并生成非 root 的 Linux 探针安装命令」*

#### 方式 B：IDE / CLI 客户端接入（Streamable HTTP Bearer Token）

在管理台 **API/MCP 服务** 签发静态 Token（或配置环境变量 `MCP_API_KEY`），将以下配置加入 **Claude Desktop / Claude Code / Cursor / Gemini CLI** 的 MCP 配置中：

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

> **进阶能力**：如需聚合多个面板或对接仅支持 `stdio` 的客户端，可直接使用内置桥接脚本 `node scripts/mcp-stdio-bridge.mjs`（零额外依赖）；如需接入 OpenAPI Action 或自动化脚本，直接导入 `https://panel.example.com/api/v1/openapi.json`，完整接口与 22 个工具清单见 [API.md](API.md)。

### 3. uTools 桌面速查与管理套件

配套桌面客户端 [**cfsm-utools-plugin**](https://github.com/tanpengsccd/cfsm-utools-plugin) 专为高频运维打造，**30 秒即可接入**：

1. 在 uTools 安装插件并填写面板地址 `https://panel.example.com`，点击 **「一键前往面板签发 Token」**，自动跳转管理台预填表单，按需签发只读（`read`）或读写（`full`）令牌并粘贴回插件。
2. 随时呼出 uTools 主框输入 **`sm`** 或 **`vps`**，毫秒级检索全集群节点卡片（CPU / 内存 / 流量 / 延迟 / 账单与 CMDB 备注一目了然）。
3. 支持 **一键唤起本地终端 SSH**、快捷安全编辑节点标签/备注/CMDB 元数据，以及内置 **10 秒防误删延迟撤回**，避免手滑误删生产节点。

---

## 快速部署

项目基于标准 `wrangler.toml`（静态前端产出 `./dist` 绑定 `ASSETS`，数据库绑定 `DB` / `server-monitor-db`，实时广播绑定 `METRICS_BROADCASTER` / `MetricsBroadcaster`），支持零服务器全托管部署。

### 方式一：Cloudflare Workers 连接 GitHub（推荐）

1. **Fork 本仓库**至你的 GitHub 账号。
2. 进入 Cloudflare Dashboard → **Workers & Pages** → **Create** → 导入你 Fork 的仓库。
3. 填写构建与部署命令：
   - **Build command**：`npm run build:frontend`
   - **Deploy command**：`npx wrangler deploy`
4. 部署完成后，在 Worker 的 **Settings → Variables and Secrets** 中添加必填变量 `API_SECRET`，并在 D1 控制台确认已绑定 `server-monitor-db`（首次部署会自动建表与创建 Durable Object）。

### 方式二：本地 CLI 快速部署

```bash
git clone https://github.com/tanpengsccd/CF-Server-Monitor.git
cd CF-Server-Monitor
npm ci

# 首次创建 D1 数据库（将返回的 database_id 填入 wrangler.toml 或使用 CI 部署）
npx wrangler d1 create server-monitor-db

# 配置必填密钥并构建部署
npx wrangler secret put API_SECRET
npm run deploy
```

> 也支持通过仓库内置 `.github/workflows/deploy.yml` 走 GitHub Actions 全自动部署，或通过 `npm run build:github-page` 独立托管静态前台。

### 最小必要环境变量

| 变量名 | 必填 | 说明 |
| :--- | :---: | :--- |
| `API_SECRET` | **是** | Agent 单向上报密钥，同时作为首次登录后台的初始密码（建议随机强密码，勿含易转义特殊字符） |
| `CORS_ALLOWED_ORIGINS` | 否 | 允许跨域访问 API 的来源白名单（独立前台或多站点聚合时填写，英文逗号分隔） |
| `MCP_API_KEY` | 否 | `/mcp` 与 `/api/v1/*` 的静态环境变量兜底密钥（长度 ≥ 16 位，具备 `full` 权限；更推荐在后台签发可吊销 Token） |
| `API_USER_NAME` | 否 | 未在后台设置自定义管理员账号时的默认登录名（默认为 `admin`） |
| `API_BASE` | 否 | 前后端分离或 GitHub Pages 静态前台聚合多个 Worker API 时填写（英文逗号分隔） |

> **首次登录**：访问 `https://panel.example.com/admin#/admin`（默认用户名 `admin`，初始密码为 `API_SECRET`）。登录后请第一时间在「安全设置」修改独立管理员账号密码，其余配置（JWT Secret、Passkey、Turnstile、通知渠道、Cloudflare DDNS、主题外观）均在后台安全入库，无需写入仓库代码。

### 进阶文档与脚本

- **API 与 MCP 完整手册**：[API.md](API.md)（28 个 REST API v1 端点、22 个 MCP 工具、OAuth 2.1 流程与多站点 `stdio` 桥接）
- **Go 探针文档与多系统安装**：[huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent)（支持 Linux / Alpine / OpenWrt / macOS / Windows / 群晖 DSM / 飞牛 fnOS / Docker）
- **主题开发与 AI 提示词**：[theme-develop.md](theme-develop.md) · [theme-ai-prompt.md](theme-ai-prompt.md)
- **iOS 桌面小组件**：[scripts/ios-scriptable-widget.js](scripts/ios-scriptable-widget.js) · [scripts/ios-scriptable-widget-multi.js](scripts/ios-scriptable-widget-multi.js)
- **本地开发与测试指南**：[test/README.md](test/README.md)

---

## 生态仓库导航

| 仓库 | 定位与职责 |
| :--- | :--- |
| [**CFSMX**（`CF-Server-Monitor`）](https://github.com/tanpengsccd/CF-Server-Monitor) | 本仓库 · 基于上游 CFSM 扩展的全功能云原生 VPS 监控与运维底座（Web 面板 + REST API v1 + MCP / OAuth 2.1 + DDNS & CMDB） |
| [**cfsm-utools-plugin**](https://github.com/tanpengsccd/cfsm-utools-plugin) | uTools 桌面速查与管理插件套件（`sm` / `vps` 秒搜、一键 SSH、安全编辑与 10 秒防误删） |
| [**cf-server-monitor-theme-emerald-light**](https://github.com/tanpengsccd/cf-server-monitor-theme-emerald-light) | Gen-2 翡翠浅色 / 双态高颜值主题，开箱适配增强版面板与主题商店 |

## 致谢与开源协议

- 诚挚感谢上游原作者 [**huilang-me/CF-Server-Monitor**](https://github.com/huilang-me/CF-Server-Monitor) 与 [**huilang-me/cfsm-agent**](https://github.com/huilang-me/cfsm-agent) 奠定的优秀基础与单向安全探针架构。
- 感谢 [Cloudflare Workers](https://workers.cloudflare.com/)、[Vue 3](https://vuejs.org/)、[Vite](https://vite.dev/)、[Chart.js](https://www.chartjs.org/)、[Leaflet](https://leafletjs.com/) 等开源社区项目。
- 本项目基于 [MIT License](LICENSE) 开源。
