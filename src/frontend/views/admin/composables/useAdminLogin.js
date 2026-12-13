import { ref, watch, nextTick, computed, onScopeDispose } from 'vue'
import { login } from '../../../utils/api.js'
import { STORAGE } from '../../../utils/constants.js'
import { startAuthentication, WebAuthnAbortService } from '@simplewebauthn/browser'
import { http, DEFAULT_REQUEST_TIMEOUT_MS } from '../../../utils/http.js'
import { createPasskeyLoginOptions } from '../../../utils/passkeyLogin.js'
import { useTurnstile } from './useTurnstile'

export function useAdminLogin({ selectedApiIndex, isLoggedIn, isMultipleMode, passkeyAvailable, trans, syncApiIndexQuery, loadAdmin }) {
  const loginForm = ref({ username: '', password: '' })
  const loginError = ref('')
  const loginLoading = ref(false)
  const {
    verification, dispose, turnstileEnabled, turnstileLoginEnabled, turnstileSiteKey,
    turnstileToken, turnstileVerified,
    hasSharedTurnstileVerified, loadTurnstileConfig: loadTurnstileConfigBase,
    renderTurnstile, resetTurnstile, clearTurnstile
  } = useTurnstile()

  const loginConfigReady = ref(false)
  let loginConfigRequestVersion = 0
  const passkeyLoginStage = ref('')
  let passkeyLoginContext = 0
  let passkeyPromptActive = false
  const fetchPasskeyLoginOptions = async (apiIndex, includeTurnstile = true) => {
    const result = await http.postByIndex('/admin/api', { action: 'passkey_login_options' }, apiIndex, {
      autoRedirect: false, includeAuth: false, includeTurnstile, includeTurnstileVerified: false, timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
    })
    if (result.status === 429) throw new Error('passkeyRateLimited')
    if (result.error || !result.data?.options || !result.data?.challengeId) throw new Error(result.error || 'options')
    return result.data
  }
  const preparedPasskeyOptions = createPasskeyLoginOptions(() => fetchPasskeyLoginOptions(selectedApiIndex.value, false))
  const canPreparePasskey = computed(() => loginConfigReady.value && !isLoggedIn.value && passkeyAvailable.value && !turnstileEnabled.value && !turnstileLoginEnabled.value)
  watch(selectedApiIndex, () => {
    loginConfigRequestVersion++
    loginConfigReady.value = false
    loginLoading.value = false
    loginForm.value.password = ''
    dispose()
  }, { flush: 'sync' })
  watch(() => [selectedApiIndex.value, isLoggedIn.value, passkeyAvailable.value, loginConfigReady.value, turnstileEnabled.value, turnstileLoginEnabled.value], () => {
    passkeyLoginContext++
    preparedPasskeyOptions.clear()
    if (passkeyPromptActive) WebAuthnAbortService.cancelCeremony()
    passkeyPromptActive = false
    // Turnstile tokens are single use. Never consume one speculatively: the user
    // may choose password login instead. There is no polling or automatic retry.
    if (canPreparePasskey.value) preparedPasskeyOptions.prepare().catch(() => {})
  }, { flush: 'sync' })
  onScopeDispose(() => {
    loginConfigRequestVersion++
    dispose()
    passkeyLoginContext++
    preparedPasskeyOptions.clear()
    if (passkeyPromptActive) WebAuthnAbortService.cancelCeremony()
  })

  const completeLogin = async () => {
    loginForm.value.password = ''
    isLoggedIn.value = true
    syncApiIndexQuery()
    clearTurnstile()
    turnstileVerified.value = hasSharedTurnstileVerified()
    dispose()
    await loadAdmin()
  }

  const handleLogin = async () => {
    if (!loginConfigReady.value || loginLoading.value) return
    preparedPasskeyOptions.clear()
    loginError.value = ''
    loginLoading.value = true

    if (turnstileLoginEnabled.value && !turnstileToken.value) {
      loginError.value = 'Please complete the verification'
      loginLoading.value = false
      return
    }

    if (turnstileEnabled.value && !turnstileVerified.value && !turnstileToken.value) {
      loginError.value = 'Please complete the verification'
      loginLoading.value = false
      return
    }

    const generation = loginConfigRequestVersion
    const result = await login(loginForm.value.username, loginForm.value.password, turnstileToken.value, selectedApiIndex.value,
      () => generation === loginConfigRequestVersion)
    if (generation !== loginConfigRequestVersion) return
    if (!result.error && result.data?.token) {
      await completeLogin()
    } else {
      loginError.value = result.status === 403 ? '请重新完成验证' :
        !result.status ? '登录请求超时或网络不可用' : trans.value.errorInvalidUsername
      loginForm.value.password = ''
      clearTurnstile()
      resetTurnstile('#admin-turnstile-container')
    }
    loginLoading.value = false
  }

  const handlePasskeyLogin = async () => {
    if (!loginConfigReady.value || loginLoading.value || !passkeyAvailable.value) return
    loginError.value = ''
    if ((turnstileLoginEnabled.value || (turnstileEnabled.value && !turnstileVerified.value)) && !turnstileToken.value) {
      loginError.value = 'Please complete the verification'
      return
    }
    loginLoading.value = true
    const apiIndex = selectedApiIndex.value
    const context = passkeyLoginContext
    try {
      let prepared = canPreparePasskey.value ? preparedPasskeyOptions.take() : null
      if (!prepared) {
        passkeyLoginStage.value = 'preparing'
        if (turnstileToken.value) localStorage.setItem(STORAGE.TURNSTILE_TOKEN, turnstileToken.value)
        if (canPreparePasskey.value) {
          await preparedPasskeyOptions.prepare()
          prepared = preparedPasskeyOptions.take()
        } else {
          prepared = await fetchPasskeyLoginOptions(apiIndex)
        }
      }
      if (context !== passkeyLoginContext) return
      if (!prepared) throw new Error('options')
      passkeyLoginStage.value = 'browser'
      passkeyPromptActive = true
      const credential = await startAuthentication({ optionsJSON: prepared.options })
      if (context !== passkeyLoginContext) return
      passkeyPromptActive = false
      passkeyLoginStage.value = 'verifying'
      const result = await http.postByIndex('/admin/api', {
        action: 'passkey_login_verify', challengeId: prepared.challengeId, credential
      }, apiIndex, { autoRedirect: false, timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS })
      if (context !== passkeyLoginContext) return
      if (result.error || !result.data?.token) throw new Error(result.error || 'authentication')
      localStorage.setItem(STORAGE.JWT_TOKEN, result.data.token)
      await completeLogin()
    } catch (error) {
      if (context !== passkeyLoginContext) return
      loginError.value = error?.message === 'passkeyRateLimited' ? trans.value.passkeyRateLimited : trans.value.passkeyFailed
      clearTurnstile()
      resetTurnstile('#admin-turnstile-container')
    } finally {
      preparedPasskeyOptions.clear()
      passkeyPromptActive = false
      passkeyLoginStage.value = ''
      loginLoading.value = false
    }
  }

  const loadTurnstileConfig = async initial => {
    const version = ++loginConfigRequestVersion
    const apiIndex = selectedApiIndex.value
    loginConfigReady.value = false
    clearTurnstile()
    const ready = await loadTurnstileConfigBase(apiIndex, isMultipleMode.value, loginError, initial)
    if (version !== loginConfigRequestVersion || apiIndex !== selectedApiIndex.value) return
    if (!ready) return
    if (!turnstileSiteKey.value && (turnstileLoginEnabled.value || (turnstileEnabled.value && !turnstileVerified.value))) {
      verification.value = 'failed'
      return
    }
    loginConfigReady.value = true
    if (turnstileSiteKey.value && (turnstileLoginEnabled.value || (turnstileEnabled.value && !turnstileVerified.value))) {
      await nextTick()
      if (version !== loginConfigRequestVersion) return
      try {
        renderTurnstile('#admin-turnstile-container', turnstileSiteKey.value)
      } catch {
        verification.value = 'failed'
        loginConfigReady.value = false
      }
    }
  }

  const handleApiIndexChange = async (newIndex) => {
    selectedApiIndex.value = newIndex
    syncApiIndexQuery()
    await nextTick()
    await loadTurnstileConfig()
  }

  return { loginForm, loginError, loginLoading, loginConfigReady, verification, passkeyLoginStage,
    turnstileEnabled, turnstileLoginEnabled, turnstileSiteKey, turnstileToken, turnstileVerified,
    clearTurnstile, handleLogin, handlePasskeyLogin, handleApiIndexChange, loadTurnstileConfig }
}
