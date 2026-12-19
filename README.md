<div align="center">

# CFSMX

**基于 [CF-Server-Monitor (CFSM)](https://github.com/huilang-me/CF-Server-Monitor) 扩展修改的云原生 VPS 监控与运维底座 · Web × AI MCP × uTools**

<p><a href="README.md">简体中文</a> · <a href="README-en.md">English</a></p>

<p>
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFSMX"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p>
  <a href="version.json"><img src="https://img.shields.io/badge/Workers-2.8.8%20Beta3-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers"></a>
  <img src="https://img.shields.io/badge/Stack-D1%20%2B%20DO-059669?style=flat-square&logo=cloudflareworkers&logoColor=white" alt="D1 + Durable Objects">
  <a href="docs/DEPLOY.md#方式二推荐--自托管-vpsnas1paneldocker-compose-一条命令部署"><img src="https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker Multi-Arch"></a>
  <a href="API.md"><img src="https://img.shields.io/badge/REST%20API%20v1-28%20Endpoints-0284C7?style=flat-square" alt="REST API v1"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-22%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
  <a href="https://github.com/tanpengsccd/cfsm-utools-plugin"><img src="https://img.shields.io/badge/Desktop-uTools%20Suite-0F766E?style=flat-square" alt="uTools Suite"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="MIT License"></a>
</p>

<p><a href="#核心能力">核心能力</a> · <a href="docs/ARCHITECTURE.md">架构原理</a> · <a href="#30-秒极速上手">快速开始</a> · <a href="docs/DEPLOY.md">部署指南</a> · <a href="docs/AI-MCP.md">AI &amp; MCP 接入</a> · <a href="API.md">API 手册</a></p>

</div>

<div align="center">
  <img src="docs/screenshots/hero-split-monitor.png" alt="CFSMX 监控首页左暗黑右浅色斜线对比预览" width="100%">
  <p><sub>原生双主题监控首页（左暗黑 / 右浅色）· 实时 WSS 推送、四视图切换与三网 20 点延迟丢包矩阵</sub></p>
</div>

致谢上游 [huilang-me/CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor) 与 Go 探针 [huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent)。原仓坚持极简轻监控定位，**CFSMX** 在兼容 Cloudflare Free Plan 前提下，向「全功能运维台 + REST API + AI 原生直连 + 桌面套件」演进。

> [!WARNING]
> **第三方皮肤兼容性说明**：因扩展了大量管理端与接口能力，无法逐一验证上游及社区皮肤，**可能不兼容原版 CFSM 第三方皮肤**。当前已验证内置默认主题与 [**emerald-light**](https://github.com/tanpengsccd/cf-server-monitor-theme-emerald-light)；如需使用其他原版皮肤，请自行 Fork 原皮肤仓库适配。

## 核心能力

| 维度 | 核心亮点 |
| :--- | :--- |
| **增强运维台** | 内置 Cloudflare DDNS 自动同步与 IP 漂移告警、独立私有 CMDB 台账、批量编辑/拖拽排序与 Gen-2 双态主题商店 |
| **AI 原生 MCP + OAuth 2.1** | 无状态 Streamable HTTP `/mcp`（22 工具），完整 OAuth 2.1 支持 **Claude Web / Gemini Web** 零密钥直连与本地 `stdio` 桥接 |
| **完整 REST API v1** | `/api/v1/*` 共 **28 端点** + OpenAPI 3.1 规范，支持 `full` / `read` 细粒度令牌、弱 ETag 条件缓存与全量写审计日志 |
| **uTools 套件 & 免费额度护航** | 配套桌面插件 `sm` / `vps` 秒搜与一键 SSH；按需 WSS 时段调度、120s Isolate 缓存与按月分表稳守 CF Free Plan |

<div align="center">
  <img src="docs/screenshots/admin-api-mcp-split.png" alt="CFSMX 管理台左暗黑节点管理与右浅色 API/MCP 控制台斜线对比预览" width="100%">
  <p><sub>增强管理后台（左：暗黑节点批量运维与标签管理 / 右：浅色 API &amp; MCP 控制台、OAuth 2.1 端点与令牌审计）</sub></p>
</div>

## 工作原理（15 秒看懂）

```mermaid
flowchart LR
  User["浏览器 / AI MCP / uTools"] -- "HTTPS / 按需 WSS" --> CF["你的 Cloudflare Worker / Docker 容器"]
  VPS["被监控小鸡 (~12MB Go 探针)"] -- "单向外发 HTTPS POST（免开入站口）" --> CF
```

- **部署在哪里**：控制端可零服务器托管在**你的 Cloudflare Workers + D1 + Durable Objects**，或用 **Docker（`workerd` 原生引擎 + `/data` SQLite 卷）**自托管在任意 VPS/NAS；小鸡只跑 ~12 MB Go 探针。
- **流量经过谁**：访客与探针只连**你自己的控制端实例**，零作者/第三方中转；仅安装更新时从 GitHub Release 拉包并做 SHA-256 校验。
- **怎么发数据**：探针**纯单向外发**，无需开放入站端口；平时 30–60s 节能上报，有人看页时按需切 WSS 秒推，关页自动降频。
- **安全与共存**：无 WebSSH 远控、支持 `cfsm` 非 root 运行、私有 CMDB 旁表对访客零泄露、API 令牌禁改密；内置多面板引导脚本支持单机共存多个面板。[完整架构与多面板共存说明 →](docs/ARCHITECTURE.md)

## 30 秒极速上手

- **免费云一键部署（推荐）**：[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFSMX) 点击按钮自动建 D1 / DO 并上线，填入 `API_SECRET` 即可使用；前往新建 GitHub 仓库的 **Actions** 启用一次 `Upstream Sync` 即可每日自动追新（[详细步骤 →](docs/DEPLOY.md)）
- **Docker 一条命令自托管**：`cp .env.example .env` 填入 `API_SECRET` 后执行 `docker compose up -d`（默认映射 `:8787`，数据持久化在 `./data`）；如需每日自动升级镜像，改用 `docker compose --profile auto-update up -d`（[反代与备份指南 →](docs/DEPLOY.md)）
- **AI Web 直连**：在 Claude Web / Gemini Web 填入 `https://panel.example.com/mcp`，自动走 OAuth 2.1 授权（[完整 AI / MCP 指南 →](docs/AI-MCP.md)）
- **uTools 套件**：安装 [cfsm-utools-plugin](https://github.com/tanpengsccd/cfsm-utools-plugin)，填面板地址一键跳签 Token，主框敲 `sm` / `vps` 秒搜、一键 SSH 与 10 秒防误删

<details>
<summary>🤖 IDE / CLI 快速接入 MCP（JSON 片段）</summary>

```json
{ "mcpServers": { "cfsmx": {
  "url": "https://panel.example.com/mcp",
  "headers": { "Authorization": "Bearer cfsm_demo_token_placeholder" }
}}}
```

在管理台 **API/MCP 服务** 签发 Token 即可接入 Claude Desktop / Claude Code / Cursor / Gemini CLI；仅支持 `stdio` 或多面板聚合时运行 `node scripts/mcp-stdio-bridge.mjs`，详见 [docs/AI-MCP.md](docs/AI-MCP.md)。

</details>

<details>
<summary>⚙️ 核心环境变量速查</summary>

| 变量名 | 必填 | 说明 |
| :--- | :---: | :--- |
| `API_SECRET` | **是** | 探针上报密钥及后台首次登录初始密码（默认账号 `admin`） |
| `MCP_API_KEY` | 否 | `/mcp` 与 `/api/v1/*` 兜底密钥（≥16 位，推荐后台签发可吊销 Token） |
| `CORS_ALLOWED_ORIGINS` | 否 | 独立前台或多站点跨域白名单（英文逗号分隔） |

进阶 Fork 导入、Wrangler CLI、GitHub Actions、静态前台、完整变量与安全加固见 [docs/DEPLOY.md](docs/DEPLOY.md)。

</details>

## 子文档与生态导航

| 资源 | 说明 |
| :--- | :--- |
| [架构原理与多面板共存](docs/ARCHITECTURE.md) | 零基础看懂 Workers/D1/DO 与探针单向上报、四层安全隔离及单机多面板共存指南 |
| [部署与环境指南](docs/DEPLOY.md) | Cloudflare 一键部署+自动追新、Docker Compose 自托管、反代/备份与进阶 CLI 部署 |
| [AI & MCP 接入指南](docs/AI-MCP.md) | Claude Web / Gemini Web OAuth 2.1 零密钥直连、IDE 配置、多站点 `stdio` 桥接与 OpenAPI 3.1 |
| [完整 API 手册](API.md) | 28 个 REST API v1 端点、22 个 MCP 工具、WebSocket、探针上报与完整数据结构 |
| [cfsm-utools-plugin](https://github.com/tanpengsccd/cfsm-utools-plugin) · [emerald-light](https://github.com/tanpengsccd/cf-server-monitor-theme-emerald-light) | uTools 桌面速查插件套件 & 官方验证配套 Gen-2 翡翠浅色 / 双态主题 |
| [theme-develop.md](theme-develop.md) · [huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent) | 第三方主题开发规范（[AI 提示词](theme-ai-prompt.md)）& 多系统 Go 探针安装手册 |

致谢 [huilang-me/CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor)、[cfsm-agent](https://github.com/huilang-me/cfsm-agent) 及 Cloudflare / Vue / Vite / Chart.js / Leaflet 开源社区 · 基于 [MIT License](LICENSE) 开源。
