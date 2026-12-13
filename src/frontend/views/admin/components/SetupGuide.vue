<template>
  <section class="setup-guide">
    <div class="fleet-tools">
      <b>首次上线 · {{ done.filter(Boolean).length }}/5</b>
      <progress max="5" :value="done.filter(Boolean).length" aria-label="首次上线进度" />
      <button class="btn" :aria-expanded="open" @click="toggle">{{ open ? '收起' : '查看步骤' }}</button>
    </div>
    <ol v-if="open">
      <li v-for="(step, i) in steps" :key="step" :class="{ finished: done[i] }">
        <span>{{ step }}</span>
        <span v-if="done[i]" class="text-green">✓</span>
        <button v-else class="btn" :class="{ 'btn-primary': i === done.indexOf(false) }"
          @click="$emit('go', i)">{{ actions[i] }}</button>
        <button v-if="i === 4 && !done[i]" class="btn" @click="$emit('go', 5)">CF 用量</button>
      </li>
    </ol>
  </section>
</template>
<script setup>
import { computed, ref } from 'vue'
import { setupSteps } from '../../../utils/onboarding.js'
const props = defineProps({ settings: Object, servers: Array, copied: Boolean, site: Number })
defineEmits(['go'])
const steps = ['设置独立管理员密码', '添加或自动发现首台主机', '复制探针安装命令', '验证首次上报上线', '配置通知与 CF 用量']
const actions = ['改密', '添加主机', '复制命令', '检查上报', '通知']
const done = computed(() => setupSteps(props.settings, props.servers, props.copied))
const key = 'setup-collapsed-' + props.site
const collapsed = ref(sessionStorage.getItem(key) === '1')
const expanded = ref(false)
const open = computed(() => !collapsed.value && (expanded.value || !done.value.every(Boolean)))
function toggle() {
  const show = !open.value
  collapsed.value = !show
  expanded.value = show
  sessionStorage.setItem(key, show ? '0' : '1')
}
</script>
<style scoped>
.setup-guide { border-bottom: 1px solid var(--border-color); margin-bottom: 12px; }
progress { flex: 1; min-width: 48px; height: 6px; accent-color: var(--accent-green); }
ol { padding: 0 0 10px 24px; margin: 0; font-size: 13px; }
li { padding: 4px 0; }
li > * { margin: 3px 8px 3px 0; }
.finished { color: var(--text-secondary); font-size: 12px; }
</style>
