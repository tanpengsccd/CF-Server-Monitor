<template>
  <div class="fleet-tools connection-bar">
    <strong role="status" :class="{ 'text-green': state === 'live' }">● {{ labels[state] }}
      <template v-if="total > 1">{{ connected }}/{{ total }} 站</template>
    </strong>
    <span v-if="retry">约 {{ Math.max(0, Math.ceil((retry - now) / 1000)) }} 秒后重试</span>
    <span>最近样本 · {{ ageText(sample, now) }}</span>
    <small v-if="shield" role="status">游客静态保护中，每 {{ shield.snapshotTtlSec || 45 }} 秒刷新快照，登录后可恢复实时推送。</small>
    <button v-if="!shield && state !== 'live' && state !== 'paused'" class="btn" @click="$emit('retry')">重新连接</button>
    <small v-if="!shield && state !== 'live'">断开站点保留最后观测的主机状态</small>
  </div>
</template>
<script setup>
import { computed } from 'vue'
import { ageText } from '../utils/fleet.js'
const props = defineProps({ statuses: Array, total: Number, now: Number, sample: Number })
defineEmits(['retry'])
const shield = computed(() => props.statuses.find(s => s?.shield?.active)?.shield)
const labels = { shield: '静态保护', live: '实时', paused: '隐藏暂停', reconnecting: '重连中', snapshot: '静态快照', disconnected: '已断开' }
const connected = computed(() => props.statuses.filter(s => s?.connected).length)
const state = computed(() => ['shield', 'paused', 'disconnected', 'reconnecting', 'snapshot'].find(
  key => props.statuses.some(s => s?.state === key)
) || (connected.value && connected.value === props.total ? 'live' : 'snapshot'))
const retry = computed(() => props.statuses.map(s => s?.nextAttemptAt).filter(Boolean).sort((a,b) => a-b)[0])
</script>
