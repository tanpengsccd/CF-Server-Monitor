<template>
  <section class="setup-guide">
    <div class="fleet-tools">
      <b>首次上线 · {{ done.filter(Boolean).length }}/5</b>
      <progress max="5" :value="done.filter(Boolean).length" aria-label="首次上线进度" />
      <button class="btn" :aria-expanded="open" @click="toggle">{{ open ? '收起' : '查看步骤' }}</button>
    </div>
    <details v-if="open && done.some(Boolean)">
      <summary>已完成 {{ done.filter(Boolean).length }} 步</summary>
      <p v-for="item in steps.filter((_, index) => done[index])" :key="item">✓ {{ item }}</p>
    </details>
    <ol v-if="open">
      <li v-for="(step, i) in steps" :key="step" :value="i + 1" v-show="!done[i]">
        <span>{{ step }}</span>
        <button class="btn" :class="{ 'btn-primary': i === done.indexOf(false) }"
          @click="$emit('go', i)">{{ actions[i] }}</button>
        <button v-if="i === 1" class="btn" @click="$emit('go', 6)">自动发现</button>
        <button v-if="i === 4" class="btn" @click="$emit('go', 5)">CF 用量</button>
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
const collapsed = ref(false)
try { collapsed.value = sessionStorage.getItem(key) === '1' } catch {}
const expanded = ref(false)
const open = computed(() => !collapsed.value && (expanded.value || !done.value.every(Boolean)))
function toggle() {
  const show = !open.value
  collapsed.value = !show
  expanded.value = show
  try { sessionStorage.setItem(key, show ? '0' : '1') } catch {}
}
</script>
<style scoped>
.setup-guide { border-bottom: 1px solid var(--border-color); margin-bottom: 12px; }
progress { flex: 1; min-width: 48px; height: 6px; accent-color: var(--accent-green); }
ol { padding: 0 0 10px 24px; margin: 0; font-size: 13px; }
li { padding: 4px 0; }
li > * { margin: 3px 8px 3px 0; }
details { color: var(--text-secondary); font-size: 12px; }
</style>
