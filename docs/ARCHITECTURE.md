[← 返回首页 README](../README.md)

# 架构原理与多面板共存指南

本文面向刚接触 Cloudflare Workers 与轻量监控探针的运维同学，用最直白的语言回答四个核心问题：**部署在哪里、流量经过谁、数据怎么发、安全怎么隔**，并说明如何在同一台服务器上同时接入多个面板（如生产面板 + Demo 演示面板 + 测试面板）。

---

## 1. 整体架构图

```mermaid
flowchart LR
  subgraph Client["访问端（你自己的设备或 AI）"]
    Browser["浏览器 / 手机网页"]
    AI["Claude Web / Gemini Web / IDE"]
    UTools["uTools 桌面插件"]
  end

  subgraph CF["你的 Cloudflare 账号（全托管无中控机）"]
    Edge["Cloudflare 边缘节点"]
    Worker["CFSMX Worker<br/>(Web + REST API v1 + MCP + OAuth 2.1)"]
    Assets["Workers Assets<br/>(前端静态页面与引导脚本)"]
    D1[("D1 SQLite 数据库<br/>(节点 / 月表历史 / 私有 CMDB)")]
    DO["Durable Object<br/>(MetricsBroadcaster 按需 WSS)"]
  end

  subgraph VPS["被监控主机（VPS / NAS / 软路由 / Windows / macOS）"]
    Agent1["cf-probe（默认实例）<br/>~12 MB Go 单向探针"]
    Agent2["cf-probe-demo（共存实例）<br/>独立配置与服务进程"]
  end

  Browser -- "HTTPS / 按需 WSS" --> Edge
  AI -- "HTTPS /mcp (OAuth 2.1)" --> Edge
  UTools -- "HTTPS /api/v1/*" --> Edge
  Edge --> Worker
  Worker <--> Assets
  Worker <--> D1
  Worker <--> DO

  Agent1 -- "主动单向外发 HTTPS POST / 按需 WSS<br/>无需开放任何入站端口" --> Edge
  Agent2 -- "主动上报到独立 Demo Worker" --> Edge
```

---

## 2. 初级运维最关心的 4 个核心问题

### ① 这个项目部署在哪里？

- **控制端 100% 托管在你自己的 Cloudflare 账号里**：不需要额外购买中控 VPS、不需要配 Nginx 或维护 SSL 证书。
  - **Cloudflare Workers**：运行服务端逻辑（监控接口、管理后台、REST API v1、MCP、OAuth 2.1、定时巡检 Cron）。
  - **Workers Assets**：托管编译后的前端静态资源与多面板引导脚本（`/install-agent.sh`、`/install-agent.ps1`）。
  - **Cloudflare D1**：保存服务器列表、系统配置、审计日志、私有 CMDB 台账和按月自动轮换的监控历史。
  - **Durable Objects（`MetricsBroadcaster`）**：仅在有人打开页面看实时曲线时接管 WebSocket 广播，平时自动休眠。
- **被监控小鸡上只跑一个极轻的 Go 探针**：单二进制文件、常驻内存约 **~12 MB**、无数据库、无 Web 服务。

### ② 用户访问时经过的是谁的服务器？

- **全程零作者中转、零第三方代收**：无论访客打开首页、管理员登录后台，还是小鸡上报监控指标，链路永远只有：
  **你的设备 / 小鸡 → Cloudflare 边缘节点 → 你自己部署的 Worker**。
- **什么时候会访问外部？**
  - 仅在首次安装探针或你主动更新版本时，从官方仓库 [huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent) 的 GitHub Release 拉取官方 Go 二进制，并在本地做 **SHA-256 校验**后安装（国内小鸡可选经 `--install-ghproxy` 加速）。
  - 如开启了通知渠道（Telegram / Webhook / SMTP）或 Cloudflare DDNS，则由你自己的 Worker 直接请求对应官方接口。

### ③ 探针脚本是怎么发送数据的？

- **纯单向主动外发，小鸡不用开任何入站端口**：探针像普通浏览器访问网页一样，定期向 `https://panel.example.com/update` 发起出站 HTTPS POST 请求；即使小鸡在 NAT 内网、家庭宽带、防火墙全封入站也能直接监控。
- **平时节能 + 看页秒推，保住免费额度**：
  - **无人浏览时**：默认每 `30–60 秒` 发一次轻量 HTTPS POST，Durable Objects 保持休眠，几乎不消耗额度。
  - **有人打开监控页时**：系统按需下发指令让探针临时切到 **WSS 实时推送（默认 2 秒/次）**，网页关掉或超时后自动降回 HTTP 节能模式。

### ④ 有哪些安全隔离？

CFSMX 按「最小暴露、最小权限、读写分权」设计了四层隔离：

| 层级 | 防护机制 | 说明 |
| :--- | :--- | :--- |
| **1. 探针侧无远控面** | 纯指标上报，无 WebSSH / 无远程执行通道 | 即使面板密钥泄露，攻击者也无法通过监控通道在小鸡上执行命令或登录终端 |
| **2. 系统最小权限** | 支持专用非 `root` 用户（`cfsm`）运行 | Linux `systemd` 环境下后台一键命令内置 `cfsm` 用户模式，隔离系统级权限 |
| **3. 访客与私有台账隔离** | 独立侧挂表 `server_asset_meta` | 真实公网 IP、SSH 别名/端口/用户、厂商面板、续费链接与备注仅对管理员和受权令牌可见，公开首页接口零泄露 |
| **4. 令牌与高危操作隔离** | API/MCP 令牌禁止改密与签发新令牌 + Tier 2 复核 | `read` 令牌只读；即使 `full` 令牌也永久禁止修改管理员密码或签发/吊销 Token；高危动作仅限 Web 端二次密码复核并全量写入审计日志 |

---

## 3. 单台主机同时连接多个面板（N 面板共存）

常见场景：同一台服务器平时接入**生产面板**，同时需要临时或长期接入 **Demo 演示面板**或**测试面板**。

CFSMX 不 Fork Go 探针，通过明文引导脚本（`/install-agent.sh` 与 `/install-agent.ps1`）自动探测本机已有实例，底层 **100% 复用官方 `cfsm-agent` 的原生 `-instance=<名称>` 多实例能力**。

### 3.1 智能冲突探测与共存流程

直接从管理后台复制一键安装命令粘贴运行即可，脚本会按本机现状自动分流：

1. **本机首次安装（0 个实例）**：静默直通安装默认实例 `cf-probe`，无任何多余打扰。
2. **重跑同一面板命令**：自动识别目标 URL 已绑定的实例（无论是默认 `cf-probe` 还是已共存的 `cf-probe-demo`），**原地更新配置**，绝不重复装出多余进程，也不影响其他面板。
3. **接入新面板（本机已连 K ≥ 1 个其他面板）**：列出当前全部已连接面板清单，并弹出清晰选择：

```text
[INFO] 检测到本机已连接 1 个其他面板实例：
  1. cf-probe（默认）          -> https://panel.example.com/update
本次目标面板 URL: https://demo.example.com/update

请选择安装方式：
  [1] 覆盖默认实例 (cf-probe)（默认）—— 替换默认面板，其余已共存实例保持不变
  [2] 并行新增一个面板连接（多面板共存）—— 保留全部现有 1 个面板，以独立实例 cf-probe-demo 并行上报
  [0] 取消安装
```

- 选 `[2]` 后会自动根据目标域名推荐短名（如 `demo.example.com` → `demo`，`stage.panel.example.com` → `stage`，若撞名自动顺延 `demo-2`、`demo-3`），直接回车采纳或输入自定义短名（仅小写字母/数字/`_`/`-`，最长 32 位）。
- 共存安装完成后，脚本会打印本机全部已连接面板汇总，以及**仅卸载本实例**和**卸载全部实例**的精准命令。

### 3.2 免交互批量部署写法

在 Ansible / Cloud-Init / CI 等无交互终端环境中，可在安装命令末尾附加以下任一参数：

```bash
# 方式 A：在后台「实例名」输入框预设（如 demo），或直接显式传 -instance
curl -fsSL 'https://demo.example.com/install-agent.sh' | sh -s -- install \
  -instance=demo -id='<SERVER_ID>' -secret='<API_SECRET>' -url=https://demo.example.com/update -auto_update=0

# 方式 B：使用 --on-conflict 自动决策（overwrite | coexist | abort）
curl -fsSL 'https://demo.example.com/install-agent.sh' | sh -s -- install \
  --on-conflict=coexist -id='<SERVER_ID>' -secret='<API_SECRET>' -url=https://demo.example.com/update -auto_update=0
```

### 3.3 独立卸载与全量卸载

```bash
# 仅卸载 demo 共存实例（生产面板 cf-probe 完全不受影响）
curl -fsSL 'https://raw.githubusercontent.com/huilang-me/cfsm-agent/main/install.sh' | sh -s -- uninstall -instance=demo

# 卸载本机当前用户作用域下的全部探针实例
curl -fsSL 'https://raw.githubusercontent.com/huilang-me/cfsm-agent/main/install.sh' | sh -s -- uninstall --all
```

> 内存参考：每个独立探针实例常驻约 **~12 MB** 内存，各自拥有独立配置目录、系统服务和上报线程，互不干扰。

---

## 4. Demo 演示面板隔离最佳实践

如果你打算对外公开一个 Demo 面板展示监控效果，建议按以下 4 点与生产面板彻底物理隔离：

1. **独立 Worker 实例**：单独部署一个 Demo Worker（如 `demo.example.com`），不要与生产面板共用路由或环境变量。
2. **独立 D1 数据库**：为 Demo 创建全新 D1 数据库，避免公开演示数据与私有 CMDB/历史数据混库；Demo 节点不填写任何真实敏感 SSH 信息或续费链接。
3. **独立 `API_SECRET` 与管理员密码**：生产与 Demo 严禁复用同一个 `API_SECRET`，防止演示端凭证外泄波及生产节点。
4. **调低 Demo 上报频次与关闭不必要告警**：将 Demo 节点 `report_interval` 调至 `60s` 以上、适当缩短前端 WSS 超时时间、关闭 Demo 的 DDNS 与生产告警通知，既省主机带宽又保护 Cloudflare 免费额度。

---

## 延伸阅读

- [部署与环境变量指南](DEPLOY.md)
- [AI & MCP 接入指南](AI-MCP.md)
- [完整 REST API & MCP 手册](../API.md)
