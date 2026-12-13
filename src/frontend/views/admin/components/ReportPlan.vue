<template>
  <section class="report-plan">
    <div><b>{{ discovery ? '自动发现 · 默认周期' : '探针上报' }}</b> · 偏好 {{ preference === 'http' ? '仅 HTTP' : '自动' }} · {{ plan.mode }}</div>
    <p>采集 {{ Number(collect) || interval }} 秒 · POST / 持久化 {{ interval }} 秒 · WSS 活跃展示 {{ wss }} 秒</p>
    <p>预计每天 {{ plan.http }} 次 POST、最多约 {{ plan.messages }} 条展示消息。全天 HTTP 约 {{ plan.fallback }} 次请求，未计握手和重试。</p>
    <small>WSS 需 Go Agent v1.0.10+，实际模式由探针协商。采集为 0 时跟随上报间隔。协商成功时，过慢的采集周期会缩短至展示间隔。</small>
    <p v-if="discovery">首次须 POST 注册。名称冲突时请改名重试，留空将自动命名。</p>
  </section>
</template>
<script setup>
import { computed } from 'vue'
import { reportingPlan } from '../../../utils/onboarding.js'
const props = defineProps({
  settings: Object, discovery: Boolean, version: String,
  collect: [String, Number], interval: { default: 60 }, wss: { default: 2 }, preference: String
})
const plan = computed(() => reportingPlan(props.settings, props.preference, props.interval, props.wss, props.version))
</script>
<style scoped>
.report-plan { background: var(--bg-hover); border-left: 3px solid var(--accent-green); padding: 12px; font-size: 12px; line-height: 1.7; margin: 12px 0; }
</style>
