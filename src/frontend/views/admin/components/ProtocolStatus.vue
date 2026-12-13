<template>
  <div class="protocol-status">
    <span>已存偏好 {{ preference }}</span>
    <span>有效 {{ server.effective_mode?.toUpperCase() || '未知' }}</span>
    <span>24h 实测 {{ observed }}</span>
    <span>最近回退 {{ server.last_fallback_reason || '暂无记录' }}</span>
  </div>
</template>
<script setup>
import { computed } from 'vue'
const props = defineProps({ server: { type: Object, required: true } })
const preference = computed(() => {
  const mode = props.server.configured_mode ?? props.server.connection_mode
  return mode === 'auto' ? '自动' : mode === 'http' ? '仅 HTTP' : '未知'
})
const observed = computed(() => {
  const value = props.server.observed_protocol
  return value === 'mixed' ? 'WSS + HTTP' : value?.toUpperCase() || '暂无数据'
})
</script>
<style scoped>
.protocol-status { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: 12px; line-height: 1.5; white-space: normal; overflow-wrap: anywhere; }
.protocol-status span { text-align: left; }
td:not(.summary-cell) .protocol-status { width: 148px; }
</style>
