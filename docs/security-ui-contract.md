# CFSMX 安全设置与主题接口

适用于 Item 93 和 Item 94。面板示例域名为 `panel.example.com`，独立上报域为 `ingest.example.com`。示例中的域名、路径和时间均为测试数据。

## 设置读写

内置和外置后台都向当前站点 `POST /admin/api`，使用管理员会话和 JSON 请求体。用 `{"action":"get_settings"}` 读取 `settings`，用下面的方式只提交变化字段。REST 客户端可用 `PATCH /api/v1/settings` 提交同样的 `settings` 对象或直接提交其内容。保留未传的键，清空字符串须显式传 `""`。切换站点时丢弃旧表单、异步返回结果、预览和复制状态。

```json
{"action":"save_settings","settings":{"cf_waf_rate_limit_10s":"80","surge_shield_mode":"auto"}}
```

开关接受布尔值或字符串 `"true"` / `"false"`。整数接受 JSON 整数或纯十进制数字字符串。下表默认值均为字符串。非法输入返回 HTTP 400。所有字段保存在 D1 的 `settings.site_options` JSON 内。

| 键 | 默认值 | 约束与行为 |
| --- | --- | --- |
| `agent_report_host` | `""` | 可带 http(s) 前缀、端口 0–65535 和尾斜杠，存为小写纯主机名。至少两段，总长不超过 253，标签 1–63 位 ASCII 字母数字和内部连字符，末段含字母。禁止当前管理面板域 |
| `agent_report_path` | `""` | 归一为单个前导斜杠后总长 8–128，区分大小写，只允许 ASCII 字母数字、下划线、连字符和斜杠。留空表示 /update |
| `agent_report_host_only` | `false` | 配置独立域后仅接受独立域上报 |
| `agent_report_host_block_web` | `true` | Worker 在独立域对非上报请求返回空 404。Edge 同步后始终在独立域拒绝非上报路径，包括静态资源 |
| `agent_allow_legacy_update` | `true` | 配置动态路径时迁移期保留 /update。动态路径为空时 /update 始终为上报入口 |
| `agent_ws_require_handshake_auth` | `false` | 开启时探针 WS 升级要带 X-CFSM-Secret 或 Bearer 上报密钥。关闭时允许在首帧验证，显式错误的握手凭据仍拒绝 |
| `cf_waf_token` | `""` | 去两端空白，最多 256 位可见 ASCII，禁止内部空白和掩码占位值 |
| `cf_waf_reuse_cf_token` | `true` | 仅在独立令牌为空时复用 cloudflare_token |
| `cf_waf_zone_id` | `""` | 1–64 位 ASCII 字母数字、下划线或连字符。空值依次使用 cf_dns_zone_id、首个面板域名逐级查询所属 Zone |
| `cf_waf_panel_hosts` | `""` | 逗号分隔纯域名，去空白、末尾点、小写去重，末段以字母开头。禁止通配符、端口、URL、空分段。空值使用管理请求的 hostname。所有受保护域必须属于同一个 Zone，上报域不能出现在面板列表中 |
| `cf_waf_rate_limit_enabled` | `true` | 管理一条限流规则，关闭后下次同步删除己方限流规则。存在其他限流规则时跳过整个限流阶段 |
| `cf_waf_rate_limit_10s` | `60` | 10–300，每 IP 每 10 秒 |
| `surge_shield_mode` | `auto` | auto 自动，always_static 游客始终静态，off 关闭自动保护 |
| `surge_shield_req_10s` | `120` | 20–5000，单实例游客动态 GET 请求 |
| `surge_shield_ws_concurrent` | `30` | 5–500，全局游客 WS 并发。原有连接配额仍然有效 |
| `surge_shield_ws_connect_10s` | `25` | 5–500，全局游客 10 秒建连 |
| `surge_shield_cooldown_sec` | `300` | 30–3600，自动冷却秒数 |
| `surge_shield_snapshot_ttl_sec` | `45` | 10–300，冻结和轮询秒数 |

上报路径禁止任意 `/install` 前缀，以及以下首段及子路径，忽略大小写。`admin`、`api`、`assets`、`static`、`files`、`mikus`、`flags`、`os-icons`、`oauth`、`mcp`、`.well-known`、`cdn-cgi`、`theme`、`__do`、`favicon.ico`、`updateDatabase`、`clearHistory`。使用 `src/shared/agentReport.js` 和 `src/shared/securitySettings.js` 对齐表单校验。安装脚本始终从面板下载，上报地址单独拼接。建议先迁移探针，再封口并重新预览同步。

### 敏感字段

- 管理员 `get_settings` 返回实际值。REST 和 MCP 默认隐藏上报域名和路径，返回 `agent_report_host_configured` 和 `agent_report_path_configured` 布尔值。已设置的 `cf_waf_token` 显示为 `***configured***`。只有 full 权限可指定 `include_secrets=true` 取值。表单不要回传掩码。
- 六项上报配置和独立 WAF 令牌均排除在便携导入导出之外。原有 `cloudflare_token` 仍沿用旧备份策略，复用时应保护备份。公开配置、HTML 和 OpenAPI 不包含真实凭据。预览表达式及 Diff 可能包含隐藏域、路径和 UA，只能在授权页面显示，勿写入控制台、埋点或浏览器持久缓存。
- 保存仅改变本地配置和护盾策略。改变域名、UA、迁移开关、路径、限流值后重新预览和显式同步。清空 Token 前先撤销不再使用的规则。已有连接的身份在握手时确定。

## 管理动作

下面每组先列请求体，再列完整响应体。所有动作都使用 `POST /admin/api`，要求管理员会话或 full 权限的 API 凭据。匿名 HTTP 401，read 权限 HTTP 403，均返回 `{"error":"full_scope_required"}`。App 口令仅适用于只读仪表盘。业务错误通过 HTTP 200 的 `success:false`、`error`、`message` 表达。四个边缘动作和手动覆盖记录到 `api_audit_logs`，审计不保存原始规则或令牌。

### 预览 cf_waf_preview

只对 Cloudflare 发起 GET。先确认 Zone Read，再分别读取自定义防火墙和限流阶段，404 按空规则集处理。预检布尔值表示读取成功，false 包含未尝试。只读请求不能证明写权限，因此 `preflight.write` 始终为 `unverified`。展示 `custom` / `rate` 的保留摘要、`diff.before` 与 `diff.after`。按 `ref` 对比，逐条复制 `rules.custom[]` / `rules.rate[]` 的 `expression` 原文。规则表达式上限 4096 字符。

```json
{
  "action": "cf_waf_preview"
}
```

<details><summary>完整响应</summary>


```json
{
  "success": true,
  "warnings": [],
  "written": [],
  "preflight": {
    "zone": true,
    "custom": true,
    "rate": true,
    "write": "unverified"
  },
  "zoneName": "example.com",
  "rules": {
    "custom": [
      {
        "ref": "cfsmx_block_dangerous_and_invalid_ws",
        "description": "cfsmx_block_dangerous_and_invalid_ws",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (http.request.uri.path in {\"/__do/health\" \"/clearHistory\" \"/updateDatabase\"} or (http.request.uri.path eq \"/api/ws\" and not any(lower(http.request.headers[\"upgrade\"][*])[*] eq \"websocket\")) or lower(http.request.uri.path) contains \"..\" or lower(http.request.uri.path) contains \".env\" or lower(http.request.uri.path) contains \".git\" or lower(http.request.uri.path) contains \".php\" or lower(http.request.uri.path) contains \".map\")"
      },
      {
        "ref": "cfsmx_ingest_guard",
        "description": "cfsmx_ingest_guard",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (((http.host in {\"panel.example.com\"}) and http.request.uri.path in {\"/update\" \"/u/ExamplePath\"}) or ((http.host in {\"ingest.example.com\"}) and not (http.request.uri.path in {\"/u/ExamplePath\"} and (http.user_agent eq \"cfsm\"))))"
      },
      {
        "ref": "cfsmx_path_allowlist",
        "description": "cfsmx_path_allowlist",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/\" \"/admin\" \"/favicon.ico\" \"/robots.txt\" \"/manifest.json\" \"/manifest.webmanifest\" \"/apple-touch-icon.png\" \"/sw.js\" \"/theme\" \"/admin/api\" \"/mcp\" \"/install-agent.sh\" \"/install-agent.ps1\" \"/install.sh\"} or starts_with(http.request.uri.path, \"/api/\") or starts_with(http.request.uri.path, \"/assets/\") or starts_with(http.request.uri.path, \"/admin/assets/\") or starts_with(http.request.uri.path, \"/static/\") or starts_with(http.request.uri.path, \"/flags/\") or starts_with(http.request.uri.path, \"/os-icons/\") or starts_with(http.request.uri.path, \"/images/\") or starts_with(http.request.uri.path, \"/fonts/\") or starts_with(http.request.uri.path, \"/oauth/\") or starts_with(http.request.uri.path, \"/.well-known/oauth-\") or starts_with(http.request.uri.path, \"/.well-known/openid-\") or starts_with(http.request.uri.path, \"/mcp/\") or starts_with(http.request.uri.path, \"/cdn-cgi/\")))"
      }
    ],
    "rate": [
      {
        "ref": "cfsmx_edge_rate_limit",
        "description": "cfsmx_edge_rate_limit",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/update\" \"/u/ExamplePath\"} or starts_with(http.request.uri.path, \"/cdn-cgi/\")) and (cf.worker.upstream_zone eq \"\" or cf.worker.upstream_zone ne \"example.com\"))",
        "ratelimit": {
          "characteristics": [
            "cf.colo.id",
            "ip.src"
          ],
          "period": 10,
          "requests_per_period": 60,
          "mitigation_timeout": 10
        }
      }
    ]
  },
  "custom": {
    "count": 1,
    "summary": [
      {
        "ref": "preserve",
        "description": "Existing rule",
        "action": "block"
      }
    ],
    "message": "将保留 1 条其他域名规则",
    "diff": {
      "before": [
        {
          "ref": "cfsmx_old",
          "action": "block",
          "expression": "(http.host eq \"panel.example.com\") and (http.request.uri.path eq \"/old\")"
        }
      ],
      "after": [
        {
          "ref": "cfsmx_block_dangerous_and_invalid_ws",
          "description": "cfsmx_block_dangerous_and_invalid_ws",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (http.request.uri.path in {\"/__do/health\" \"/clearHistory\" \"/updateDatabase\"} or (http.request.uri.path eq \"/api/ws\" and not any(lower(http.request.headers[\"upgrade\"][*])[*] eq \"websocket\")) or lower(http.request.uri.path) contains \"..\" or lower(http.request.uri.path) contains \".env\" or lower(http.request.uri.path) contains \".git\" or lower(http.request.uri.path) contains \".php\" or lower(http.request.uri.path) contains \".map\")"
        },
        {
          "ref": "cfsmx_ingest_guard",
          "description": "cfsmx_ingest_guard",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (((http.host in {\"panel.example.com\"}) and http.request.uri.path in {\"/update\" \"/u/ExamplePath\"}) or ((http.host in {\"ingest.example.com\"}) and not (http.request.uri.path in {\"/u/ExamplePath\"} and (http.user_agent eq \"cfsm\"))))"
        },
        {
          "ref": "cfsmx_path_allowlist",
          "description": "cfsmx_path_allowlist",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/\" \"/admin\" \"/favicon.ico\" \"/robots.txt\" \"/manifest.json\" \"/manifest.webmanifest\" \"/apple-touch-icon.png\" \"/sw.js\" \"/theme\" \"/admin/api\" \"/mcp\" \"/install-agent.sh\" \"/install-agent.ps1\" \"/install.sh\"} or starts_with(http.request.uri.path, \"/api/\") or starts_with(http.request.uri.path, \"/assets/\") or starts_with(http.request.uri.path, \"/admin/assets/\") or starts_with(http.request.uri.path, \"/static/\") or starts_with(http.request.uri.path, \"/flags/\") or starts_with(http.request.uri.path, \"/os-icons/\") or starts_with(http.request.uri.path, \"/images/\") or starts_with(http.request.uri.path, \"/fonts/\") or starts_with(http.request.uri.path, \"/oauth/\") or starts_with(http.request.uri.path, \"/.well-known/oauth-\") or starts_with(http.request.uri.path, \"/.well-known/openid-\") or starts_with(http.request.uri.path, \"/mcp/\") or starts_with(http.request.uri.path, \"/cdn-cgi/\")))"
        }
      ]
    }
  },
  "rate": {
    "count": 0,
    "summary": [],
    "message": "将保留 0 条其他域名规则",
    "diff": {
      "before": [],
      "after": [
        {
          "ref": "cfsmx_edge_rate_limit",
          "description": "cfsmx_edge_rate_limit",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/update\" \"/u/ExamplePath\"} or starts_with(http.request.uri.path, \"/cdn-cgi/\")) and (cf.worker.upstream_zone eq \"\" or cf.worker.upstream_zone ne \"example.com\"))",
          "ratelimit": {
            "characteristics": [
              "cf.colo.id",
              "ip.src"
            ],
            "period": 10,
            "requests_per_period": 60,
            "mitigation_timeout": 10
          }
        }
      ]
    }
  }
}
```

</details>

若缺少 Token、Zone Read 或 Zone WAF 读取权限，仍展示规则供手动复制。Zone 未确认时限流的 upstream_zone 临时取面板域名最后两段，多级公共后缀尤其要人工核对。只在预览成功并确认目标站点后启用同步。

### 同步 cf_waf_apply

仅替换 ref 以 cfsmx_ 开头的规则，其他规则保留原顺序和属性。分阶段写入前再次读取比对。出现 changed 时停止并重新预览。Cloudflare [整表更新接口](https://developers.cloudflare.com/ruleset-engine/rulesets-api/update/) 会替换整个规则列表，请避免同时从其他控制台编辑。两个阶段之间没有事务，失败时也要核对 written，随后重新预览。

```json
{
  "action": "cf_waf_apply"
}
```

<details><summary>完整响应</summary>


```json
{
  "success": true,
  "warnings": [],
  "written": [
    "custom",
    "rate"
  ],
  "preflight": {
    "zone": true,
    "custom": true,
    "rate": true,
    "write": "unverified"
  },
  "zoneName": "example.com",
  "rules": {
    "custom": [
      {
        "ref": "cfsmx_block_dangerous_and_invalid_ws",
        "description": "cfsmx_block_dangerous_and_invalid_ws",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (http.request.uri.path in {\"/__do/health\" \"/clearHistory\" \"/updateDatabase\"} or (http.request.uri.path eq \"/api/ws\" and not any(lower(http.request.headers[\"upgrade\"][*])[*] eq \"websocket\")) or lower(http.request.uri.path) contains \"..\" or lower(http.request.uri.path) contains \".env\" or lower(http.request.uri.path) contains \".git\" or lower(http.request.uri.path) contains \".php\" or lower(http.request.uri.path) contains \".map\")"
      },
      {
        "ref": "cfsmx_ingest_guard",
        "description": "cfsmx_ingest_guard",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (((http.host in {\"panel.example.com\"}) and http.request.uri.path in {\"/update\" \"/u/ExamplePath\"}) or ((http.host in {\"ingest.example.com\"}) and not (http.request.uri.path in {\"/u/ExamplePath\"} and (http.user_agent eq \"cfsm\"))))"
      },
      {
        "ref": "cfsmx_path_allowlist",
        "description": "cfsmx_path_allowlist",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/\" \"/admin\" \"/favicon.ico\" \"/robots.txt\" \"/manifest.json\" \"/manifest.webmanifest\" \"/apple-touch-icon.png\" \"/sw.js\" \"/theme\" \"/admin/api\" \"/mcp\" \"/install-agent.sh\" \"/install-agent.ps1\" \"/install.sh\"} or starts_with(http.request.uri.path, \"/api/\") or starts_with(http.request.uri.path, \"/assets/\") or starts_with(http.request.uri.path, \"/admin/assets/\") or starts_with(http.request.uri.path, \"/static/\") or starts_with(http.request.uri.path, \"/flags/\") or starts_with(http.request.uri.path, \"/os-icons/\") or starts_with(http.request.uri.path, \"/images/\") or starts_with(http.request.uri.path, \"/fonts/\") or starts_with(http.request.uri.path, \"/oauth/\") or starts_with(http.request.uri.path, \"/.well-known/oauth-\") or starts_with(http.request.uri.path, \"/.well-known/openid-\") or starts_with(http.request.uri.path, \"/mcp/\") or starts_with(http.request.uri.path, \"/cdn-cgi/\")))"
      }
    ],
    "rate": [
      {
        "ref": "cfsmx_edge_rate_limit",
        "description": "cfsmx_edge_rate_limit",
        "action": "block",
        "enabled": true,
        "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/update\" \"/u/ExamplePath\"} or starts_with(http.request.uri.path, \"/cdn-cgi/\")) and (cf.worker.upstream_zone eq \"\" or cf.worker.upstream_zone ne \"example.com\"))",
        "ratelimit": {
          "characteristics": [
            "cf.colo.id",
            "ip.src"
          ],
          "period": 10,
          "requests_per_period": 60,
          "mitigation_timeout": 10
        }
      }
    ]
  },
  "custom": {
    "count": 1,
    "summary": [
      {
        "ref": "preserve",
        "description": "Existing rule",
        "action": "block"
      }
    ],
    "message": "将保留 1 条其他域名规则",
    "diff": {
      "before": [
        {
          "ref": "cfsmx_old",
          "action": "block",
          "expression": "(http.host eq \"panel.example.com\") and (http.request.uri.path eq \"/old\")"
        }
      ],
      "after": [
        {
          "ref": "cfsmx_block_dangerous_and_invalid_ws",
          "description": "cfsmx_block_dangerous_and_invalid_ws",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (http.request.uri.path in {\"/__do/health\" \"/clearHistory\" \"/updateDatabase\"} or (http.request.uri.path eq \"/api/ws\" and not any(lower(http.request.headers[\"upgrade\"][*])[*] eq \"websocket\")) or lower(http.request.uri.path) contains \"..\" or lower(http.request.uri.path) contains \".env\" or lower(http.request.uri.path) contains \".git\" or lower(http.request.uri.path) contains \".php\" or lower(http.request.uri.path) contains \".map\")"
        },
        {
          "ref": "cfsmx_ingest_guard",
          "description": "cfsmx_ingest_guard",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\" \"ingest.example.com\"}) and (((http.host in {\"panel.example.com\"}) and http.request.uri.path in {\"/update\" \"/u/ExamplePath\"}) or ((http.host in {\"ingest.example.com\"}) and not (http.request.uri.path in {\"/u/ExamplePath\"} and (http.user_agent eq \"cfsm\"))))"
        },
        {
          "ref": "cfsmx_path_allowlist",
          "description": "cfsmx_path_allowlist",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/\" \"/admin\" \"/favicon.ico\" \"/robots.txt\" \"/manifest.json\" \"/manifest.webmanifest\" \"/apple-touch-icon.png\" \"/sw.js\" \"/theme\" \"/admin/api\" \"/mcp\" \"/install-agent.sh\" \"/install-agent.ps1\" \"/install.sh\"} or starts_with(http.request.uri.path, \"/api/\") or starts_with(http.request.uri.path, \"/assets/\") or starts_with(http.request.uri.path, \"/admin/assets/\") or starts_with(http.request.uri.path, \"/static/\") or starts_with(http.request.uri.path, \"/flags/\") or starts_with(http.request.uri.path, \"/os-icons/\") or starts_with(http.request.uri.path, \"/images/\") or starts_with(http.request.uri.path, \"/fonts/\") or starts_with(http.request.uri.path, \"/oauth/\") or starts_with(http.request.uri.path, \"/.well-known/oauth-\") or starts_with(http.request.uri.path, \"/.well-known/openid-\") or starts_with(http.request.uri.path, \"/mcp/\") or starts_with(http.request.uri.path, \"/cdn-cgi/\")))"
        }
      ]
    }
  },
  "rate": {
    "count": 0,
    "summary": [],
    "message": "将保留 0 条其他域名规则",
    "diff": {
      "before": [],
      "after": [
        {
          "ref": "cfsmx_edge_rate_limit",
          "description": "cfsmx_edge_rate_limit",
          "action": "block",
          "enabled": true,
          "expression": "(http.host in {\"panel.example.com\"}) and (not (http.request.uri.path in {\"/update\" \"/u/ExamplePath\"} or starts_with(http.request.uri.path, \"/cdn-cgi/\")) and (cf.worker.upstream_zone eq \"\" or cf.worker.upstream_zone ne \"example.com\"))",
          "ratelimit": {
            "characteristics": [
              "cf.colo.id",
              "ip.src"
            ],
            "period": 10,
            "requests_per_period": 60,
            "mitigation_timeout": 10
          }
        }
      ]
    }
  },
  "mitigationTimeout": 10
}
```

</details>

自定义规则容量按 5 条计算。超限返回 error 为 slots，conflict 例如下方对象，建议压缩合并或手工调整。限流名额被占时返回 rateLimitSkipped 为 occupied_by_other_rule，warnings 给出提示。限流仅在参数错误明确涉及 mitigation_timeout 时从 10 秒重试 60 秒，成功后读取 mitigationTimeout。

```json
{
  "phase": "custom",
  "used": 3,
  "remaining": 2,
  "required": 3
}
```

### 撤销 cf_waf_remove

移除两个阶段中全部 cfsmx_ 规则。有混合归属的限流规则时只移除己方规则。保留其他规则、DNS、Workers Route 和站点设置。

```json
{
  "action": "cf_waf_remove"
}
```

<details><summary>完整响应</summary>


```json
{
  "success": true,
  "warnings": [],
  "written": [
    "custom"
  ],
  "preflight": {
    "zone": true,
    "custom": true,
    "rate": true,
    "write": "unverified"
  },
  "zoneName": "example.com",
  "custom": {
    "count": 1,
    "summary": [
      {
        "ref": "preserve",
        "description": "Existing rule",
        "action": "block"
      }
    ],
    "message": "将保留 1 条其他域名规则",
    "diff": {
      "before": [
        {
          "ref": "cfsmx_old",
          "action": "block",
          "expression": "(http.host eq \"panel.example.com\") and (http.request.uri.path eq \"/old\")"
        }
      ],
      "after": []
    }
  },
  "rate": {
    "count": 0,
    "summary": [],
    "message": "将保留 0 条其他域名规则",
    "diff": {
      "before": [],
      "after": []
    }
  }
}
```

</details>

### 隐藏域建路 cf_ingest_route_provision

script 默认为 cf-server-monitor，接受 1–63 位 ASCII 字母数字、下划线和连字符。必须使用独立一级子域，并确认现有通配证书有效。只创建代理 AAAA 100:: 和 [Workers Route](https://developers.cloudflare.com/workers/configuration/routing/routes/)，不调用 Custom Domain 或证书 API。手动操作前先核实已有记录归属。

```json
{
  "action": "cf_ingest_route_provision",
  "script": "cf-server-monitor"
}
```

<details><summary>完整响应</summary>


```json
{
  "success": true,
  "warnings": [],
  "written": [],
  "preflight": {
    "zone": true,
    "custom": false,
    "rate": false,
    "write": "unverified"
  },
  "manual": [
    "在 DNS 添加代理 AAAA ingest.example.com → 100::",
    "在 Workers Routes 添加 ingest.example.com/* → cf-server-monitor"
  ],
  "zoneName": "example.com",
  "dns": "created",
  "route": "created"
}
```

</details>

dns 和 route 各自可能是 pending、existing 或 created。遇到其他 DNS 时返回 dns_conflict 和 dns=skipped，其他路由冲突返回 route_conflict。权限错误读取 permission 和 manual 两步指引。若 DNS 已创建而路由写入失败，再次提交会识别已存在记录。

### 实时状态 surge_shield_status

```json
{"action":"surge_shield_status"}
```

```json
{
  "success": true,
  "mode": "auto",
  "active": true,
  "reason": "ws_concurrent",
  "triggerReason": "ws_concurrent",
  "triggeredAt": 1800000000000,
  "shieldActiveUntil": 1800000300000,
  "retryAfterSec": 272,
  "snapshotTtlSec": 45,
  "manual": false,
  "adminWs": 2,
  "guestWs": 0,
  "connects10s": 0,
  "degradedRequests": 31,
  "isolateRequests10s": 47,
  "isolateDegradedRequests": 125
}
```

时间戳为 Unix 毫秒，间隔单位为秒。展示以 active 和 reason 为准。triggerReason、triggeredAt、shieldActiveUntil 可保留上一次触发的信息。永久静态没有到期时间，retryAfterSec 为快照周期。adminWs 包含已验证的管理员、App 和 API 连接。guestWs 不含探针。connects10s 是 DO 的游客建连计数。degradedRequests 统计本次 DO 唤醒后被关闭或拒绝的游客连接。isolateRequests10s 和 isolateDegradedRequests 仅反映当前 Worker 实例，不能相加当作全站请求总量。后台仅在可见时轮询。

### 临时覆盖 surge_shield_override

```json
{"action":"surge_shield_override","command":"force","minutes":15}
```

```json
{
  "success": true,
  "mode": "auto",
  "active": true,
  "reason": "manual",
  "triggerReason": "manual",
  "triggeredAt": 1800000000000,
  "shieldActiveUntil": 1800000900000,
  "retryAfterSec": 900,
  "snapshotTtlSec": 45,
  "manual": true,
  "adminWs": 2,
  "guestWs": 0,
  "connects10s": 0,
  "degradedRequests": 31,
  "isolateRequests10s": 0,
  "isolateDegradedRequests": 125
}
```

`minutes` 必须是 1–1440 的 JSON 整数，建议提供 15、30、60 分钟。force 不修改持久模式，off 也可强制保护。解除会清除全局和当前实例的熔断计时及窗口，不改变 always_static 的永久策略。错误码为 invalid_override 或 shield_unavailable。

```json
{"action":"surge_shield_override","command":"release"}
```

```json
{
  "success": true,
  "mode": "auto",
  "active": false,
  "reason": "",
  "triggerReason": "",
  "triggeredAt": 0,
  "shieldActiveUntil": 0,
  "retryAfterSec": 0,
  "snapshotTtlSec": 45,
  "manual": false,
  "adminWs": 2,
  "guestWs": 0,
  "connects10s": 0,
  "degradedRequests": 31,
  "isolateRequests10s": 0,
  "isolateDegradedRequests": 125
}
```

## 公开接口和实时恢复

管理员会话、X-App-Password 和有效的 API 凭据不计入游客峰值。认证标记由 Worker 生成，客户端不能自行声明。访客仍受私有站点、隐藏节点、Turnstile 和历史时间范围限制。App 和 API 实时连接不获得管理员专属 IP 字段。

- `GET /api/config`、`GET /api/servers`、`GET /api/server?id=...` 在静态态为原对象追加顶层 `shield`。列表和详情共享公开快照，不传实时回放，列表不扫描探测历史。仅冷启动、失效或到期时构建快照，使用缓存的站点与外观配置。已有设置缓存按自身 TTL 刷新。
- `GET /api/history/all?id=...&hours=1` 正常返回数组。保护期间返回下方对象，只有内存已知节点公开且历史仍热时返回缓存数组并设置 `shieldDegraded:false`，否则返回空数据。主题应显示“历史暂缓”，避免反复补查。
- `GET /api/ws` 握手暂停返回 HTTP 503，`Retry-After` 值与 `shield.retryAfterSec` 相同。已连接的游客先收到 JSON 文本帧再收到关闭码 **4008**。原有 4002 表示连接时长到期，保持原逻辑。

```json
{"data":[],"shieldDegraded":true,"shield":{"active":true,"mode":"auto","reason":"request_burst","snapshotTtlSec":45,"retryAfterSec":240}}
```

```json
{"error":"realtime_paused","shield":{"active":true,"mode":"always_static","reason":"always_static","snapshotTtlSec":45,"retryAfterSec":45}}
```

```json
{"type":"shield_mode","active":true,"mode":"auto","reason":"ws_connect_burst","snapshotTtlSec":45,"retryAfterSec":300}
```

1. 按站点维护状态。检测到 active、shield_mode、4008 或握手 503 后，取消该站点重连、心跳和旧回放，停止所有订阅组，保留最后观测结果。浏览器常将握手失败表现为 1006，重试前通过带原凭据的列表或详情请求检查 shield。
2. 每站点只运行一个定时器，按 snapshotTtlSec 低频刷新列表或详情，缺失时使用 45 秒。提示游客当前处于静态保护，登录后恢复实时。隐藏标签暂停拉取，卸载时取消定时器。网络错误不代表恢复。有效响应不再包含活动 shield 时重建订阅并补取详情历史。
3. 模式为 auto 时，Worker 仅统计游客 GET 的列表、详情、历史、WS、配置和 /theme。10 秒内严格超过阈值触发 request_burst，持续高峰每 30 秒至多通知 DO 一次。冷却到期且窗口计数低于阈值的 30% 才恢复。DO 并发、建连分别触发 ws_concurrent、ws_connect_burst。全局状态通过现有实时查询和 WS 握手传播。为了避免每个请求访问 DO，其他已经静态的实例可能要等本地计时结束才看到提前解除。
4. 主题打包前核对公开资源路径。面板允许 /、/admin、/favicon.ico、/robots.txt、/manifest.json、/manifest.webmanifest、/apple-touch-icon.png、/sw.js、/theme、/admin/api、/mcp、/install-agent.sh、/install-agent.ps1、/install.sh 和未封口的上报入口。允许前缀为 /api/、/assets/、/admin/assets/、/static/、/flags/、/os-icons/、/images/、/fonts/、/oauth/、/.well-known/oauth-、/.well-known/openid-、/mcp/、/cdn-cgi/。危险路径和非 WS 的 /api/ws 仍被拦截。静态资源可以绕过 Worker，独立上报域的静态隔离依靠 Edge 规则，保持默认资源优先路由。
