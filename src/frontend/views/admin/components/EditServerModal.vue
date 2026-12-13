<template>
  <div id="editModal" class="modal-overlay" :class="{ active: show }">
    <div class="modal-dialog edit-server-modal">
      <div class="modal-header">
        <div class="modal-title">{{ currentServerName }}</div>
        <button class="modal-close" @click="$emit('close')">✕</button>
      </div>
      <input type="hidden" v-model="editForm.id">

      <div class="form-row">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.hostnameLabel }} <span class="required">*</span></label>
          <input type="text" name="edit_name" autocomplete="off" v-model="editForm.name" class="form-input" placeholder="e.g. My Server">
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.groupName }}</label>
          <input type="text" name="edit_server_group" autocomplete="off" v-model="editForm.server_group" class="form-input" placeholder="e.g. US VPS">
        </div>
      </div>
      <div class="form-row">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.tags }}</label>
          <input type="text" name="edit_tags" autocomplete="off" v-model="editForm.tags" class="form-input" :placeholder="trans.tagsPlaceholder">
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.region }} CN/US/GB</label>
          <small>自动识别来源地区，可手动指定展示代码 · {{ editForm.region?.toUpperCase() || '自动' }}</small>
          <input type="text" name="edit_region" autocomplete="off" v-model.trim="editForm.region" class="form-input" :placeholder="trans.regionPlaceholder">
        </div>
      </div>

      <div class="form-group">
        <label class="form-label">{{ trans.note }}</label>
        <textarea name="edit_note" autocomplete="off" v-model="editForm.note" class="form-textarea" rows="2" :placeholder="trans.notePlaceholder"></textarea>
      </div>

      <div class="form-row mobile-two-row">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.currency }}</label>
          <select v-model="editForm.currency" class="form-select">
            <option v-for="item in currencySelectOptions" :key="item.symbol" :value="item.symbol">{{ currencyLabel(item) }}</option>
          </select>
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.price }}</label>
          <input type="text" name="edit_price" autocomplete="off" inputmode="decimal" v-model="editForm.price" class="form-input" placeholder="40.00" @blur="normalizePriceInput">
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.billingCycle }}</label>
          <select v-model="editForm.billing_cycle" class="form-select">
            <option v-for="item in billingCycleOptions" :key="item.value" :value="item.value">{{ cycleLabel(item) }}</option>
          </select>
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.expirationDate }}</label>
          <input type="date" name="edit_expire_date" autocomplete="off" v-model="editForm.expire_date" class="form-input" @click="openDatePicker">
        </div>
      </div>

      <div class="form-row mobile-two-row">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.trafficLimit }} (GB)</label>
          <input type="number" name="edit_traffic_limit" autocomplete="off" v-model="editForm.traffic_limit" class="form-input" placeholder="e.g. 1000" min="0" step="1">
        </div>
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.trafficCalcType }}</label>
          <select v-model="editForm.traffic_calc_type" class="form-select">
            <option value="total">{{ trans.trafficCalcTotal }}</option>
            <option value="ul">{{ trans.trafficCalcUl }}</option>
            <option value="dl">{{ trans.trafficCalcDl }}</option>
            <option value="max">{{ trans.trafficCalcMax }}</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.trafficResetDay }}
            <HelpTooltip :text="trans.trafficResetDayTip" />
          </label>
          <select ref="editResetDayRef" name="edit_reset_day" v-model="editForm.reset_day" class="form-select">
            <option :value="0">0</option>
            <option v-for="day in 31" :key="day" :value="day">{{ day }}</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.trafficAlertPercent }} (%)
            <HelpTooltip :text="trans.trafficAlertPercentTip" />
          </label>
          <input type="number" name="edit_traffic_alert_percent" autocomplete="off" v-model="editForm.traffic_alert_percent" class="form-input" min="0" max="100" step="1">
        </div>
      </div>

      <div class="form-row overage-policy-row">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.trafficOveragePolicy }}
            <HelpTooltip :text="trans.trafficOveragePolicyTip" />
          </label>
          <div
            class="overage-segmented-wrap"
            :class="{ 'is-locked': !hasTrafficLimit }"
            :title="!hasTrafficLimit ? trans.trafficOverageLockedTip : ''"
            @click="handleOverageWrapClick"
          >
            <div class="overage-segmented" role="radiogroup" :aria-label="trans.trafficOveragePolicy">
              <button
                v-for="opt in overagePolicyOptions"
                :key="opt.value"
                type="button"
                role="radio"
                :aria-checked="editForm.traffic_overage_action === opt.value"
                :disabled="!hasTrafficLimit"
                class="overage-seg-btn"
                :class="{ active: editForm.traffic_overage_action === opt.value }"
                @click.stop="selectOverageAction(opt.value)"
              >
                {{ opt.label }}
              </button>
            </div>
            <span v-if="!hasTrafficLimit" class="overage-lock-badge" aria-hidden="true">🔒</span>
          </div>
          <p v-if="overageLockedNotice && !hasTrafficLimit" class="overage-hint overage-hint-warn">
            {{ trans.trafficOverageLockedTip }}
          </p>
          <p v-else-if="hasTrafficLimit && editForm.traffic_overage_action === 'shutdown'" class="overage-hint">
            {{ shutdownResetHint }}
          </p>
        </div>

        <div v-if="hasTrafficLimit && editForm.traffic_overage_action === 'throttle'" class="form-group overage-throttle-group">
          <label class="form-label">{{ trans.trafficThrottleKbps }}</label>
          <input
            type="number"
            name="edit_traffic_throttle_kbps"
            autocomplete="off"
            v-model="editForm.traffic_throttle_kbps"
            class="form-input"
            :placeholder="trans.trafficThrottleKbpsPlaceholder"
            min="1"
            max="10000000"
            step="1"
          >
        </div>
      </div>

      <ProtocolStatus v-if="show && protocol" :server="protocol" />
      <ReportPlan v-if="show" :settings="settings" :preference="editForm.connection_mode"
        :collect="editForm.collect_interval" :interval="editForm.report_interval" :wss="editForm.wss_report_interval" />
      <div class="form-row mobile-two-row">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.collectInterval }}
            <HelpTooltip :text="trans.collectIntervalHint" />
          </label>
          <select v-model="editForm.collect_interval" class="form-select">
            <option :value="0">0</option>
            <option :value="1">1</option>
            <option :value="2">2</option>
            <option :value="5">5</option>
            <option :value="10">10</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.reportInterval }}</label>
          <select v-model="editForm.report_interval" class="form-select">
            <option :value="30">30</option>
            <option :value="60">60</option>
            <option :value="120">120</option>
            <option :value="180">180</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.connectionMode }}
            <HelpTooltip v-if="!isWssReportEnabled" :text="trans.wssReportDisabledConnectionHint" />
          </label>
          <div class="fleet-tools">
            <button type="button" v-for="mode in ['auto', 'http']" :key="mode" class="btn"
              :aria-pressed="editForm.connection_mode === mode" @click="editForm.connection_mode = mode">
              {{ mode === 'auto' ? '自动' : '仅 HTTP' }}
            </button>
          </div>
          <small v-if="!isWssReportEnabled">总开关已关，当前使用 HTTP。保存后保留单机偏好，重新开启时按时段生效。</small>
        </div>
        <div v-if="isWssReportEnabled && editForm.connection_mode === 'auto'" class="form-group flex-1">
          <label class="form-label">{{ trans.wssReportInterval }}</label>
          <select v-model="editForm.wss_report_interval" class="form-select">
            <option v-for="second in 5" :key="second" :value="second">{{ second }}</option>
          </select>
        </div>
      </div>

      <div class="form-row mobile-two-row">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.pingMode }}
            <HelpTooltip :text="trans.pingModeIcmpRootHint" />
          </label>
          <select v-model="editForm.ping_mode" class="form-select">
            <option value="tcp">TCP</option>
            <option value="icmp">ICMP (root)</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.networkInterface }}
            <HelpTooltip :text="trans.networkInterfaceHint" />
          </label>
          <input type="text" name="edit_interface" autocomplete="off" v-model.trim="editForm.interface" class="form-input" placeholder="eth0">
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.rxCorrection }} (GB)
            <HelpTooltip :text="trans.correctionHint" />
          </label>
          <input type="number" name="edit_rx_correction" autocomplete="off" v-model="editForm.rx_correction" class="form-input" placeholder="0" min="0" step="0.1">
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.txCorrection }} (GB)
            <HelpTooltip :text="trans.correctionHint" />
          </label>
          <input type="number" name="edit_tx_correction" autocomplete="off" v-model="editForm.tx_correction" class="form-input" placeholder="0" min="0" step="0.1">
        </div>
      </div>

      <div class="form-row">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ settings.custom_ct_name || trans.customCt }}
            <HelpTooltip :text="trans.pingNodeTip" />
          </label>
          <input type="text" name="edit_custom_ct" autocomplete="off" v-model.trim="editForm.custom_ct" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_ct }]" :placeholder="settings.custom_ct || 'gd-ct-dualstack.ip.zstaticcdn.com'">
          <p v-if="pingNodeErrors.custom_ct" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_ct }}</p>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ settings.custom_cu_name || trans.customCu }}
            <HelpTooltip :text="trans.pingNodeTip" />
          </label>
          <input type="text" name="edit_custom_cu" autocomplete="off" v-model.trim="editForm.custom_cu" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_cu }]" :placeholder="settings.custom_cu || 'gd-cu-dualstack.ip.zstaticcdn.com'">
          <p v-if="pingNodeErrors.custom_cu" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_cu }}</p>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ settings.custom_cm_name || trans.customCm }}
            <HelpTooltip :text="trans.pingNodeTip" />
          </label>
          <input type="text" name="edit_custom_cm" autocomplete="off" v-model.trim="editForm.custom_cm" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_cm }]" :placeholder="settings.custom_cm || 'gd-cm-dualstack.ip.zstaticcdn.com'">
          <p v-if="pingNodeErrors.custom_cm" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_cm }}</p>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ settings.custom_bd_name || 'BGP' }}
            <HelpTooltip :text="trans.pingNodeTip" />
          </label>
          <input type="text" name="edit_custom_bd" autocomplete="off" v-model.trim="editForm.custom_bd" :class="['form-input', { 'input-invalid': pingNodeErrors.custom_bd }]" :placeholder="settings.custom_bd || 'ip.zstaticcdn.com'">
          <p v-if="pingNodeErrors.custom_bd" class="text-red text-sm mt-1">{{ pingNodeErrors.custom_bd }}</p>
        </div>
      </div>
      <div class="form-row">
        <div v-for="(field, index) in ['node_1', 'node_2']" :key="field" class="form-group flex-1">
          <label class="form-label">
            {{ settings[`${field}_name`] || `Node ${index + 1}` }}
            <HelpTooltip :text="trans.pingNodeTip" />
          </label>
          <input type="text" :name="`edit_${field}`" autocomplete="off" v-model.trim="editForm[field]" :class="['form-input', { 'input-invalid': pingNodeErrors[field] }]" :placeholder="settings[field] || 'host[:port] / [IPv6]:port'">
          <p v-if="pingNodeErrors[field]" class="text-red text-sm mt-1">{{ pingNodeErrors[field] }}</p>
        </div>
      </div>
      <div class="form-row">
        <div v-for="(field, index) in ['node_3', 'node_4']" :key="field" class="form-group flex-1">
          <label class="form-label">
            {{ settings[`${field}_name`] || `Node ${index + 3}` }}
            <HelpTooltip :text="trans.pingNodeTip" />
          </label>
          <input type="text" :name="`edit_${field}`" autocomplete="off" v-model.trim="editForm[field]" :class="['form-input', { 'input-invalid': pingNodeErrors[field] }]" :placeholder="settings[field] || 'host[:port] / [IPv6]:port'">
          <p v-if="pingNodeErrors[field]" class="text-red text-sm mt-1">{{ pingNodeErrors[field] }}</p>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group flex-1">
          <div class="checkbox-item no-margin">
            <input type="checkbox" v-model="editForm.auto_renewal">
            <label>
              <b>{{ trans.autoRenewal }}</b>
            </label>
          </div>
        </div>

        <div class="form-group">
          <div class="checkbox-item no-margin">
            <input type="checkbox" :checked="editForm.auto_update" @change="handleAutoUpdateChange">
            <label>
              <b>{{ trans.autoUpdate }}</b>
            </label>
          </div>
        </div>

        <div class="form-group">
          <div class="checkbox-item no-margin">
            <input type="checkbox" v-model="editForm.is_hidden">
            <label>
              <b>{{ trans.hideFromPublic }}</b>
            </label>
          </div>
        </div>

        <div v-if="hasNodeNotificationOptions" class="form-group">
          <div class="checkbox-item no-margin">
            <input type="checkbox" v-model="editForm.offline_notify_disabled">
            <label>
              <b>{{ trans.disableOfflineNotify }}</b>
            </label>
          </div>
        </div>
      </div>
      <ServerAssetMetaSection ref="assetMetaSectionRef" v-model="editForm.asset_meta" :trans="trans" />
      <ServerDdnsSection :trans="trans" :show="show" :server-id="editForm.id" :api-index="apiIndex" />

      <div class="modal-footer flex-justify-between">
        <button @click="$emit('save')" class="btn btn-primary" :disabled="hasPingNodeErrors || hasAssetMetaError">{{ trans.save }}</button>
        <button @click="$emit('close')" class="btn">{{ trans.cancel }}</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import ReportPlan from './ReportPlan.vue'
import ProtocolStatus from './ProtocolStatus.vue'
import HelpTooltip from '../../../components/HelpTooltip.vue'
import ServerAssetMetaSection from './ServerAssetMetaSection.vue'
import ServerDdnsSection from './ServerDdnsSection.vue'
import { PING_NODE_FIELDS, validatePingNode } from '../../../utils/pingNode.js'
import { currentLang } from '../../../utils/i18n.js'
import { BILLING_CYCLES, CURRENCY_OPTIONS, getLocalizedOptionField, normalizePrice, renewExpireDateIfNeeded } from '../../../utils/server.js'

const editForm = defineModel('editForm', { type: Object, required: true })

const props = defineProps({
  protocol: Object,
  trans: { type: Object, required: true },
  show: { type: Boolean, default: false },
  currentServerName: { type: String, default: '' },
  settings: { type: Object, required: true },
  apiIndex: { type: Number, default: 0 }
})

const pingNodeErrorMessage = computed(() => (
  props.trans.invalidPingNodeFormat || 'Use domain, IPv4, or host:port. Port must be 1-65535.'
))

const pingNodeErrors = computed(() => Object.fromEntries(
  PING_NODE_FIELDS.map(field => [
    field,
    validatePingNode(editForm.value[field]).valid ? '' : pingNodeErrorMessage.value
  ])
))

const assetMetaSectionRef = ref(null)
const hasAssetMetaError = computed(() => Boolean(assetMetaSectionRef.value?.hasExtraError))
const hasPingNodeErrors = computed(() => Object.values(pingNodeErrors.value).some(Boolean))

const billingCycleOptions = BILLING_CYCLES
const currencyOptions = CURRENCY_OPTIONS
const currencySelectOptions = computed(() => {
  const currentCurrency = String(editForm.value.currency || '').trim()
  if (!currentCurrency || currencyOptions.some(item => item.symbol === currentCurrency)) {
    return currencyOptions
  }
  return [
    { symbol: currentCurrency, nameZh: currentCurrency, nameEn: currentCurrency },
    ...currencyOptions
  ]
})

const cycleLabel = (item) => getLocalizedOptionField(item, 'label', currentLang.value)
const currencyLabel = (item) => `${item.symbol} ${getLocalizedOptionField(item, 'name', currentLang.value)}`

const normalizeTgNotifySetting = (value) => {
  if (value === true || value === 'true') return '5'
  if (value === false || value === 'false' || value === undefined || value === null || value === '') return '0'

  const minutes = Number(value)
  if (Number.isInteger(minutes) && (minutes === 0 || (minutes >= 2 && minutes <= 30))) {
    return String(minutes)
  }

  return '0'
}

const isOfflineNotifyEnabled = computed(() => normalizeTgNotifySetting(props.settings.tg_notify) !== '0')
const hasNodeNotificationOptions = computed(() => (
  !!props.settings.tg_bot_token &&
  isOfflineNotifyEnabled.value
))
const hasTrafficLimit = computed(() => {
  const n = Number.parseFloat(editForm.value.traffic_limit)
  return Number.isFinite(n) && n > 0
})
const overageLockedNotice = ref(false)
const overagePolicyOptions = computed(() => [
  { value: 'none', label: props.trans.trafficOverageNone },
  { value: 'throttle', label: props.trans.trafficOverageThrottle },
  { value: 'shutdown', label: props.trans.trafficOverageShutdown }
])
const shutdownResetHint = computed(() => {
  const day = Number.parseInt(editForm.value.reset_day, 10)
  if (Number.isInteger(day) && day >= 1 && day <= 31) {
    return String(props.trans.trafficOverageShutdownHint || '').replace('{day}', String(day))
  }
  return props.trans.trafficOverageShutdownHintNoDay
})

const selectOverageAction = (action) => {
  if (!hasTrafficLimit.value) {
    overageLockedNotice.value = true
    return
  }
  overageLockedNotice.value = false
  editForm.value.traffic_overage_action = action
  if (action !== 'throttle') {
    editForm.value.traffic_throttle_kbps = ''
  }
}

const handleOverageWrapClick = () => {
  if (!hasTrafficLimit.value) {
    overageLockedNotice.value = true
  }
}

watch(hasTrafficLimit, (enabled) => {
  if (enabled) {
    overageLockedNotice.value = false
  } else {
    editForm.value.traffic_overage_action = 'none'
    editForm.value.traffic_throttle_kbps = ''
  }
})

const isWssReportEnabled = computed(() => props.settings.wss_report_enabled === true)

const normalizePriceInput = () => {
  editForm.value.price = normalizePrice(editForm.value.price)
}

const openDatePicker = (event) => {
  const input = event?.currentTarget
  if (typeof input?.showPicker !== 'function') return
  try {
    input.showPicker()
  } catch (_) {}
}

watch(
  () => [editForm.value.auto_renewal, editForm.value.billing_cycle, editForm.value.expire_date],
  () => {
    if (!editForm.value.auto_renewal) return
    const renewal = renewExpireDateIfNeeded(
      editForm.value.expire_date,
      editForm.value.billing_cycle,
      editForm.value.auto_renewal
    )
    if (renewal.renewed) {
      editForm.value.expire_date = renewal.expire_date
    }
  }
)

const emit = defineEmits(['save', 'close', 'toggle-auto-update'])

const handleAutoUpdateChange = (event) => {
  const nextValue = event.target.checked
  if (nextValue) {
    event.target.checked = false
  }
  emit('toggle-auto-update', nextValue)
}
</script>

<style scoped>
.overage-policy-row {
  align-items: flex-start;
}
.overage-segmented-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.overage-segmented-wrap.is-locked {
  cursor: not-allowed;
  opacity: 0.62;
}
.overage-segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px;
  border-radius: 8px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.35));
  background: var(--bg-secondary, rgba(148, 163, 184, 0.08));
}
.overage-seg-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 5px 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.overage-seg-btn:disabled {
  cursor: not-allowed;
  pointer-events: none;
}
.overage-seg-btn.active {
  background: var(--accent-green, #059669);
  color: #ffffff;
}
.overage-lock-badge {
  font-size: 12px;
  flex-shrink: 0;
}
.overage-throttle-group {
  flex: 0 0 210px;
}
.overage-hint {
  margin: 5px 0 0;
  font-size: 12px;
  opacity: 0.78;
}
.overage-hint-warn {
  color: var(--accent-yellow, #d97706);
  opacity: 1;
}
</style>
