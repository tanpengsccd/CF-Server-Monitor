<template>
  <div class="modal-overlay active">
    <section class="modal-dialog" role="dialog" aria-modal="true" aria-label="测试通知">
      <header class="modal-header">
        <b>测试通知 · {{ preview.channel }}</b>
        <button class="modal-close" @click="$emit('close')">×</button>
      </header>
      <p>脱敏目标 · {{ preview.target }}</p>
      <p v-if="!receipt">将使用当前草稿向真实目标发送通知。设置不会自动保存。</p>
      <p v-for="error in preview.errors" :key="error" class="text-red" role="alert">{{ error }}</p>
      <div class="fleet-tools" role="status" v-if="receipt">
        <strong>{{ receipt.outcome }}</strong>
        <span>{{ receipt.time }}</span>
        <span>{{ receipt.code }}</span>
      </div>
      <footer class="modal-footer">
        <button class="btn" @click="$emit('close')">{{ receipt ? '关闭' : '取消' }}</button>
        <button class="btn btn-primary" v-if="!preview.errors.length && !receipt" :disabled="busy"
          @click="send">{{ busy ? '发送中…' : '确认发送' }}</button>
      </footer>
    </section>
  </div>
</template>
<script setup>
import { ref } from 'vue'
import { notificationPreview } from '../../../utils/notificationPreview.js'
import { adminApi } from '../../../utils/api.js'
const props = defineProps({ draft: Object, site: Number })
defineEmits(['close'])
const preview = notificationPreview(props.draft)
const busy = ref(false)
const receipt = ref(null)
async function send() {
  if (busy.value || receipt.value || preview.errors.length) return
  busy.value = true
  try {
    const result = await adminApi(props.draft, props.site)
    const outcome = result.data?.success ? '已发送' : result.status ? '发送失败，请检查渠道配置' : '未确认送达'
    receipt.value = { outcome, time: new Date().toLocaleString(), code: result.status ? 'HTTP ' + result.status : '网络异常' }
  } catch {
    receipt.value = { outcome: '请求失败', time: new Date().toLocaleString(), code: '未确认送达' }
  } finally {
    busy.value = false
  }
}
</script>
