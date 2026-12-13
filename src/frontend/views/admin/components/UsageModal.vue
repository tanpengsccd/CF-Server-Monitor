<template>
  <div id="d1UsageModal" class="modal-overlay active">
    <section class="modal-dialog" role="dialog" aria-modal="true" aria-label="Cloudflare 用量">
      <header class="modal-header">
        <b>Cloudflare · 账号用量</b>
        <button class="modal-close" @click="$emit('close')">×</button>
      </header>
      <p>账号分析只读权限用于统计，DNS 编辑权限用于更新记录。按 UTC 零点重置。</p>
      <p>查询于 {{ at.toISOString().slice(0, 19).replace('T', ' ') }} UTC</p>
      <p v-if="!result.usage" role="alert">{{ result.error || '暂无用量数据' }}</p>
      <template v-else>
        <div class="fleet-tools">
          <button v-for="period in ['today', 'yesterday']" :key="period" class="btn"
            :aria-pressed="period === selected" @click="selected = period">{{ trans[period + 'Usage'] }}</button>
        </div>
        <article v-for="row in rows" :key="row.key" class="quota-progress-item">
          <div class="fleet-tools">
            <b>{{ row.label }}</b>
            <span>账号 {{ row.low != null && row.low !== row.used ? format(row.low) + ' – ' : '' }}{{ format(row.used) }} / {{ format(row.limit) }}</span>
            <span v-if="row.used != null">{{ format(row.used / row.limit * 100) }}%</span>
          </div>
          <div class="quota-progress-bar" v-if="row.used != null">
            <div class="quota-progress-fill" :style="{width: Math.min(100, 100 * row.used / row.limit) + '%'}"></div>
          </div>
          <div class="fleet-tools">
            <span>本项目 {{ row.project == null && day.scope?.project?.[row.key] === null ? '未分摊' : format(row.project) }}</span>
            <span>余量 {{ format(row.remaining) }}</span>
            <span v-if="selected === 'today'">日终预测 {{ format(row.forecast) }}</span>
          </div>
        </article>
        <small>按免费额度展示。区间采用上界计算余量，预测按今日已过时间线性外推，未归属项目的数据不计为零。</small>
        <details>
          <summary>DO 原始量与估算依据</summary>
          <p v-for="[label, value] in usageBreakdown(day)" :key="label">{{ label }} · {{ format(value) }}</p>
          <p v-if="day.scope?.account?.available?.durableObjectsRequests === false">缺少调用或消息统计，无法估算请求量。</p>
          <p v-for="(item, i) in day.raw?.durableObjects?.byType" :key="i">
            {{ item.type || '未知类型' }} · {{ item.category }} · {{ format(item.requests) }}
          </p>
          <p>唤醒次数是调用统计，不能直接按等量计费请求累加。未分类调用只计入估算上界。</p>
        </details>
        <details v-if="samples?.scope === 'project_current_isolate'">
          <summary>本项目路由样本 · 近 24 个 UTC 小时</summary>
          <p>仅含当前 Worker 实例{{ samples.persistent === false ? '的内存样本，重启会清空' : '的样本' }}，独立于上方日期和账号统计。</p>
          <p v-if="!samples.rows?.length">暂无样本</p>
          <p v-for="(row, i) in samples.rows" :key="i">
            {{ new Date(row.hour).toISOString().slice(0, 13).replace('T', ' ') }} 时 · {{ row.route }} · {{ row.protocol }} · {{ row.statusClass }} · {{ format(row.count) }}
          </p>
        </details>
      </template>
      <footer class="modal-footer">
        <button class="btn" @click="$emit('refresh')">重新查询</button>
        <button class="btn" @click="$emit('close')">{{ trans.close }}</button>
      </footer>
    </section>
  </div>
</template>
<script setup>
import { computed, ref } from 'vue'
import { usageRows, usageBreakdown } from '../../../utils/usage.js'
const props = defineProps({ result: Object, trans: Object })
defineEmits(['refresh','close'])
const at = new Date()
const selected = ref('today')
const samples = computed(() => props.result.usage?.routeSamples)
const day = computed(() => props.result.usage?.[selected.value] || {})
const rows = computed(() => usageRows(day.value, at, selected.value === 'today'))
const format = value => value == null ? '暂无数据' : Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 })
</script>
<style scoped>
section { font-size: 13px; line-height: 1.6; }
article { border-top: 1px solid var(--border-color); }
article b { margin-right: auto; }
small { color: var(--text-secondary); }
summary { cursor: pointer; margin-top: 12px; }
</style>
