<template>
  <div id="login-overlay" class="login-overlay">
    <div class="login-container">
      <button
        type="button"
        class="login-theme-toggle"
        :title="themeToggleLabel"
        :aria-label="themeToggleLabel"
        @click="toggleTheme"
      >
        {{ currentTheme === 'light' ? '☀️' : (currentTheme === 'dark' ? '🌙' : '◐') }}
      </button>
      <div class="login-header">
        <div class="login-icon">🔐</div>
      </div>
      <form @submit.prevent="$emit('login')">
        <div v-if="isMultipleMode" class="login-form-group">
          <label class="login-label">{{ trans.apiEndpoint }}</label>
          <select :value="selectedApiIndex" class="login-input" :disabled="loginLoading" @change="$emit('api-index-change', Number($event.target.value))">
            <option
              v-for="(base, index) in apiBases"
              :key="index"
              :value="index"
            >
              [{{ index }}] {{ base }}
            </option>
          </select>
        </div>
        <div class="login-form-group">
          <label class="login-label">{{ trans.username }}</label>
          <input type="text" name="username" autocomplete="username" v-model="loginForm.username" required class="login-input" placeholder="admin">
        </div>
        <div class="login-form-group last">
          <label class="login-label">{{ trans.password }}</label>
          <div class="password-input-wrapper">
            <input :type="passwordVisible.login ? 'text' : 'password'" ref="password" name="password" autocomplete="current-password" v-model="loginForm.password" required class="login-input">
            <button type="button" class="password-toggle" @click="$emit('toggle-password', 'login')">
              {{ passwordVisible.login ? '🙈' : '👁️' }}
            </button>
          </div>
        </div>
        <div v-if="turnstileSiteKey && (turnstileLoginEnabled || (turnstileEnabled && !turnstileVerified))" class="login-form-group">
          <div id="admin-turnstile-container"></div>
        </div>
        <div class="fleet-tools" role="status" aria-live="polite">
          {{ loginLoading ? '正在提交…' : loginError ? '登录失败' : stages[verification] }}
          <button v-if="!loginLoading && (loginError || ['expired','failed','challenge'].includes(verification))"
            type="button" class="btn" @click="$emit('reload')">重载验证</button>
        </div>
        <div role="alert" v-if="loginError" id="login-error" class="login-error">{{ loginError }}</div>
        <button type="submit" class="login-btn" :disabled="loginLoading || !ready">{{ loginLoading ? '⏳' : trans.login }}</button>
        <button type="button" class="login-btn passkey-login-btn" :aria-busy="!!passkeyStatus" :disabled="loginLoading || !ready || !passkeyAvailable" @click="$emit('passkey-login')">{{ passkeyStatus === 'preparing' ? trans.passkeyPreparing : passkeyStatus ? trans.passkeyVerifying : trans.passkeyLogin }}</button>
        <p v-if="passkeyStatus === 'browser'" class="passkey-login-hint" role="status" aria-live="polite">{{ trans.passkeyBrowserPrompt }}</p>
      </form>
    </div>
    <Footer />
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import Footer from '../../../components/Footer.vue'
import { useTheme } from '../../../composables/useTheme'

const { currentTheme, toggleTheme } = useTheme()
const themeToggleLabel = computed(() => {
  if (currentTheme.value === 'light') return 'Light'
  if (currentTheme.value === 'dark') return 'Dark'
  return 'Auto'
})

const stages = {
  config: '正在加载站点配置…', loading: '正在加载 Turnstile…', challenge: '请完成验证',
  expired: '验证已过期', failed: '配置或验证加载失败', verified: '验证通过', ready: ''
}
const password = ref(null)
const props = defineProps({
  ready: Boolean,
  verification: String,
  trans: { type: Object, required: true },
  isMultipleMode: { type: Boolean, default: false },
  apiBases: { type: Array, default: () => [] },
  selectedApiIndex: { type: Number, default: 0 },
  loginForm: { type: Object, required: true },
  passwordVisible: { type: Object, required: true },
  loginError: { type: String, default: '' },
  loginLoading: { type: Boolean, default: false },
  passkeyAvailable: { type: Boolean, default: false },
  passkeyStatus: { type: String, default: '' },
  turnstileSiteKey: { type: String, default: '' },
  turnstileLoginEnabled: { type: Boolean, default: false },
  turnstileEnabled: { type: Boolean, default: false },
  turnstileVerified: { type: Boolean, default: false }
})

watch(() => [props.loginError, props.verification], () => {
  if (props.loginError) password.value?.focus()
  else if (['failed', 'expired'].includes(props.verification)) document.querySelector('#login-overlay .fleet-tools button')?.focus()
}, { flush: 'post' })
defineEmits(['reload', 'login', 'passkey-login', 'toggle-password', 'api-index-change'])
</script>

<style scoped>
.login-container { position: relative; }
.passkey-login-btn { margin-top: 10px; background: transparent; color: inherit; border: 1px solid currentColor; }
.passkey-login-hint { margin: 8px 0 0; font-size: 0.85em; opacity: 0.75; }
.login-theme-toggle {
  position: absolute;
  top: 14px;
  right: 14px;
  width: 32px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
}
.login-theme-toggle:hover {
  border-color: var(--accent-green);
  color: var(--accent-green);
}
</style>
