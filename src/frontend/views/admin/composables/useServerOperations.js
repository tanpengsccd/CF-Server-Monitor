import { ref } from 'vue'
import { submitBatch, moveRow } from '../../../utils/batch.js'

const createBatchEditDefaults = () => ({
  server_group: '',
  region: '',
  tags: '',
  price: '',
  billing_cycle: 'month',
  auto_renewal: false,
  currency: '¥',
  expire_date: '',
  traffic_limit: '',
  traffic_calc_type: 'total',
  traffic_alert_percent: null,
  traffic_overage_action: 'none',
  traffic_throttle_kbps: '',
  interface: '',
  reset_day: 1,
  collect_interval: 0,
  report_interval: 60,
  wss_report_interval: 2,
  connection_mode: 'auto',
  ping_mode: 'tcp',
  custom_ct: '',
  custom_cu: '',
  custom_cm: '',
  custom_bd: '',
  node_1: '', node_2: '', node_3: '', node_4: '',
  rx_correction: '',
  tx_correction: '',
  auto_update: false,
  is_hidden: false,
  offline_notify_disabled: false
})

export function useServerOperations({ servers, selectedServers, createEditFormFromServer, buildEditPayloadFromForm,
  trans, alertMessage, adminApiForSite, loadServers, context }) {
  const receipt = ref([])
  const showBatchEditModal = ref(false)
  const batchEditing = ref(false)
  const sorting = ref(false)
  const sortMessage = ref('')
  let patch
  let dragged
  const batchEditForm = ref(createBatchEditDefaults())
  const batchEditEnabled = ref(Object.fromEntries(Object.keys(createBatchEditDefaults()).map(field => [field, false])))

  const getSelectedServerRows = () => {
    const selected = new Set(selectedServers.value.map(id => String(id)))
    return servers.value.filter(server => selected.has(String(server.id)))
  }

  const getCommonBatchValue = (forms, field, fallback) => {
    if (forms.length === 0) return fallback
    const first = forms[0][field]
    return forms.every(form => form[field] === first) ? first : fallback
  }

  const openBatchEditModal = () => {
    const selected = getSelectedServerRows()
    if (selected.length === 0) {
      alertMessage.value = trans.value.selectServersToEdit || trans.value.selectServers
      return
    }

    const defaults = createBatchEditDefaults()
    const forms = selected.map(createEditFormFromServer)
    batchEditForm.value = Object.fromEntries(
      Object.keys(defaults).map(field => [field, getCommonBatchValue(forms, field, defaults[field])])
    )
    batchEditEnabled.value = Object.fromEntries(Object.keys(defaults).map(field => [field, false]))
    receipt.value = []
    showBatchEditModal.value = true
  }

  const closeBatchEditModal = () => {
    if (batchEditing.value) return
    showBatchEditModal.value = false
  }

  const saveBatchEdit = async (retry = false) => {
    if (batchEditing.value) return
    const generation = context()
    const current = () => generation === context()
    if (!retry) {
      patch = Object.fromEntries(Object.keys(batchEditEnabled.value)
        .filter(key => batchEditEnabled.value[key]).map(key => [key, batchEditForm.value[key]]))
      if (!Object.keys(patch).length) return
      if (patch.auto_update && !confirm(trans.value.autoUpdateRiskDesc)) return
      receipt.value = getSelectedServerRows().map(({ id, name }) => ({ id, name, state: 'pending' }))
    }
    batchEditing.value = true
    try {
      const warning = await submitBatch(receipt.value, patch, retry, current, adminApiForSite, async id => {
        const row = servers.value.find(item => item.id === id)
        if (!row) return { error: '主机不在当前列表中' }
        const built = buildEditPayloadFromForm({ ...createEditFormFromServer(row), ...patch })
        return built.error ? built : adminApiForSite(built.payload)
      })
      if (current()) {
        if (warning) alertMessage.value = warning
        selectedServers.value = receipt.value.filter(item => item.state !== 'done').map(item => item.id)
        await loadServers()
      }
    } finally {
      if (current()) batchEditing.value = false
    }
  }

  const handleDragStart = (_, id) => { dragged = id }
  const handleDrop = (_, target) => {
    const from = servers.value.findIndex(row => row.id === dragged)
    const to = servers.value.findIndex(row => String(row.id) === String(target))
    dragged = null
    if (from >= 0 && to >= 0) moveServer(from, to - from)
  }
  const moveServer = async (index, delta) => {
    if (sorting.value || !delta) return
    const generation = context()
    const original = servers.value
    const moved = moveRow(original, index, index + delta)
    if (original === moved) return
    sortMessage.value = ''
    sorting.value = true
    servers.value = moved
    const optimistic = servers.value
    try {
      const result = await adminApiForSite({ action: 'save_order', orders: moved.map(row => row.id) })
      if (context() !== generation) return
      if (result.error || !result.data || result.data.success === false) throw new Error()
      const count = result.data.changed_count
      sortMessage.value = count == null ? '排序已保存' : `排序已保存，更新 ${count} 台`
    } catch {
      if (context() !== generation) return
      if (servers.value === optimistic) {
        servers.value = original
        alertMessage.value = '排序保存失败，已恢复原顺序'
      } else {
        alertMessage.value = '排序保存失败，请核对最新列表'
        await loadServers({ refresh: true })
      }
    } finally {
      if (context() === generation) sorting.value = false
    }
  }
  const resetOperations = () => {
    batchEditing.value = false
    sorting.value = false
    receipt.value = []
    sortMessage.value = ''
    dragged = null
  }
  return {
    batchEditForm, batchEditEnabled, showBatchEditModal, batchEditing, receipt, sorting, sortMessage,
    openBatchEditModal, closeBatchEditModal, saveBatchEdit, handleDragStart, handleDrop, moveServer, getSelectedServerRows, resetOperations
  }
}
