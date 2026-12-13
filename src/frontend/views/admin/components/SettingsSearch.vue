<template>
  <button class="btn" type="button" @click="open">搜索设置… ⌘K</button>
  <div v-if="visible" class="modal-overlay active" @click.self="close">
    <section class="modal-dialog" role="dialog" aria-modal="true" aria-label="搜索设置"
      @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)">
      <div class="modal-header">
        <input type="search" class="form-input" ref="input" @keydown.enter.prevent="choose(current)" placeholder="搜索配置名称、DNS、WSS…" v-model="text" aria-label="搜索设置">
        <button class="modal-close" @click="close">×</button>
      </div>
      <div class="matches">
        <button type="button" v-for="(entry, index) in matches" :key="entry.id" class="btn"
          :aria-current="current === index" @click="choose(index)">
          {{ entry.title }}
        </button>
        <p v-if="!matches.length">未找到匹配设置</p>
      </div>
    </section>
  </div>
</template>
<script setup>
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue'
const emit = defineEmits(['jump'])
const visible = ref(false)
const input = ref(null)
const text = ref('')
const current = ref(0)
const entries = ref([])
const matches = computed(() => entries.value.filter(entry =>
  entry.keywords.toLowerCase().includes(text.value.trim().toLowerCase())))
watch(text, () => { current.value = 0 })

function open() {
  const items = []
  for (const section of document.querySelectorAll('#tab-settings [data-setting-id]')) {
    const id = section.dataset.settingId
    const title = section.querySelector('.section-title,summary')?.textContent.trim() || id
    const aliases = section.dataset.aliases || ''
    items.push({ id, title, keywords: [id,title,aliases].join(' '), target: section })
    for (const field of section.querySelectorAll('.form-group,.checkbox-item')) {
      const control = field.querySelector('input,textarea,select')
      const label = field.querySelector('label')?.textContent.trim()
      if (!control || !label || items.some(entry => entry.target === control)) continue
      items.push({ id: id + items.length, title: title + ' / ' + label, target: control,
        keywords: [title,aliases,label,control.name,control.id].join(' ') })
    }
  }
  entries.value = items
  text.value = ''
  visible.value = true
  current.value = 0
  nextTick(() => input.value?.focus())
}
function close() {
  visible.value = false
  entries.value = []
}
function choose(index) {
  const entry = matches.value[index]
  if (!entry) return
  close()
  emit('jump', entry.target)
}
function move(delta) {
  if (!matches.value.length) return
  current.value = (current.value + delta + matches.value.length) % matches.value.length
  nextTick(() => document.querySelector('.matches [aria-current=true]')?.scrollIntoView({ block: 'nearest' }))
}
function shortcut(event) {
  if ((!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'k') return
  if (event.target?.closest?.('input,textarea,[contenteditable=true]') || document.querySelector('.modal-overlay.active, .theme-config-overlay')) return
  event.preventDefault()
  open()
}
onMounted(() => window.addEventListener('keydown', shortcut))
onScopeDispose(() => window.removeEventListener('keydown', shortcut))
</script>
<style scoped>
.matches { display: grid; gap: 6px; max-height: 55dvh; overflow: auto; }
.matches .btn { text-align: left; justify-content: start; white-space: normal; }
.matches [aria-current=true] { border-color: var(--accent-green); color: var(--accent-green); }
</style>
