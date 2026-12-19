<template>
  <section class="settings-section shield-settings" data-setting-id="edge" data-aliases="边缘 安全 防刷 护盾 Cloudflare WAF Zone 限流 Surge Shield 熔断 静态" tabindex="-1">
    <div class="section-title"><span>▸</span> 边缘与防刷护盾</div>
    <h4>Cloudflare Edge</h4>
    <p>仅管理当前 Zone 内引用名以 cfsmx_ 开头的规则。预览需读取 Zone 和 WAF，同步与撤销另需编辑 WAF。</p>
    <div class="fields">
      <label>WAF API Token
        <input type="password" v-model.trim="settings.cf_waf_token" class="form-input" autocomplete="new-password" placeholder="独立最小权限 Token">
      </label>
      <label>Zone ID
        <input v-model.trim="settings.cf_waf_zone_id" class="form-input" placeholder="复用 DDNS 或从域名查找">
      </label>
      <label>受保护的面板域名
        <input v-model.trim="settings.cf_waf_panel_hosts" class="form-input" placeholder="留空使用当前域名，多个用逗号分隔">
      </label>
      <label>每 IP / 10 秒（10–300）
        <input type="number" min="10" max="300" v-model="settings.cf_waf_rate_limit_10s" class="form-input">
      </label>
    </div>
    <label><input type="checkbox" v-model="settings.cf_waf_reuse_cf_token" true-value="true" false-value="false"> 独立 Token 留空时复用 Cloudflare Token</label>
    <label><input type="checkbox" v-model="settings.cf_waf_rate_limit_enabled" true-value="true" false-value="false"> 托管一条限流规则，名额被占用时跳过</label>
    <p v-if="dirty" role="status">请先保存设置，再预览或更改边缘配置。</p>
    <div class="buttons">
      <button type="button" class="btn" :disabled="dirty || busy" @click="edge('cf_waf_preview')">预览与对比</button>
      <button type="button" class="btn btn-primary" :disabled="dirty || busy || !previewed" @click="edge('cf_waf_apply')">同步规则</button>
      <button type="button" class="btn" :disabled="dirty || busy" @click="edge('cf_waf_remove')">撤销托管规则</button>
    </div>
    <div class="route" @input.stop @change.stop>
      <label>Worker 脚本名<input class="form-input" v-model.trim="script" autocomplete="off"></label>
      <button type="button" class="btn" :disabled="busy || dirty || !settings.agent_report_host" @click="edge('cf_ingest_route_provision')">为上报域创建 DNS 和路由</button>
    </div>
    <p>使用一级子域和已有通配证书，避免新 CT 记录。需要 DNS 和 Workers Routes 编辑权限。撤销规则会保留 DNS 和路由。</p>
    <div v-if="result" class="result" aria-live="polite">
      <strong :class="{ 'text-red': !result.success }">{{ result.message || notice }}</strong>
      <p v-if="result.permission">所需权限 · {{ result.permission }}</p>
      <p v-if="result.written?.length">已写入 {{ result.written.join('、') }}</p>
      <p v-if="result.dns || result.route">DNS {{ result.dns || '—' }} · 路由 {{ result.route || '—' }}</p>
      <p v-for="line in result.warnings" :key="line">{{ line }}</p>
      <ol v-if="!result.success && result.manual"><li v-for="step in result.manual" :key="step">{{ step }}</li></ol>
      <p v-if="result.conflict">已用 {{ result.conflict.used }} 条 · 剩余 {{ result.conflict.remaining }} 条 · 需要 {{ result.conflict.required }} 条</p>
      <template v-if="result.rules">
        <p>{{ result.zoneName || 'Zone 未确认' }} · 只读预检 {{ result.preflight.custom && result.preflight.rate ? '通过' : '未通过' }} · 写权限以实际操作为准</p>
        <p v-if="result.mitigationTimeout">限流时长 {{ result.mitigationTimeout }} 秒</p>
        <p>表达式可能包含隐藏上报地址和 UA，请勿公开。</p>
      </template>
      <template v-for="phase in ['custom', 'rate']" :key="phase">
        <details v-if="result[phase]">
          <summary>{{ phase === 'custom' ? 'WAF' : '限流' }} · {{ result[phase].message }}</summary>
          <ul><li v-for="(rule, i) in result[phase].summary" :key="i">{{ rule.description || rule.ref || rule.action }}</li></ul>
          <strong>当前托管规则</strong><pre>{{ JSON.stringify(result[phase].diff.before, null, 2) }}</pre>
          <strong>目标托管规则</strong><pre>{{ JSON.stringify(result[phase].diff.after, null, 2) }}</pre>
        </details>
        <details v-for="rule in result.rules?.[phase]" :key="rule.ref">
          <summary>{{ rule.ref }}</summary>
          <pre>{{ rule.expression }}</pre>
          <button type="button" class="btn" @click="copy(rule)">{{ copied === rule.ref ? '已复制' : '复制表达式' }}</button>
        </details>
      </template>
      <p v-if="copyError">请手动选中上方表达式复制。</p>
    </div>

    <h4>Surge Shield</h4>
    <label>游客实时访问
      <select v-model="settings.surge_shield_mode" class="form-select">
        <option value="auto">自动熔断</option>
        <option value="always_static">游客始终静态，登录后实时</option>
        <option value="off">关闭自动保护</option>
      </select>
    </label>
    <div class="fields">
      <label v-for="(label, key) in thresholds" :key="key">
        {{ label }}（{{ ranges[key].join('–') }}）
        <input type="number" class="form-input" :min="ranges[key][0]" :max="ranges[key][1]" v-model="settings[key]">
      </label>
    </div>
    <div class="result" aria-live="polite">
      <template v-if="status?.success">
        <strong>{{ status.active ? '静态保护中' : '实时服务中' }} · {{ status.mode }}</strong>
        <p v-if="status.active">{{ reasons[status.reason] || status.reason }}<span v-if="status.mode !== 'always_static'"> · 剩余 {{ status.retryAfterSec }} 秒</span></p>
        <p>已认证连接 {{ status.adminWs }} · 游客连接 {{ status.guestWs }} · 10 秒新连接 {{ status.connects10s }}</p>
        <p>本实例 10 秒游客请求 {{ status.isolateRequests10s }} · 累计降级 {{ status.isolateDegradedRequests }}</p>
      </template>
      <p v-else>{{ status?.message || '正在读取护盾状态…' }}</p>
      <div class="buttons" @input.stop @change.stop>
        <select class="form-select" v-model.number="minutes" aria-label="强制静态时长">
          <option v-for="n in [15, 30, 60]" :value="n" :key="n">{{ n }} 分钟</option>
        </select>
        <button type="button" class="btn" :disabled="checking" @click="check('force')">强制静态</button>
        <button type="button" class="btn" :disabled="checking" @click="check('release')">解除熔断</button>
        <button type="button" class="btn" :disabled="checking" @click="check()">刷新状态</button>
      </div>
      <p v-if="status?.mode === 'always_static'">解除熔断后仍按永久静态设置运行。</p>
    </div>
  </section>
</template>

<script setup>
import { onUnmounted, ref, watch } from 'vue'
import { adminApi } from '../../../utils/api.js'
import { SECURITY_RANGES as ranges } from '../../../../shared/securitySettings.js'

const props = defineProps({ settings: Object, site: Number, visible: Boolean, dirty: Boolean })
const thresholds = {
  surge_shield_req_10s: '单实例游客请求 / 10 秒',
  surge_shield_ws_concurrent: '全局游客并发',
  surge_shield_ws_connect_10s: '全局游客建连 / 10 秒',
  surge_shield_cooldown_sec: '冷却秒数',
  surge_shield_snapshot_ttl_sec: '快照冻结秒数'
}
const reasons = { request_burst: '请求突增', ws_concurrent: '并发过高', ws_connect_burst: '连接突增', manual: '手动保护', always_static: '永久静态' }
const actions = {
  cf_waf_preview: '预览完成',
  cf_waf_apply: '已同步托管规则',
  cf_waf_remove: '已撤销托管规则',
  cf_ingest_route_provision: '上报域已就绪'
}
const script = ref('cf-server-monitor')
const minutes = ref(15)
const status = ref(null)
const result = ref(null)
const notice = ref('')
const busy = ref(false)
const checking = ref(false)
const previewed = ref(false)
const copied = ref('')
const copyError = ref(false)
let timer
let checkSeq = 0

async function call(action, args = {}) {
  try {
    const response = await adminApi({ action, ...args }, props.site, { timeoutMs: 60000 })
    return response.data || { message: response.error || '请求失败' }
  } catch {
    return { message: '无法确认操作结果，请重新查询' }
  }
}

async function edge(action) {
  if (action !== 'cf_waf_preview' && !window.confirm({
    cf_waf_apply: '将更新当前 Zone 的托管规则，独立上报域仅允许探针上报。确认同步？',
    cf_waf_remove: '将移除当前 Zone 全部 cfsmx_ 规则。确认撤销？',
    cf_ingest_route_provision: '确认创建代理 DNS 和 Workers Route？'
  }[action])) return
  busy.value = true
  copied.value = ''
  copyError.value = false
  const target = props.settings
  const site = props.site
  const response = await call(action, { script: script.value })
  if (target === props.settings && site === props.site && !props.dirty) {
    result.value = response
    notice.value = actions[action]
    previewed.value = action === 'cf_waf_preview' && response.success
  }
  busy.value = false
}

async function copy(rule) {
  try {
    await navigator.clipboard.writeText(rule.expression)
    copyError.value = false
    copied.value = rule.ref
  } catch {
    copyError.value = true
  }
}

async function check(command) {
  if (checking.value || !props.visible || document.hidden) return
  const seq = ++checkSeq
  const target = props.settings
  const site = props.site
  checking.value = true
  const response = command
    ? await call('surge_shield_override', { command, minutes: minutes.value })
    : await call('surge_shield_status')
  if (seq === checkSeq && target === props.settings && site === props.site) {
    status.value = response
    checking.value = false
  }
}

watch(() => [props.visible, props.settings, props.site], () => {
  checkSeq++
  checking.value = false
  result.value = null
  status.value = null
  previewed.value = false
  copied.value = ''
  copyError.value = false
  clearInterval(timer)
  if (props.visible) {
    check()
    timer = setInterval(() => check(), 15000)
  }
}, { immediate: true })
onUnmounted(() => clearInterval(timer))
</script>

<style scoped>
.shield-settings, .shield-settings label, .result { display: grid; gap: .65rem; min-width: 0; }
.shield-settings { align-content: start; }
.shield-settings label:has([type=checkbox]) { display: block; }
.shield-settings p, .result { font-size: .88rem; line-height: 1.55; margin: 0; }
.shield-settings h4 { margin: .5rem 0 0; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: .8rem; }
.buttons, .route { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
.buttons select { width: auto; }
.result { padding: .85rem; border: 1px solid var(--border-color, #555); border-radius: .5rem; overflow-wrap: anywhere; }
.result pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 16rem; overflow: auto; }
.result summary { cursor: pointer; }
</style>
