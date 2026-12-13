<template>
  <div class="server-summary" @click.stop>
    <div class="summary-line">
      <slot />
      <a :href="href">{{ server.name }}</a>
      <strong :class="online ? 'text-green' : 'text-red'">{{ online ? '在线' : '离线' }}</strong>
    </div>
    <div class="summary-line">
      <span>CPU {{ percent(server.cpu) }}</span>
      <span>内存 {{ percent(server.ram_used, server.ram_total ?? 0) }}</span>
      <span>上报 {{ ageText(server.report_timestamp ?? server.last_updated, now) }}</span>
    </div>
    <div class="summary-line">
      <slot name="actions"/>
      <button class="btn" :aria-expanded="expanded" @click="$emit('toggle')">{{ expanded ? '收起' : '更多指标' }}</button>
    </div>
  </div>
</template>
<script setup>
import { ageText } from '../utils/fleet.js'
defineProps({ server: Object, online: Boolean, now: Number, href: String, expanded: Boolean })
defineEmits(['toggle'])
function percent(value, total = 100) {
  return total > 0 && Number.isFinite(parseFloat(value)) ? Math.round(100 * value / total) + '%' : '—'
}
</script>
