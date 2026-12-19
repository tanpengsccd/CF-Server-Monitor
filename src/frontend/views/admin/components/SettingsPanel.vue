<template>
  <div id="tab-settings" class="tab-content" :class="{ active: activeTab === 'settings' }">
    <div class="settings-grid" @input="dirty = true" @change="dirty = true">
      <div class="settings-section" data-setting-id="site" data-aliases="站点 site title appearance logo language" tabindex="-1" v-if="canEditSiteSettings">
        <div class="section-title"><span>▸</span> {{ trans.appearance }} 1</div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">{{ trans.siteTitle }}</label>
            <input type="text" v-model="settings.site_title" class="form-input" :placeholder="'Cloudflare Server Monitor'">
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.displayMode }}</label>
            <select v-model="settings.display_mode" class="form-select">
              <option value="bar">{{ trans.displayModeBar }}</option>
              <option value="ring">{{ trans.displayModeRing }}</option>
              <option value="table">{{ trans.displayModeTable }}</option>
            </select>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">{{ trans.defaultTheme }}</label>
            <select v-model="settings.preferred_theme" class="form-select">
              <option value="auto">{{ trans.themeAuto }}</option>
              <option value="dark">{{ trans.themeDark }}</option>
              <option value="light">{{ trans.themeLight }}</option>
            </select>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.defaultLanguage }}</label>
            <select v-model="settings.default_language" class="form-select">
              <option value="auto">{{ trans.languageAuto }}</option>
              <option v-for="language in languages" :key="language.code" :value="language.code">{{ language.nativeLabel }}</option>
            </select>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group ">
            <label class="form-label">
              {{ trans.bgImage }}
              <HelpTooltip :text="trans.remoteImageTip" />
            </label>
            <div class="flex" style="gap:8px;">
              <div class="input-clear-wrap">
                <input type="text" v-model="settings.custom_bg" class="form-input" placeholder="https://...">
                <button
                  v-if="settings.custom_bg"
                  type="button"
                  class="input-clear-btn"
                  @click="settings.custom_bg = ''"
                >×</button>
              </div>
              <div class="upload-btn-wrapper">
                <button class="btn btn-margin-0">📁 {{ trans.upload }}</button>
                <input type="file" accept="image/*" @change="$emit('upload-bg', $event)">
              </div>
            </div>
            <img v-if="settings.custom_bg" :src="settings.custom_bg" class="bg-preview">
          </div>

          <div class="form-group">
            <label class="form-label">
              {{ trans.mobileBgImage }}
              <HelpTooltip :text="trans.remoteImageTip" />
            </label>
            <div class="flex" style="gap:8px;">
              <div class="input-clear-wrap">
                <input type="text" v-model="settings.custom_bg_mobile" class="form-input" placeholder="https://...">
                <button
                  v-if="settings.custom_bg_mobile"
                  type="button"
                  class="input-clear-btn"
                  @click="settings.custom_bg_mobile = ''"
                >×</button>
              </div>
              <div class="upload-btn-wrapper">
                <button class="btn btn-margin-0">📁 {{ trans.upload }}</button>
                <input type="file" accept="image/*" @change="$emit('upload-bg-mobile', $event)">
              </div>
            </div>
            <img v-if="settings.custom_bg_mobile" :src="settings.custom_bg_mobile" class="bg-preview">
          </div>

          <div class="form-group">
            <label class="form-label">
              {{ trans.favicon }}
              <HelpTooltip :text="trans.remoteImageTip" />
            </label>
            <div class="flex" style="gap:8px;">
              <div class="input-clear-wrap">
                <input type="text" v-model="settings.favicon" class="form-input" placeholder="https://...">
                <button
                  v-if="settings.favicon"
                  type="button"
                  class="input-clear-btn"
                  @click="settings.favicon = ''"
                >×</button>
              </div>
              <div class="upload-btn-wrapper">
                <button class="btn btn-margin-0">📁 {{ trans.upload }}</button>
                <input type="file" accept="image/*,.ico" @change="$emit('upload-favicon', $event)">
              </div>
            </div>
            <img v-if="settings.favicon" :src="settings.favicon" class="bg-preview">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.cspStatic }}
              <HelpTooltip :text="trans.cspStaticTip" />
            </label>
            <input type="text" v-model="settings.csp_static" class="form-input" placeholder="https://unpkg.com,https://cdn.jsdelivr.net" @blur="validateCspField('csp_static')">
            <p v-if="cspErrors.csp_static" class="text-danger text-sm">{{ cspErrors.csp_static }}</p>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.cspApi }}
              <HelpTooltip :text="trans.cspApiTip" />
            </label>
            <input type="text" v-model="settings.csp_api" class="form-input" placeholder="https://api.example.com" @blur="validateCspField('csp_api')">
            <p v-if="cspErrors.csp_api" class="text-danger text-sm">{{ cspErrors.csp_api }}</p>
          </div>
        </div>
      </div>

      <div class="settings-section" data-setting-id="appearance" data-aliases="外观 theme css csp" tabindex="-1" v-if="canEditSiteSettings">
        <div class="section-title"><span>▸</span> {{ trans.appearance }} 2</div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.customHead }}
              <HelpTooltip :text="trans.cspWarning" />
            </label>
            <textarea v-model="settings.custom_head" class="form-textarea" rows="3" placeholder="<link rel='stylesheet' href='...'">
            </textarea>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.customScript }}</label>
            <textarea v-model="settings.custom_script" class="form-textarea" rows="3" placeholder="console.log('Hello');">
            </textarea>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.themeOptions }}
              <HelpTooltip :text="trans.themeOptionsTip" />
            </label>
            <textarea v-model="settings.theme_options" class="form-textarea" rows="5" placeholder='{"mikus":1}'></textarea>
          </div>
        </div>

      </div>

      <div class="settings-section" data-setting-id="report" data-aliases="上报 WSS HTTP timeout history 自动发现 auto discovery" tabindex="-1">
        <div class="section-title"><span>▸</span> {{ trans.displayOptions }}</div>

        <div class="form-row">
          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_is_public" v-model="settings.is_public">
            <label><b>{{ trans.publicAccess }}</b></label>
          </div>

          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_show_price" v-model="settings.show_price">
            <label>{{ trans.showPrice }}</label>
          </div>

          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_show_expire" v-model="settings.show_expire">
            <label>{{ trans.showExpire }}</label>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_wss_report_enabled" v-model="settings.wss_report_enabled">
            <label><b>{{ trans.wssReportEnabled }}</b></label>
            <HelpTooltip text="WSS 可减少 HTTP 请求。实际时长与活跃订阅、探针版本及休眠能力有关。" />
          </div>
          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_show_tf" v-model="settings.show_tf">
            <label>{{ trans.showTf }}</label>
          </div>
          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_show_three_net_details" v-model="settings.show_three_net_details">
            <label>{{ trans.showThreeNetDetails }}</label>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1 checkbox-item">
            <input type="checkbox" id="cfg_auto_discovery" v-model="settings.auto_discovery">
            <label><b>{{ trans.autoDiscovery }}</b></label>
            <HelpTooltip :text="trans.autoDiscoveryTip" />
          </div>
        </div>

        <fieldset class="report-policy">
          <legend>探针上报入口</legend>
          <label class="form-label">独立上报域名
            <input class="form-input" :class="{ 'secret-input-masked': !passwordVisible.reportEndpoint }" spellcheck="false" v-model="settings.agent_report_host" autocomplete="off" placeholder="ingest.example.com（留空使用面板域名）">
          </label>
          <label class="form-label">上报路径
            <input class="form-input" :class="{ 'secret-input-masked': !passwordVisible.reportEndpoint }" spellcheck="false" v-model="settings.agent_report_path" autocomplete="off" placeholder="/update（留空保留默认路径）">
          </label>
          <div class="form-row">
            <button class="btn btn-secondary" type="button" @click="settings.agent_report_path = generateReportPath()">随机生成高熵路径</button>
            <button class="btn btn-secondary" type="button" @click="$emit('toggle-password', 'reportEndpoint')">
              {{ passwordVisible.reportEndpoint ? '隐藏地址' : '显示地址' }}
            </button>
          </div>
          <label><input type="checkbox" v-model="settings.agent_report_host_block_web" true-value="true" false-value="false"> 独立域名仅开放上报入口</label>
          <label><input type="checkbox" v-model="settings.agent_report_host_only" true-value="true" false-value="false"> 仅允许从独立域名上报</label>
          <label><input type="checkbox" v-model="settings.agent_allow_legacy_update" true-value="true" false-value="false"> 允许旧路径 /update</label>
          <label><input type="checkbox" v-model="settings.agent_ws_require_handshake_auth" true-value="true" false-value="false"> 强制 WS 握手鉴权</label>
          <small>当前上游 Go 探针支持完整 URL，尚未发送 X-CFSM-Secret。确认所有 WS 探针升级前请保持握手鉴权关闭。</small>
          <ol>
            <li>保存独立域名和随机路径，保留旧路径与公开域名上报。策略存入 D1 并由各节点缓存（最长 120 秒），保存后等待约 2 分钟生效再绑定域名。</li>
            <li>配置 Cloudflare 代理 DNS 和 Workers Route，复用 *.example.com 通配符证书，避免 Custom Domain 单独签发证书时在 CT 日志公开主机名。验证根路径返回 404。</li>
            <li>复制新的安装命令，先迁移一台，再按原实例名逐台更新，核对最后上报时间与协议。</li>
            <li>全部正常后再限制域名、关闭旧路径。回滚时先恢复兼容开关，等待缓存刷新（约 2 分钟）后再切回旧地址。</li>
          </ol>
        </fieldset>

        <div class="fleet-tools">WSS 设置预览 · {{ effectiveMode }} · 单机“仅 HTTP”优先，关闭总开关保留主机偏好。已保存的模式与近 24 小时实测协议可在主机列表查看。</div>
        <div v-if="settings.wss_report_enabled" class="wss-schedule">
          <div class="wss-schedule-header">
            <div>
              <div class="form-label wss-schedule-title">
                {{ trans.wssReportHours }}
                <HelpTooltip :text="trans.wssReportHoursTip" />
              </div>
              <div class="wss-schedule-meta">
                {{ localTimezoneLabel }} · {{ wssReportHours.length }}/24 {{ trans.hoursSelected }} · {{ trans.agentWssMinVersion }} · {{ switchText }}
              </div>
            </div>
            <div class="wss-schedule-actions">
              <button type="button" class="btn btn-sm" @click="selectAllWssReportHours">{{ trans.selectAll }}</button>
              <button type="button" class="btn btn-sm" @click="clearWssReportHours">{{ trans.clear }}</button>
            </div>
          </div>
          <div class="wss-hour-grid" role="group" :aria-label="trans.wssReportHours">
            <label v-for="slot in slots" :key="slot.utc" class="wss-hour-option" :title="slot.label">
              <input
                type="checkbox"
                :checked="wssReportHours.includes(slot.utc)"
                @change="toggleWssReportHour(slot.utc, $event.target.checked)"
              >
              <span>{{ slot.local }}<br><small>UTC {{ slot.utc }}</small></span>
            </label>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.frontendWsTimeoutMinutes }}
              <HelpTooltip :text="trans.frontendWsTimeoutMinutesTip" />
            </label>
            <input
              v-model.number="settings.frontend_ws_timeout_minutes"
              type="number"
              min="0"
              :max="FRONTEND_WS_TIMEOUT_MINUTES_MAX"
              step="1"
              class="form-input"
            >
            <small>0 表示不按时长断开。隐藏页面自动暂停，返回时恢复连接。</small>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.longHistoryPoints }}
              <HelpTooltip :text="trans.longHistoryPointsTip" />
            </label>
            <select v-model="settings.long_history_points" class="form-select">
              <option v-for="option in longHistoryPointOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.notificationTimezone || 'Timezone' }}
              <HelpTooltip :text="trans.notificationTimezoneTip" />
            </label>
            <select v-model="selectedNotificationTimezone" class="form-select">
              <option v-for="timezone in commonNotificationTimezones" :key="timezone" :value="timezone">{{ timezone }}</option>
              <option :value="CUSTOM_NOTIFICATION_TIMEZONE_VALUE">{{ trans.custom || 'Custom' }}</option>
            </select>
            <input
              v-if="showCustomNotificationTimezone"
              type="text"
              v-model.trim="settings.notification_timezone"
              class="form-input mt-2"
              placeholder="Asia/Shanghai"
            >
          </div>
        </div>
      </div>

      <div class="settings-section" data-setting-id="notifications" data-aliases="告警 通知 Telegram webhook smtp alerts" tabindex="-1">
        <div id="notification-settings" tabindex="-1" class="section-title"><span>▸</span> {{ trans.notifications }}</div>
        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">{{ trans.offlineAlert }}</label>
            <select v-model="settings.tg_notify" class="form-select">
              <option v-for="option in offlineNotifyOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.expireReminder }}</label>
            <select v-model="selectedExpireReminder" class="form-select">
              <option v-for="option in expireReminderOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
              <option :value="CUSTOM_EXPIRE_REMINDER_VALUE">{{ trans.custom || 'Custom' }}</option>
            </select>
            <input
              v-if="showCustomExpireReminder"
              type="number"
              v-model.number="settings.expire_reminder"
              @focus="markCustomExpireReminder"
              class="form-input mt-2"
              min="1"
              :max="EXPIRE_REMINDER_DAYS_MAX"
              step="1"
              :placeholder="trans.expireReminderCustomPlaceholder || 'Days before expiration'"
            >
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.notificationChannel || 'Notification Channel' }}</label>
            <select v-model="notificationChannel" class="form-select">
              <option value="builtin">{{ trans.builtinNotification || 'Built-in' }}</option>
              <option value="smtp">{{ trans.smtpNotification || 'SMTP Email' }}</option>
              <option value="webhook">{{ trans.customWebhook || 'Custom Webhook' }}</option>
            </select>
          </div>
        </div>

        <div v-if="notificationChannel === 'builtin'" class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">{{ trans.telegramToken }}</label>
            <div class="password-input-wrapper">
              <input type="text" name="tg_bot_token" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model="settings.tg_bot_token" :class="['form-input', { 'secret-input-masked': !passwordVisible.tgBotToken }]" placeholder="Bot Token or Webhook URL">
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'tgBotToken')">
                {{ passwordVisible.tgBotToken ? '🙈' : '👁️' }}
              </button>
            </div>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.chatId }}</label>
            <div class="password-input-wrapper">
              <input type="text" name="tg_chat_id" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model="settings.tg_chat_id" :class="['form-input', { 'secret-input-masked': !passwordVisible.tgChatId }]" placeholder="Optional Chat ID">
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'tgChatId')">
                {{ passwordVisible.tgChatId ? '🙈' : '👁️' }}
              </button>
            </div>
          </div>
        </div>

        <div v-else-if="notificationChannel === 'smtp'" class="resource-alert-rule">
          <div class="resource-alert-rule-title">
            <span>{{ trans.smtpNotification || 'SMTP Email' }}</span>
            <HelpTooltip :text="trans.smtpTip || 'Sends plain-text email via cloudflare:sockets (25 port is blocked by Cloudflare Workers). QQ / 163 require an SMTP authorization code, not the login password.'" />
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">{{ trans.smtpHost || 'SMTP Host' }}</label>
              <input type="text" name="smtp_host" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model.trim="smtpConfig.host" @blur="validateSmtpField('host')" class="form-input" placeholder="smtp.example.com">
              <p v-if="smtpErrors.host" class="text-danger text-sm">{{ smtpErrors.host }}</p>
            </div>

            <div class="form-group flex-1">
              <label class="form-label">
                {{ trans.smtpPort || 'Port' }}
                <HelpTooltip :text="trans.smtpPortTip || 'Cloudflare Workers blocks port 25. Use 465 (implicit TLS) or 587 (STARTTLS).'" />
              </label>
              <input type="number" name="smtp_port" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model.trim="smtpConfig.port" @blur="validateSmtpField('port')" class="form-input" list="smtp-port-presets" placeholder="465">
              <datalist id="smtp-port-presets">
                <option v-for="port in smtpPortPresets" :key="port" :value="port"></option>
              </datalist>
              <p v-if="smtpErrors.port" class="text-danger text-sm">{{ smtpErrors.port }}</p>
            </div>

            <div class="form-group flex-1">
              <label class="form-label">{{ trans.smtpSecure || 'Encryption' }}</label>
              <select v-model="smtpConfig.secure" @change="validateSmtpField('port')" class="form-select">
                <option value="auto">{{ trans.smtpSecureAuto || 'Auto (by port)' }}</option>
                <option value="tls">{{ trans.smtpSecureTls || 'Implicit TLS (465)' }}</option>
                <option value="starttls">STARTTLS (587)</option>
              </select>
            </div>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">{{ trans.smtpUser || 'Username' }}</label>
              <input type="text" name="smtp_user" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model.trim="smtpConfig.username" @blur="validateSmtpField('username')" class="form-input" placeholder="you@example.com">
              <p v-if="smtpErrors.username" class="text-danger text-sm">{{ smtpErrors.username }}</p>
            </div>

            <div class="form-group flex-1">
              <label class="form-label">{{ trans.smtpPassword || 'Password' }}</label>
              <div class="password-input-wrapper">
                <input type="text" name="smtp_password" autocomplete="new-password" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model="smtpConfig.password" @blur="validateSmtpField('password')" :class="['form-input', { 'secret-input-masked': !passwordVisible.smtpPassword }]" placeholder="SMTP password / app password">
                <button type="button" class="password-toggle" @click="$emit('toggle-password', 'smtpPassword')">
                  {{ passwordVisible.smtpPassword ? '🙈' : '👁️' }}
                </button>
              </div>
              <p v-if="smtpErrors.password" class="text-danger text-sm">{{ smtpErrors.password }}</p>
            </div>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">{{ trans.smtpFrom || 'From' }}</label>
              <input type="text" name="smtp_from" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model.trim="smtpConfig.from" @blur="validateSmtpField('from')" class="form-input" placeholder="optional, defaults to username">
              <p v-if="smtpErrors.from" class="text-danger text-sm">{{ smtpErrors.from }}</p>
            </div>

            <div class="form-group flex-1">
              <label class="form-label">{{ trans.smtpTo || 'Recipients' }}</label>
              <input type="text" name="smtp_to" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model.trim="smtpConfig.to" @blur="validateSmtpField('to')" class="form-input" placeholder="a@example.com,b@example.com">
              <p v-if="smtpErrors.to" class="text-danger text-sm">{{ smtpErrors.to }}</p>
            </div>
          </div>
        </div>

        <div v-else class="resource-alert-rule">
          <div class="resource-alert-rule-title">
            <span>{{ trans.customWebhook || 'Custom Webhook' }}</span>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">{{ trans.webhookUrl || 'Webhook URL' }}</label>
              <div class="password-input-wrapper">
                <input
                  type="text"
                  name="notification_webhook_url"
                  autocomplete="off"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-bwignore="true"
                  data-form-type="other"
                  v-model="settings.notification_webhook_url"
                  :class="['form-input', { 'secret-input-masked': !passwordVisible.notificationWebhookUrl }]"
                  placeholder="https://example.com/webhook"
                >
                <button type="button" class="password-toggle" @click="$emit('toggle-password', 'notificationWebhookUrl')">
                  {{ passwordVisible.notificationWebhookUrl ? '🙈' : '👁️' }}
                </button>
              </div>
            </div>

            <div class="form-group flex-1">
              <label class="form-label">{{ trans.webhookMethod || 'Method' }}</label>
              <select v-model="settings.notification_webhook_method" class="form-select">
                <option value="POST">POST</option>
                <option value="GET">GET</option>
              </select>
            </div>

            <div v-if="settings.notification_webhook_method !== 'GET'" class="form-group flex-1">
              <label class="form-label">{{ trans.webhookFormat || 'Body Format' }}</label>
              <select v-model="settings.notification_webhook_format" class="form-select">
                <option value="json">JSON</option>
                <option value="form">x-www-form-urlencoded</option>
                <option value="text">Text</option>
              </select>
            </div>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">{{ trans.webhookHeaders || 'Headers' }}</label>
              <textarea
                v-model="settings.notification_webhook_headers"
                class="form-textarea"
                rows="4"
                placeholder='{"Authorization":"Bearer your-token"}'
              ></textarea>
            </div>

            <div class="form-group flex-1">
              <label class="form-label">
                {{ settings.notification_webhook_method === 'GET' ? (trans.webhookParams || 'Query Params') : (trans.webhookBody || 'Body') }}
              </label>
              <textarea
                v-model="settings.notification_webhook_body"
                class="form-textarea"
                rows="6"
                placeholder='{"title":"{{emoji}} {{event}}","content":"{{notification}}"}'
              ></textarea>
            </div>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.notificationLanguage }}
              <HelpTooltip :text="trans.notificationLanguageTip" />
            </label>
            <select v-model="settings.notification_language" class="form-select">
              <option v-for="language in notificationLanguages" :key="language.code" :value="language.code">{{ language.nativeLabel }}</option>
            </select>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.expireNotificationTime || 'Expiration Notification Time' }}
              <HelpTooltip :text="trans.expireNotificationTimeTip || 'Check expiration and send reminders daily at this hour in the notification timezone. Use 0-23.'" />
            </label>
            <select v-model="settings.expire_notification_time" class="form-select">
              <option v-for="hour in expireNotificationHourOptions" :key="hour" :value="hour">{{ hour }}</option>
            </select>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.trafficAlertThreshold }} (%)
              <HelpTooltip :text="trans.trafficAlertThresholdTip" />
            </label>
            <input type="number" v-model.number="settings.traffic_alert_threshold" class="form-input" min="0" max="100" step="1" placeholder="0">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">{{ trans.notificationTemplate || 'Notification Template' }}</label>
            <textarea
              v-model="settings.notification_template"
              class="form-textarea"
              rows="5"
              placeholder="{{emoji}}【CF Server Monitor】{{event}}\n\n{{message}}\n\n{{time}}"
            ></textarea>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <small>将使用当前草稿向真实目标发送通知。先核对脱敏目标，再确认发送。</small>
            <button type="button" @click="$emit('send-test-notification')" class="btn btn-primary" :disabled="testNotificationLoading">预览并测试通知</button>
          </div>
        </div>

        <div class="resource-alert-header">
          <button
            type="button"
            class="resource-alert-toggle"
            :aria-expanded="resourceAlertExpanded"
            @click="toggleResourceAlertExpanded"
          >
            <span class="resource-alert-caret" :class="{ expanded: resourceAlertExpanded }">▸</span>
            <span class="section-subtitle">{{ trans.resourceAlert }}</span>
            <span class="resource-alert-count">[{{ resourceAlertRules.length }}]</span>
            <span class="resource-alert-toggle-text">{{ resourceAlertToggleText }}</span>
          </button>
          <HelpTooltip :text="trans.resourceAlertTip" />
          <button type="button" class="btn btn-primary btn-sm" @click="addResourceAlertRule">+ {{ trans.resourceAlertAddRule }}</button>
        </div>

        <div v-if="resourceAlertExpanded" class="resource-alert-body">
          <div v-if="resourceAlertRules.length === 0" class="resource-alert-empty text-muted text-sm">
            {{ trans.resourceAlertEmpty }}
          </div>

          <div v-for="(rule, index) in resourceAlertRules" :key="rule.id || index" class="resource-alert-rule">
            <div class="resource-alert-rule-title">
              <span>{{ trans.resourceAlertRule }} #{{ index + 1 }}</span>
              <button type="button" class="btn btn-red btn-sm" @click="removeResourceAlertRule(index)">{{ trans.delete }}</button>
            </div>

            <div class="form-row">
              <div class="form-group flex-1">
                <label class="form-label">{{ trans.resourceAlertRuleName }}</label>
                <input
                  :ref="el => setResourceAlertRuleNameInput(rule.id, el)"
                  type="text"
                  v-model="rule.name"
                  class="form-input"
                  :placeholder="trans.resourceAlertRuleNamePlaceholder"
                >
              </div>

              <div class="form-group flex-1">
                <label class="form-label">{{ trans.resourceAlertMetric }}</label>
                <select :value="rule.metric" class="form-select" @change="onResourceAlertMetricChange(rule, $event)">
                  <option v-for="option in resourceAlertMetricOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                </select>
              </div>

              <div class="form-group flex-1">
                <label class="form-label">{{ trans.resourceAlertThreshold }}</label>
                <input type="number" min="0" :max="resourceAlertThresholdMax(rule.metric)" step="1" v-model="rule.threshold" class="form-input" :placeholder="resourceAlertThresholdPlaceholder(rule.metric)">
              </div>
            </div>

            <div class="form-row">
              <div class="form-group flex-1">
                <label class="form-label">{{ trans.resourceAlertServers }}</label>
                <details class="resource-alert-server-dropdown">
                  <summary class="form-select resource-alert-server-summary">
                    {{ resourceAlertServerSelectLabel(rule) }}
                  </summary>
                  <div class="resource-alert-server-menu">
                    <label v-for="server in resourceAlertServerOptions" :key="server.id" class="resource-alert-server-option">
                      <input
                        type="checkbox"
                        :checked="resourceAlertRuleHasServer(rule, server.id)"
                        :disabled="isLastResourceAlertRuleServer(rule, server.id)"
                        @change="toggleResourceAlertRuleServer(rule, server.id, $event.target.checked)"
                      >
                      <span>{{ server.name }}</span>
                    </label>
                  </div>
                </details>
              </div>

              <div class="form-group flex-1">
                <label class="form-label">{{ trans.resourceAlertInterval }}</label>
                <select v-model="rule.intervalMinutes" class="form-select">
                  <option v-for="option in resourceAlertIntervalOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                </select>
              </div>

              <div class="form-group flex-1">
                <label class="form-label">{{ trans.resourceAlertMode }}</label>
                <select v-model="rule.mode" class="form-select">
                  <option value="average">{{ trans.resourceAlertModeAverage }}</option>
                  <option value="continuous">{{ trans.resourceAlertModeContinuous }}</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="settings-section" data-setting-id="security" data-aliases="安全 security password jwt" tabindex="-1">
        <div class="section-title"><span>▸</span> {{ trans.securitySettings }}</div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.jwtSecret }}
              <HelpTooltip :text="trans.jwtSecretTip" />
            </label>
            <div class="password-input-wrapper">
              <input type="text" name="jwt_secret" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model="settings.jwt_secret" :class="['form-input', { 'secret-input-masked': !passwordVisible.jwtSecret }]" placeholder="••••••••••••••••••••••••••••••••">
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'jwtSecret')">
                {{ passwordVisible.jwtSecret ? '🙈' : '👁️' }}
              </button>
            </div>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.customUserAgent }}
              <HelpTooltip>
                <span class="help-tooltip-text">{{ trans.customUserAgentTip }}</span>
                <a class="help-tooltip-link" :href="CUSTOM_USER_AGENT_DOC_URL" target="_blank" rel="noopener noreferrer">{{ trans.customUserAgentDocs }}</a>
              </HelpTooltip>
            </label>
            <div class="password-input-wrapper">
              <input
                v-model.trim="settings.ua"
                type="text"
                name="ua"
                autocomplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                maxlength="100"
                :class="['form-input', { 'secret-input-masked': !passwordVisible.ua, 'input-invalid': userAgentInvalid }]"
                placeholder="cfsm"
              >
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'ua')">
                {{ passwordVisible.ua ? '🙈' : '👁️' }}
              </button>
            </div>
            <p v-if="userAgentInvalid" class="text-red text-sm mt-1">{{ trans.customUserAgentInvalid }}</p>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">
              {{ trans.appPassword }}
              <HelpTooltip :text="trans.appPasswordTip" />
            </label>
            <div class="password-input-wrapper">
              <input
                v-model.trim="settings.app_password"
                type="text"
                name="app_password"
                autocomplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                :class="['form-input', { 'secret-input-masked': !passwordVisible.appPassword, 'input-invalid': appPasswordInvalid }]"
                :placeholder="trans.appPasswordPlaceholder"
              >
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'appPassword')">
                {{ passwordVisible.appPassword ? '🙈' : '👁️' }}
              </button>
            </div>
            <p v-if="appPasswordInvalid" class="text-red text-sm mt-1">{{ trans.appPasswordInvalid }}</p>
          </div>
        </div>

      </div>

      <SecuritySection :settings="settings" :site="selectedApiIndex" :visible="activeTab === 'settings'" :dirty="dirty || saving" />

      <div class="settings-section" data-setting-id="usage" data-aliases="用量 账号 Cloudflare analytics Turnstile" tabindex="-1">
        <div class="section-title"><span>▸</span> {{ trans.cloudflareSettings }}</div>
        <p class="text-sm">用量统计需要账号分析读取权限，涵盖整个账号，按 UTC 零点结算。DDNS 另需区域读取与 DNS 编辑权限，可使用独立 Token。</p>

        <div class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">Cloudflare Account ID</label>
            <input type="text" name="cloudflare_account_id" autocomplete="off" v-model="settings.cloudflare_account_id" class="form-input" :placeholder="trans.cloudflareAccountIdPlaceholder">
          </div>

          <div class="form-group flex-1">
            <label class="form-label">
              Cloudflare API Token
              <HelpTooltip :text="trans.cloudflareTokenTip" />
            </label>
            <div class="password-input-wrapper">
              <input type="text" name="cloudflare_token" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model="settings.cloudflare_token" :class="['form-input', { 'secret-input-masked': !passwordVisible.cloudflareToken }]" :placeholder="trans.cloudflareTokenPlaceholder">
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'cloudflareToken')">
                {{ passwordVisible.cloudflareToken ? '🙈' : '👁️' }}
              </button>
            </div>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group  flex-1">
            <p v-if="usageError" role="alert" class="text-red">{{ usageError }}</p>
            <button type="button" @click="$emit('query-d1-usage')" class="btn btn-primary btn-lg" :disabled="d1UsageLoading">{{ d1UsageLoading ? '⏳' : '🔍' }} {{ trans.queryD1Quota }}</button>
          </div>
        </div>

        <div class="turnstile-subsection" style="margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border-color, #333);">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 10px;">
            <strong style="font-size: 0.95em;">🛡️ {{ trans.turnstileSectionTitle }}</strong>
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <a
                :href="turnstileDashboardUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-sm"
                style="text-decoration: none;"
              >↗ {{ trans.turnstileConsoleBtn }}</a>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                :disabled="turnstileAutoSetupLoading || !canAutoSetupTurnstile"
                :title="!canAutoSetupTurnstile ? trans.turnstileNeedCfCredsTip : ''"
                @click="autoSetupTurnstile"
              >{{ turnstileAutoSetupLoading ? '⏳' : '✨' }} {{ turnstileAutoSetupLoading ? trans.turnstileSettingUp : trans.turnstileAutoSetupBtn }}</button>
            </div>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">{{ trans.turnstileDomainLabel }}</label>
              <input
                type="text"
                v-model.trim="turnstileAutoDomain"
                autocomplete="off"
                class="form-input"
                placeholder="monitor.example.com"
              >
            </div>
            <div class="form-group flex-1">
              <label class="form-label">
                {{ trans.turnstileModeLabel }}
                <HelpTooltip :text="trans.turnstileModeTip" />
              </label>
              <select v-model="turnstileAutoMode" class="form-select">
                <option value="managed">{{ trans.turnstileModeManaged }}</option>
                <option value="non-interactive">{{ trans.turnstileModeNonInteractive }}</option>
                <option value="invisible">{{ trans.turnstileModeInvisible }}</option>
              </select>
              <small style="display: block; margin-top: 4px; opacity: 0.78; line-height: 1.45;">{{ turnstileModeDesc }}</small>
            </div>
          </div>

          <p
            v-if="turnstileSetupNotice"
            role="status"
            style="margin: 0 0 12px; padding: 8px 12px; border-radius: 6px; font-size: 0.86em; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;"
            :style="turnstileSetupNotice.ok
              ? 'background: rgba(16, 185, 129, 0.12); border: 1px solid rgba(16, 185, 129, 0.35); color: #10b981;'
              : 'background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.35); color: #f87171;'"
          >
            <span>{{ turnstileSetupNotice.text }}</span>
            <a
              v-if="turnstileSetupNotice.needPermission"
              :href="cfTokenTemplateUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn-sm"
              style="text-decoration: none;"
            >↗ {{ trans.turnstileFixTokenBtn }}</a>
          </p>

          <div class="form-row">
            <div class="form-group flex-1">
              <label class="form-label">
                {{ trans.turnstileSiteKey }}
                <HelpTooltip :text="trans.turnstileTip" />
              </label>
              <input type="text" name="turnstile_site_key" autocomplete="off" v-model="settings.turnstile_site_key" class="form-input" :placeholder="trans.turnstileSiteKeyPlaceholder">
            </div>

            <div class="form-group flex-1">
              <label class="form-label">{{ trans.turnstileSecretKey }}</label>
              <div class="password-input-wrapper">
                <input type="text" name="turnstile_secret_key" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" v-model="settings.turnstile_secret_key" :class="['form-input', { 'secret-input-masked': !passwordVisible.turnstileSecret }]" :placeholder="trans.turnstileSecretKeyPlaceholder">
                <button type="button" class="password-toggle" @click="$emit('toggle-password', 'turnstileSecret')">
                  {{ passwordVisible.turnstileSecret ? '🙈' : '👁️' }}
                </button>
              </div>
            </div>
          </div>

          <div class="form-row">
            <div class="form-group flex-1">
              <div class="checkbox-item">
                <input type="checkbox" id="cfg_turnstile_login_enabled" v-model="settings.turnstile_login_enabled">
                <label for="cfg_turnstile_login_enabled"><b>{{ trans.enableTurnstileLogin }}</b></label>
                <HelpTooltip :text="trans.turnstileLoginTip" />
              </div>
            </div>
            <div class="form-group flex-1">
              <div class="checkbox-item">
                <input type="checkbox" id="cfg_turnstile_enabled" v-model="settings.turnstile_enabled">
                <label for="cfg_turnstile_enabled">{{ trans.enableTurnstile }}</label>
              </div>
            </div>
          </div>
        </div>

      </div>

      <details class="settings-section" data-setting-id="dns" data-aliases="DDNS 区域 A AAAA zone" tabindex="-1" ref="dns" @toggle="dnsOpen = $event.target.open">
        <summary>DNS · 动态域名与双栈同步</summary>
        <p>设置区域与授权后启用对应主机。纯 WSS 自动同步取决于服务端版本，请核对最近同步时间。</p>
      <CloudflareDdnsSection v-if="dnsOpen"
        :trans="trans"
        :settings="settings"
        :password-visible="passwordVisible"
        :api-index="selectedApiIndex"
        :active="activeTab === 'settings'"
        @toggle-password="$emit('toggle-password', $event)"
      />
      </details>

      <div class="settings-section" data-setting-id="login" data-aliases="登录 管理员 密码 login password" tabindex="-1">
        <div class="section-title"><span>▸</span> {{ trans.adminLoginSettings }}</div>

        <div class="form-group">
          <label class="form-label">{{ trans.username }}</label>
          <input
            type="text"
            name="settings_admin_user"
            autocomplete="off"
            data-lpignore="true"
            data-1p-ignore="true"
            data-bwignore="true"
            data-form-type="other"
            v-model="settings.username"
            class="form-input"
            placeholder="admin"
          >
        </div>

        <div class="inline-help-action mb-3">
          <button type="button" class="btn btn-sm" @click="$emit('toggle-admin-password-change')">
            {{ changeAdminPassword ? trans.cancelPasswordChange : trans.changePassword }}
          </button>
          <HelpTooltip :text="trans.apiSecretTip" />
        </div>

        <div v-if="changeAdminPassword" class="form-row">
          <div class="form-group flex-1">
            <label class="form-label">{{ trans.password }}</label>
            <div class="password-input-wrapper">
              <input
                :type="passwordVisible.password ? 'text' : 'password'"
                name="settings_admin_passphrase"
                autocomplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                v-model="settings.password"
                class="form-input"
                :placeholder="settings.password_configured ? '••••••••' : ''"
              >
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'password')">
                {{ passwordVisible.password ? '🙈' : '👁️' }}
              </button>
            </div>
          </div>

          <div class="form-group flex-1">
            <label class="form-label">{{ trans.confirmPassword }}</label>
            <div class="password-input-wrapper">
              <input
                :type="passwordVisible.confirmPassword ? 'text' : 'password'"
                name="settings_admin_passphrase_confirm"
                autocomplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                v-model="settings.confirm_password"
                class="form-input"
                :placeholder="settings.password_configured ? '••••••••' : ''"
              >
              <button type="button" class="password-toggle" @click="$emit('toggle-password', 'confirmPassword')">
                {{ passwordVisible.confirmPassword ? '🙈' : '👁️' }}
              </button>
            </div>
          </div>
        </div>

      </div>

      <PasskeyManager :trans="trans" :api-index="selectedApiIndex" :active="activeTab === 'settings'" :available="passkeyAvailable" />

      <div class="settings-section" data-setting-id="ping" data-aliases="探测 ping latency" tabindex="-1">
        <div class="section-title" style="display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;">
          <span><span>▸</span> {{ trans.pingNodes }}</span>
          <a
            href="https://www.zstaticcdn.com/"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-sm"
            :title="trans.pingNodesLookupTip"
            style="text-decoration: none;"
          >🌐 {{ trans.pingNodesLookupBtn }} ↗</a>
        </div>

        <div class="ping-node-grid">
          <div class="ping-node-item">
            <div class="ping-node-fields"><input type="text" v-model.trim="settings.custom_ct_name" class="form-input ping-node-name"><span class="ping-node-arrow">→</span>
            <input type="text" v-model.trim="settings.custom_ct" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_ct }]" placeholder="gd-ct-dualstack.ip.zstaticcdn.com">
            </div><p v-if="pingNodeErrors.custom_ct" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_ct }}</p>
          </div>

          <div class="ping-node-item">
            <div class="ping-node-fields"><input type="text" v-model.trim="settings.custom_cu_name" class="form-input ping-node-name"><span class="ping-node-arrow">→</span>
            <input type="text" v-model.trim="settings.custom_cu" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_cu }]" placeholder="gd-cu-dualstack.ip.zstaticcdn.com">
            </div><p v-if="pingNodeErrors.custom_cu" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_cu }}</p>
          </div>
        </div>
        <div class="ping-node-grid">
          <div class="ping-node-item">
            <div class="ping-node-fields"><input type="text" v-model.trim="settings.custom_cm_name" class="form-input ping-node-name"><span class="ping-node-arrow">→</span>
            <input type="text" v-model.trim="settings.custom_cm" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_cm }]" placeholder="gd-cm-dualstack.ip.zstaticcdn.com">
            </div><p v-if="pingNodeErrors.custom_cm" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_cm }}</p>
          </div>

          <div class="ping-node-item">
            <div class="ping-node-fields"><input type="text" v-model.trim="settings.custom_bd_name" class="form-input ping-node-name"><span class="ping-node-arrow">→</span>
            <input type="text" v-model.trim="settings.custom_bd" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_bd }]" placeholder="ip.zstaticcdn.com">
            </div><p v-if="pingNodeErrors.custom_bd" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_bd }}</p>
          </div>
        </div>
        <div class="ping-node-grid">
          <div v-for="field in ['node_1', 'node_2']" :key="field" class="ping-node-item">
            <div class="ping-node-fields"><input type="text" v-model.trim="settings[`${field}_name`]" class="form-input ping-node-name"><span class="ping-node-arrow">→</span><input type="text" v-model.trim="settings[field]" :class="['form-input', { 'input-invalid': pingNodeErrors[field] }]" placeholder="host[:port] / [IPv6]:port"></div>
            <p v-if="pingNodeErrors[field]" class="text-red text-sm mt-1">{{ pingNodeErrors[field] }}</p>
          </div>
        </div>
        <div class="ping-node-grid">
          <div v-for="field in ['node_3', 'node_4']" :key="field" class="ping-node-item">
            <div class="ping-node-fields"><input type="text" v-model.trim="settings[`${field}_name`]" class="form-input ping-node-name"><span class="ping-node-arrow">→</span><input type="text" v-model.trim="settings[field]" :class="['form-input', { 'input-invalid': pingNodeErrors[field] }]" placeholder="host[:port] / [IPv6]:port"></div>
            <p v-if="pingNodeErrors[field]" class="text-red text-sm mt-1">{{ pingNodeErrors[field] }}</p>
          </div>
        </div>
      </div>
    </div>

    <div class="settings-save-bar">
      <strong v-if="dirty" role="status">有未保存的更改</strong>
      <span v-else class="settings-save-hint">{{ trans.saveHint }}</span>
      <button @click="$emit('save-settings')" class="btn btn-primary btn-lg" :disabled="saving || hasPingNodeErrors || userAgentInvalid || appPasswordInvalid">{{ saving ? '⏳' : '💾' }} {{ saving ? trans.saving : trans.saveConfig }}</button>
    </div>
  </div>
</template>

<script setup>
import { generateReportPath } from '../../../../shared/agentReport.js'
import { nextSwitch } from '../../../utils/onboarding.js'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import HelpTooltip from '../../../components/HelpTooltip.vue'
import PasskeyManager from './PasskeyManager.vue'
import SecuritySection from './SecuritySection.vue'
import CloudflareDdnsSection from './CloudflareDdnsSection.vue'
import { http } from '../../../utils/http.js'
import { FRONTEND_WS_TIMEOUT_MINUTES_MAX, HISTORY } from '../../../utils/constants.js'
import { PING_NODE_FIELDS, validatePingNode } from '../../../utils/pingNode.js'
import { LANGUAGES, LANGUAGE_MAP } from '../../../locales'
import { NOTIFICATION_LANGUAGE_CODES } from '../../../../shared/languages.js'

const languages = LANGUAGES

// 自定义 UA 与 Cloudflare 放行规则的说明见 README「安全建议」章节。
const CUSTOM_USER_AGENT_DOC_URL = 'https://github.com/huilang-me/CF-Server-Monitor#cloudflare-安全规则拦截'

// 通知语言只支持后端已有文案的语种；选项固定显示各语言原生名称，不随界面语言翻译。
const notificationLanguages = NOTIFICATION_LANGUAGE_CODES
  .map((code) => LANGUAGE_MAP[code])
  .filter(Boolean)

const props = defineProps({
  selectedApiIndex: { type: Number, default: 0 },
  passkeyAvailable: { type: Boolean, default: false },
  trans: { type: Object, required: true },
  settings: { type: Object, required: true },
  servers: { type: Array, default: () => [] },
  passwordVisible: { type: Object, required: true },
  activeTab: { type: String, default: 'settings' },
  selectedApiBase: { type: String, default: '' },
  currentOrigin: { type: String, default: '' },
  saving: { type: Boolean, default: false },
  changeAdminPassword: { type: Boolean, default: false },
  usageError: String,
  testNotificationLoading: { type: Boolean, default: false },
  d1UsageLoading: { type: Boolean, default: false }
})

const emit = defineEmits([
  'toggle-password', 'toggle-admin-password-change',
  'save-settings', 'upload-bg', 'upload-bg-mobile', 'upload-favicon',
  'send-test-notification', 'query-d1-usage',
  'alert-message'
])

const turnstileAutoSetupLoading = ref(false)
const turnstileSetupNotice = ref(null)
const turnstileAutoDomain = ref(typeof window !== 'undefined' ? String(window.location?.hostname || '').trim() : '')
const turnstileAutoMode = ref('managed')

const turnstileModeDesc = computed(() => {
  if (turnstileAutoMode.value === 'non-interactive') return props.trans.turnstileModeNonInteractiveDesc
  if (turnstileAutoMode.value === 'invisible') return props.trans.turnstileModeInvisibleDesc
  return props.trans.turnstileModeManagedDesc
})

const canAutoSetupTurnstile = computed(() =>
  Boolean(String(props.settings.cloudflare_account_id || '').trim() && String(props.settings.cloudflare_token || '').trim())
)

const turnstileDashboardUrl = computed(() => {
  const acct = String(props.settings.cloudflare_account_id || '').trim()
  return /^[a-f0-9]{32}$/i.test(acct)
    ? `https://dash.cloudflare.com/${acct}/turnstile`
    : 'https://dash.cloudflare.com/?to=/:account/turnstile'
})

const cfTokenTemplateUrl = computed(() => {
  const acct = String(props.settings.cloudflare_account_id || '').trim()
  const params = new URLSearchParams({
    permissionGroupKeys: JSON.stringify([
      { key: 'zone', type: 'read' },
      { key: 'dns', type: 'edit' },
      { key: 'account_analytics', type: 'read' },
      { key: 'challenge_widgets', type: 'edit' }
    ]),
    accountId: /^[a-f0-9]{32}$/i.test(acct) ? acct : '*',
    zoneId: 'all',
    name: 'CFSM'
  })
  return `https://dash.cloudflare.com/profile/api-tokens?${params.toString()}`
})

const autoSetupTurnstile = async () => {
  if (turnstileAutoSetupLoading.value || !canAutoSetupTurnstile.value) return
  turnstileAutoSetupLoading.value = true
  turnstileSetupNotice.value = null
  try {
    const res = await http.postByIndex('/admin/api', {
      action: 'turnstile_auto_setup',
      cloudflare_account_id: String(props.settings.cloudflare_account_id || '').trim(),
      cloudflare_token: String(props.settings.cloudflare_token || '').trim(),
      domains: turnstileAutoDomain.value.trim(),
      mode: turnstileAutoMode.value
    }, props.selectedApiIndex, { autoRedirect: false })

    if (res.error || !res.data?.sitekey || !res.data?.secret) {
      const isPermErr = res.code === 'turnstile_permission_denied' || res.error === 'turnstilePermissionDenied'
      turnstileSetupNotice.value = {
        ok: false,
        needPermission: isPermErr,
        text: isPermErr
          ? props.trans.turnstilePermissionDenied
          : (props.trans[res.error] || res.message || res.error || props.trans.turnstileAutoSetupFailed)
      }
      return
    }

    props.settings.turnstile_site_key = res.data.sitekey
    props.settings.turnstile_secret_key = res.data.secret
    if (!props.settings.turnstile_enabled && !props.settings.turnstile_login_enabled) {
      props.settings.turnstile_login_enabled = true
    }
    const domainsLabel = Array.isArray(res.data.widget?.domains) ? res.data.widget.domains.join(', ') : ''
    const verb = res.data.action === 'reused' ? props.trans.turnstileReusedSuccess : props.trans.turnstileCreatedSuccess
    turnstileSetupNotice.value = {
      ok: true,
      needPermission: false,
      text: `${verb}${domainsLabel ? ` (${domainsLabel})` : ''} · ${props.trans.turnstileSaveHint}`
    }
  } finally {
    turnstileAutoSetupLoading.value = false
  }
}

const isLocalHostname = (value) => {
  try {
    const raw = String(value || '').trim()
    if (!raw) return false
    const hostname = new URL(raw.includes('://') ? raw : `http://${raw}`).hostname.toLowerCase()
    return hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname === '::1' ||
      hostname === '[::1]'
  } catch (_) {
    return false
  }
}

// 站点级设置只允许在当前 API 对应的站点编辑；本地开发时也放行，便于连远端 API 调试。
const canEditSiteSettings = computed(() =>
  props.currentOrigin === props.selectedApiBase ||
  isLocalHostname(props.currentOrigin) ||
  isLocalHostname(props.selectedApiBase)
)

const commonNotificationTimezones = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles'
]
const EXPIRE_REMINDER_DAYS_MAX = 365
const CUSTOM_EXPIRE_REMINDER_VALUE = '__custom__'
const CUSTOM_NOTIFICATION_TIMEZONE_VALUE = '__custom__'
const manualCustomExpireReminder = ref(false)
const manualCustomNotificationTimezone = ref(false)
const isCommonNotificationTimezone = (value) => commonNotificationTimezones.includes(String(value || '').trim())

const isPresetExpireReminder = (value) => {
  const reminder = String(value ?? '').trim()
  return reminder === '0' || (Number.isInteger(Number(reminder)) && Number(reminder) >= 1 && Number(reminder) <= 7)
}

const selectedExpireReminder = computed({
  get: () => {
    const currentReminder = String(props.settings.expire_reminder ?? '').trim()
    if (manualCustomExpireReminder.value || !isPresetExpireReminder(currentReminder)) {
      return CUSTOM_EXPIRE_REMINDER_VALUE
    }
    return currentReminder || '0'
  },
  set: (value) => {
    if (value === CUSTOM_EXPIRE_REMINDER_VALUE) {
      manualCustomExpireReminder.value = true
      const currentReminder = Number(props.settings.expire_reminder)
      if (!Number.isInteger(currentReminder) || currentReminder < 1 || currentReminder > EXPIRE_REMINDER_DAYS_MAX) {
        props.settings.expire_reminder = '8'
      }
      return
    }
    manualCustomExpireReminder.value = false
    props.settings.expire_reminder = value
  }
})

const showCustomExpireReminder = computed(() => selectedExpireReminder.value === CUSTOM_EXPIRE_REMINDER_VALUE)

const markCustomExpireReminder = () => {
  manualCustomExpireReminder.value = true
}

// Reset the local custom-mode flag only when switching to a different settings
// object. Changes made while typing must not collapse the input after the
// first digit (for example, typing "12" briefly produces "1").
watch(
  () => props.settings,
  () => {
    manualCustomExpireReminder.value = false
  }
)

const selectedNotificationTimezone = computed({
  get: () => {
    const currentTimezone = String(props.settings.notification_timezone || '').trim()
    if (manualCustomNotificationTimezone.value || (currentTimezone && !isCommonNotificationTimezone(currentTimezone))) {
      return CUSTOM_NOTIFICATION_TIMEZONE_VALUE
    }
    return currentTimezone || 'UTC'
  },
  set: (value) => {
    if (value === CUSTOM_NOTIFICATION_TIMEZONE_VALUE) {
      manualCustomNotificationTimezone.value = true
      return
    }
    manualCustomNotificationTimezone.value = false
    props.settings.notification_timezone = value
  }
})

const showCustomNotificationTimezone = computed(() => selectedNotificationTimezone.value === CUSTOM_NOTIFICATION_TIMEZONE_VALUE)

watch(
  () => props.settings.notification_timezone,
  (value) => {
    if (!String(value || '').trim() || isCommonNotificationTimezone(value)) {
      manualCustomNotificationTimezone.value = false
    }
  }
)

const expireNotificationHourOptions = Array.from({ length: 24 }, (_, hour) => String(hour))

const cspErrors = reactive({
  csp_static: '',
  csp_api: ''
})

const offlineNotifyOptions = computed(() => [
  { value: '0', label: `${props.trans.disabled}` },
  ...[5, 6, 7, 8, 9, 10, 15, 20, 30].map(minutes => {
    const label = props.trans.notifyOfflineMinutes
      ? props.trans.notifyOfflineMinutes.replace('{minutes}', minutes)
      : `${minutes} min`

    return {
      value: String(minutes),
      label: `${label}`
    }
  })
])

const expireReminderOptions = computed(() => [
  { value: '0', label: `${props.trans.disabled}` },
  ...Array.from({ length: 7 }, (_, index) => {
    const days = index + 1
    const label = props.trans.notifyExpireDays
      ? props.trans.notifyExpireDays.replace('{days}', days)
      : `Notify within ${days} days before expiration`

    return {
      value: String(days),
      label: `${label}`
    }
  })
])

const longHistoryPointOptions = computed(() => (
  HISTORY.LONG_RANGE_POINT_OPTIONS.map(points => ({
    value: String(points),
    label: props.trans.historyPointCount
      ? props.trans.historyPointCount.replace('{points}', points)
      : `${points} points`
  }))
))

const wssReportHours = computed(() => {
  const source = Array.isArray(props.settings.wss_report_hours)
    ? props.settings.wss_report_hours
    : Array.from({ length: 24 }, (_, hour) => hour)
  return source
    .map(hour => Number(hour))
    .filter(hour => Number.isInteger(hour) && hour >= 0 && hour <= 23)
    .filter((hour, index, hours) => hours.indexOf(hour) === index)
    .sort((a, b) => a - b)
})

const dirty = ref(false)
watch(() => props.settings, () => { dirty.value = false })
const dns = ref(null)
const dnsOpen = ref(false)
const scheduleTime = ref(new Date())
let scheduleClock
watch(() => props.activeTab, tab => {
  clearInterval(scheduleClock)
  if (tab === 'settings') {
    scheduleTime.value = new Date()
    scheduleClock = setInterval(() => { scheduleTime.value = new Date() }, 60000)
  }
}, { immediate: true })
onBeforeUnmount(() => clearInterval(scheduleClock))
const slots = computed(() => Array.from({ length: 24 }, (_, utc) => {
  const date = new Date(scheduleTime.value)
  date.setUTCHours(utc, 0, 0, 0)
  const local = date.toTimeString().slice(0, 5)
  return { utc, local, label: local + ' · UTC ' + utc + ':00' }
}).sort((a, b) => a.local.localeCompare(b.local)))
const effectiveMode = computed(() => props.settings.wss_report_enabled &&
  wssReportHours.value.includes(scheduleTime.value.getUTCHours()) ? '当前允许自动协商' : '当前仅 HTTP')
const switchText = computed(() => {
  const date = nextSwitch(wssReportHours.value, scheduleTime.value)
  return date ? '下次切换 ' + date.toLocaleString() + ' / UTC ' + date.getUTCHours() + ':00' : '全天不切换'
})

const localTimezoneLabel = computed(() => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const localTime = props.trans.localTime || 'Local time'
  return timezone ? `${localTime} · ${timezone}` : localTime
})

const toggleWssReportHour = (utcHour, checked) => {
  const selected = new Set(wssReportHours.value)
  if (checked) selected.add(utcHour)
  else selected.delete(utcHour)
  props.settings.wss_report_hours = Array.from(selected).sort((a, b) => a - b)
}

const selectAllWssReportHours = () => {
  props.settings.wss_report_hours = Array.from({ length: 24 }, (_, hour) => hour)
}

const clearWssReportHours = () => {
  props.settings.wss_report_hours = []
}

// SMTP 通知复用后端 tg_bot_token 字段，采用前缀协议存储（方案 A）：
// smtp://<user>:<pass>@<host>:<port>?from=<from>&to=<a,b>&secure=<auto|tls|starttls>
const SMTP_PORT_PRESETS = ['465', '587']
const smtpPortPresets = SMTP_PORT_PRESETS
const defaultSmtpConfig = () => ({
  host: '',
  port: '465',
  username: '',
  password: '',
  from: '',
  to: '',
  secure: 'auto'
})
const smtpConfig = reactive(defaultSmtpConfig())
const smtpChannelActive = ref(false)
// SMTP 序列化结果是否已覆写共享的 tg_bot_token 字段；
// 在 SMTP 配置成形（host/用户名/密码齐全）之前不覆写，避免清空 Telegram/飞书等已有渠道配置
const smtpTokenApplied = ref(false)
const smtpErrors = reactive({ host: '', username: '', password: '', port: '', from: '', to: '' })
const SMTP_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const isSmtpToken = token => String(token || '').trim().toLowerCase().indexOf('smtp:') === 0

const safeDecode = value => {
  try {
    return decodeURIComponent(value)
  } catch (_) {
    return value
  }
}

const buildSmtpToken = cfg => {
  const host = String(cfg.host || '').trim()
  if (!host) return ''
  const userinfo = `${encodeURIComponent(cfg.username || '')}:${encodeURIComponent(cfg.password || '')}`
  const params = new URLSearchParams()
  if (String(cfg.from || '').trim()) params.set('from', String(cfg.from).trim())
  if (String(cfg.to || '').trim()) params.set('to', String(cfg.to).trim())
  if (cfg.secure && cfg.secure !== 'auto') params.set('secure', cfg.secure)
  const query = params.toString()
  const port = String(cfg.port || '').trim()
  return `smtp://${userinfo}@${host}${port ? `:${port}` : ''}${query ? `?${query}` : ''}`
}

const parseSmtpToken = token => {
  try {
    const url = new URL(String(token).trim())
    return {
      host: url.hostname || '',
      port: url.port || '',
      username: safeDecode(url.username || ''),
      password: safeDecode(url.password || ''),
      from: url.searchParams.get('from') || '',
      to: url.searchParams.get('to') || '',
      secure: url.searchParams.get('secure') || 'auto'
    }
  } catch (_) {
    return defaultSmtpConfig()
  }
}

const applySmtpToken = token => {
  Object.assign(smtpConfig, parseSmtpToken(token))
}

// 将 SMTP 表单序列化写入共享的 tg_bot_token；配置未成形时保留原有渠道值
const syncSmtpToken = () => {
  const token = buildSmtpToken(smtpConfig)
  if (!smtpTokenApplied.value) {
    if (!token || !smtpConfig.username || !smtpConfig.password) return
    smtpTokenApplied.value = true
  }
  props.settings.tg_bot_token = token
}

const smtpRequiredMessage = () => props.trans.smtpFieldRequired || 'This field is required'

const validateSmtpField = (field) => {
  if (field === 'host' || field === 'username' || field === 'password') {
    const valid = Boolean(String(smtpConfig[field] || '').trim())
    smtpErrors[field] = valid ? '' : smtpRequiredMessage()
    return valid
  }
  if (field === 'port') {
    const port = Number(String(smtpConfig.port || '').trim())
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || port === 25) {
      smtpErrors.port = props.trans.smtpPortInvalid || 'Invalid port (1-65535, port 25 is blocked by Cloudflare Workers)'
      return false
    }
    // auto 模式下仅 465/587 可保证加密连接，其他端口必须显式选择加密方式，避免凭据明文传输
    if (smtpConfig.secure === 'auto' && port !== 465 && port !== 587) {
      smtpErrors.port = props.trans.smtpSecureRequired || 'Ports other than 465/587 require an explicit encryption method'
      return false
    }
    smtpErrors.port = ''
    return true
  }
  if (field === 'from') {
    const value = String(smtpConfig.from || '').trim()
    // 发件人可留空（默认使用用户名），填写时必须是合法邮箱地址
    if (!value) {
      smtpErrors.from = ''
      return true
    }
    if (!SMTP_EMAIL_PATTERN.test(value)) {
      smtpErrors.from = props.trans.smtpInvalidEmail || 'Enter a valid email address, e.g. user@example.com'
      return false
    }
    smtpErrors.from = ''
    return true
  }
  if (field === 'to') {
    const list = String(smtpConfig.to || '')
      .split(',')
      .map(address => address.trim())
      .filter(Boolean)
    if (list.length === 0) {
      smtpErrors.to = props.trans.smtpToRequired || 'At least one recipient email is required'
      return false
    }
    if (list.some(address => !SMTP_EMAIL_PATTERN.test(address))) {
      smtpErrors.to = props.trans.smtpInvalidEmail || 'Enter a valid email address, e.g. user@example.com'
      return false
    }
    smtpErrors.to = ''
    return true
  }
  return true
}

// 当前渠道为 SMTP 时校验全部必填项；供保存与测试通知前调用
const validateSmtpFields = () => {
  if (notificationChannel.value !== 'smtp') {
    Object.keys(smtpErrors).forEach(key => { smtpErrors[key] = '' })
    return true
  }
  return ['host', 'username', 'password', 'port', 'from', 'to']
    .map(field => validateSmtpField(field))
    .every(Boolean)
}

const notificationChannel = computed({
  get: () => {
    if (props.settings.notification_webhook_enabled) return 'webhook'
    if (smtpChannelActive.value || isSmtpToken(props.settings.tg_bot_token)) return 'smtp'
    return 'builtin'
  },
  set: (value) => {
    if (value === 'webhook') {
      smtpChannelActive.value = false
      props.settings.notification_webhook_enabled = true
      return
    }
    props.settings.notification_webhook_enabled = false
    if (value === 'smtp') {
      if (isSmtpToken(props.settings.tg_bot_token)) {
        applySmtpToken(props.settings.tg_bot_token)
        smtpTokenApplied.value = true
      } else {
        Object.assign(smtpConfig, defaultSmtpConfig())
        smtpTokenApplied.value = false
      }
      smtpChannelActive.value = true
      syncSmtpToken()
      return
    }
    // builtin：仅当共享字段确实被 SMTP 覆写时才清理，保留尚未被覆盖的原渠道配置
    if (isSmtpToken(props.settings.tg_bot_token)) {
      props.settings.tg_bot_token = ''
      props.settings.tg_chat_id = ''
    }
    smtpChannelActive.value = false
    smtpTokenApplied.value = false
  }
})

// smtpConfig 变化实时序列化到 tg_bot_token（仅 SMTP 渠道激活且配置成形后）
watch(smtpConfig, () => {
  if (smtpChannelActive.value) {
    syncSmtpToken()
  }
}, { deep: true })

// 外部（如设置加载）写入 smtp token 时反向解析到表单
watch(() => props.settings.tg_bot_token, (token) => {
  if (isSmtpToken(token)) {
    smtpChannelActive.value = true
    smtpTokenApplied.value = true
    if (buildSmtpToken(smtpConfig) !== String(token).trim()) {
      applySmtpToken(token)
    }
  }
}, { immediate: true })

const ensureResourceAlertRules = () => {
  if (!Array.isArray(props.settings.resource_alert_rules)) {
    props.settings.resource_alert_rules = []
  }
  const serverIds = props.servers.map(server => String(server.id || '').trim()).filter(Boolean)
  if (serverIds.length > 0) {
    for (const rule of props.settings.resource_alert_rules) {
      if (!Array.isArray(rule.servers) || rule.servers.length === 0) {
        rule.servers = [...serverIds]
      }
    }
  }
  return props.settings.resource_alert_rules
}

const resourceAlertRules = computed(() => ensureResourceAlertRules())
const resourceAlertExpanded = ref(false)
const resourceAlertRuleNameInputs = new Map()
const resourceAlertToggleText = computed(() => resourceAlertExpanded.value ? props.trans.collapse : props.trans.expand)

const toggleResourceAlertExpanded = () => {
  resourceAlertExpanded.value = !resourceAlertExpanded.value
}

const setResourceAlertRuleNameInput = (ruleId, input) => {
  if (!ruleId) return
  if (input) {
    resourceAlertRuleNameInputs.set(ruleId, input)
  } else {
    resourceAlertRuleNameInputs.delete(ruleId)
  }
}

const resourceAlertMetricOptions = computed(() => [
  { value: 'cpu', label: 'CPU (%)' },
  { value: 'ram', label: 'RAM (%)' },
  { value: 'disk', label: 'DISK (%)' },
  { value: 'netIn', label: 'NET In (Mbps)' },
  { value: 'netOut', label: 'NET Out (Mbps)' },
  { value: 'tcpConn', label: 'TCP Conn' },
  { value: 'udpConn', label: 'UDP Conn' }
])

const resourceAlertIntervalOptions = computed(() => (
  Array.from({ length: 6 }, (_, index) => {
    const minutes = index + 5
    const label = props.trans.resourceAlertIntervalMinutes
      ? props.trans.resourceAlertIntervalMinutes.replace('{minutes}', minutes)
      : `${minutes} min`

    return {
      value: String(minutes),
      label
    }
  })
))

const resourceAlertServerOptions = computed(() => (
  props.servers
    .map(server => ({
      id: String(server.id || '').trim(),
      name: server.name || server.id
    }))
    .filter(server => server.id)
))

const getResourceAlertRuleServerIds = (rule) => (
  Array.isArray(rule.servers)
    ? rule.servers.map(item => String(item || '').trim()).filter(Boolean)
    : []
)

const resourceAlertRuleHasServer = (rule, serverId) => (
  getResourceAlertRuleServerIds(rule).includes(String(serverId))
)

const isLastResourceAlertRuleServer = (rule, serverId) => {
  const selected = getResourceAlertRuleServerIds(rule)
  return selected.length === 1 && selected[0] === String(serverId)
}

const toggleResourceAlertRuleServer = (rule, serverId, checked) => {
  const id = String(serverId || '').trim()
  if (!id) return

  const selected = getResourceAlertRuleServerIds(rule)
  const selectedSet = new Set(selected)
  if (checked) {
    selectedSet.add(id)
  } else if (selectedSet.size > 1) {
    selectedSet.delete(id)
  }
  rule.servers = Array.from(selectedSet)
}

const closeResourceAlertServerDropdowns = (event) => {
  const target = event?.target
  if (!(target instanceof Element)) return
  const currentDropdown = target.closest('.resource-alert-server-dropdown')

  document.querySelectorAll('.resource-alert-server-dropdown[open]').forEach(dropdown => {
    if (dropdown === currentDropdown) return
    dropdown.removeAttribute('open')
  })
}

const resourceAlertServerSelectLabel = (rule) => {
  const options = resourceAlertServerOptions.value
  const total = options.length
  if (total === 0) return props.trans.noServers || 'No servers'

  const optionMap = new Map(options.map(server => [server.id, server.name]))
  const selected = getResourceAlertRuleServerIds(rule).filter(id => optionMap.has(id))
  if (selected.length === total) return `${props.trans.all || 'All'} (${total})`
  if (selected.length === 1) return optionMap.get(selected[0])
  return `${selected.length}/${total} ${props.trans.servers || 'Servers'}`
}

const createRuleId = () => `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
const isNetworkAlertMetric = metric => metric === 'netIn' || metric === 'netOut'
const isConnectionAlertMetric = metric => metric === 'tcpConn' || metric === 'udpConn'
const resourceAlertThresholdPlaceholder = metric => {
  if (isConnectionAlertMetric(metric)) return '1000'
  return isNetworkAlertMetric(metric) ? '100' : '80'
}
const resourceAlertThresholdMax = metric => {
  if (isConnectionAlertMetric(metric)) return 10000000
  return isNetworkAlertMetric(metric) ? 100000 : 100
}

const normalizeRuleThreshold = (rule) => {
  const threshold = Number(rule.threshold)
  const max = resourceAlertThresholdMax(rule.metric)
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > max) {
    rule.threshold = resourceAlertThresholdPlaceholder(rule.metric)
  }
}

const alertMetricClass = metric => (
  isConnectionAlertMetric(metric) ? 'count' : (isNetworkAlertMetric(metric) ? 'net' : 'percent')
)

// 百分比 / 网速 / 连接数三类的量纲不同，跨类切换时沿用旧阈值会得到 80 个连接这种明显错误的值。
const onResourceAlertMetricChange = (rule, event) => {
  const next = String(event?.target?.value || '')
  const changedClass = alertMetricClass(rule.metric) !== alertMetricClass(next)
  rule.metric = next
  if (changedClass) {
    rule.threshold = resourceAlertThresholdPlaceholder(next)
  } else {
    normalizeRuleThreshold(rule)
  }
}

const addResourceAlertRule = () => {
  resourceAlertExpanded.value = true
  const rules = ensureResourceAlertRules()
  const metric = 'cpu'
  const rule = {
    id: createRuleId(),
    name: `${props.trans.resourceAlertRule || 'Resource Alert'} ${rules.length + 1}`,
    metric,
    threshold: resourceAlertThresholdPlaceholder(metric),
    servers: resourceAlertServerOptions.value.map(server => server.id),
    intervalMinutes: '5',
    mode: 'average'
  }
  rules.push(rule)
  nextTick(() => {
    const input = resourceAlertRuleNameInputs.get(rule.id)
    input?.focus()
    input?.select()
  })
}

const removeResourceAlertRule = (index) => {
  ensureResourceAlertRules().splice(index, 1)
}

const pingNodeErrorMessage = computed(() => (
  props.trans.invalidPingNodeFormat || 'Use domain, IPv4, or host:port. Port must be 1-65535.'
))

const pingNodeErrors = computed(() => Object.fromEntries(
  PING_NODE_FIELDS.map(field => [
    field,
    validatePingNode(props.settings[field]).valid ? '' : pingNodeErrorMessage.value
  ])
))

const hasPingNodeErrors = computed(() => Object.values(pingNodeErrors.value).some(Boolean))

// 与服务端 settings.js / agent config.go 保持一致：只允许在请求头、config.conf、
// 安装命令引号下都安全的字符；留空由服务端回退默认 cfsm。
const USER_AGENT_ALLOWED_RE = /^[A-Za-z0-9 _.\-/,:;()+=@#*?~]*$/
const userAgentInvalid = computed(() => {
  const value = String(props.settings.ua ?? '').trim()
  return value.length > 100 || !USER_AGENT_ALLOWED_RE.test(value)
})

// 与服务端 validateAppPassword 保持一致：留空不启用，启用时 16-32 位可见 ASCII。
const APP_PASSWORD_MIN_LENGTH = 16
const APP_PASSWORD_MAX_LENGTH = 32
const APP_PASSWORD_ALLOWED_RE = /^[\x21-\x7E]*$/
const appPasswordInvalid = computed(() => {
  const value = String(props.settings.app_password ?? '').trim()
  if (!value) return false
  return value.length < APP_PASSWORD_MIN_LENGTH ||
    value.length > APP_PASSWORD_MAX_LENGTH ||
    !APP_PASSWORD_ALLOWED_RE.test(value)
})

const validatePingNodes = () => !hasPingNodeErrors.value

const isValidCspOrigin = (value) => {
  const raw = String(value || '').trim()
  if (!raw || /[\s;"']/.test(raw)) return false
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    if (url.username || url.password || url.search || url.hash) return false
    if (url.pathname && url.pathname !== '/') return false
    return true
  } catch (_) {
    return false
  }
}

const validateCspField = (field) => {
  const value = props.settings[field] || ''
  if (!value) {
    cspErrors[field] = ''
    return true
  }
  const domains = value.split(',').map(s => s.trim()).filter(Boolean)
  for (const domain of domains) {
    if (!isValidCspOrigin(domain)) {
      cspErrors[field] = props.trans.cspInvalidDomain || 'Each domain must start with https://'
      return false
    }
  }
  cspErrors[field] = ''
  return true
}

onMounted(() => {
  document.addEventListener('click', closeResourceAlertServerDropdowns)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', closeResourceAlertServerDropdowns)
})

defineExpose({ validateCspField, cspErrors, validatePingNodes, pingNodeErrors, validateSmtpFields, smtpErrors })
</script>

<style scoped>
.report-policy { display: grid; gap: .75rem; min-width: 0; margin: 1rem 0; padding: 1rem; border: 1px solid currentColor; border-radius: .5rem; }
.report-policy button { justify-self: start; }
.report-policy input.form-input { display: block; width: 100%; margin-top: .3rem; }
.report-policy ol { padding-left: 1.25rem; font-size: .9rem; line-height: 1.65; }
</style>
