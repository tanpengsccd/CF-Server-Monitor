import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { compileScript, parse } from 'vue/compiler-sfc'
import { computed, effectScope, nextTick, onScopeDispose, reactive, ref, watch } from 'vue'
import { resolveAdminEntryUrl } from '../src/frontend/router/adminEntryUrl.js'
import { parseTokenPrefill, useApiTokenDeepLink } from '../src/frontend/views/admin/composables/useApiTokenDeepLink.js'
import { getApiTokenUrls } from '../src/frontend/utils/apiTokenUrls.js'
import { copyTextToClipboard } from '../src/frontend/utils/clipboard.js'

test('only explicit create_token accepts a bounded safe name and exact full scope', () => {
  const action = 'create_token'
  for (const invalid of [undefined, 'api_token_create', [action]]) {
    assert.equal(parseTokenPrefill({ action: invalid }), null)
  }
  for (const name of ['', '   ', ['x'], '<script>', 'a\nb', 'A\u202eB']) {
    assert.deepEqual(parseTokenPrefill({ action, name, scope: ['full'] }), { name: 'uTools CFSM', scope: 'read' })
  }
  assert.deepEqual(parseTokenPrefill({ action, name: '  测试-1.0_工具  ', scope: 'full' }), {
    name: '测试-1.0_工具', scope: 'full'
  })
  assert.deepEqual(parseTokenPrefill({ action, name: 'a'.repeat(100), scope: 'FULL' }), {
    name: 'a'.repeat(64), scope: 'read'
  })
})

test('admin entry preserves token query through login and consumes action only after prefill and validation', async t => {
  const url = new URL('https://panel.example.com/admin?tab=api_tokens&action=create_token&scope=read&name=uTools%20CFSM&apiIndex=1')
  const target = resolveAdminEntryUrl(url)
  const query = Object.fromEntries(new URLSearchParams(target.split('?')[1]))
  const route = reactive({ path: '/admin', query })
  const activeTab = ref('servers')
  const isLoggedIn = ref(false)
  const settingsReady = ref(false)
  const replacements = []
  const router = { replace: to => replacements.push(to) }
  const scope = effectScope()
  t.after(() => scope.stop())
  const link = scope.run(() => useApiTokenDeepLink({ route, router, activeTab, isLoggedIn, settingsReady }))
  assert.equal(link.prefill.value, null)
  assert.equal(activeTab.value, 'servers')
  assert.deepEqual(replacements, [])
  isLoggedIn.value = true
  await nextTick()
  assert.equal(activeTab.value, 'apiMcp')
  assert.deepEqual(link.prefill.value, { name: 'uTools CFSM', scope: 'read' })
  assert.equal(route.query.action, 'create_token')
  link.consume()
  await nextTick()
  assert.deepEqual(replacements, [])
  settingsReady.value = true
  await nextTick()
  assert.deepEqual(replacements, [{ path: '/admin', query: {
    tab: 'api_tokens', scope: 'read', name: 'uTools CFSM', apiIndex: '1'
  } }])
  route.query = replacements[0].query
  await nextTick()
  assert.equal(link.prefill.value, null)
})

test('panel URLs exclude admin path and query, clipboard writes exact values', async t => {
  const root = 'https://panel.example.com'
  const urls = getApiTokenUrls(root + '/admin#/admin?tab=api_tokens')
  assert.deepEqual(urls, { root, rest: root + '/api/v1/servers', mcp: root + '/mcp' })
  const copied = []
  const clipboard = { writeText: async text => copied.push(text) }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard } })
  globalThis.window = { location: new URL(root) }
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
    delete globalThis.navigator
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
  })
  const values = [...Object.values(urls), 'demo_token_placeholder']
  for (const value of values) assert.equal(await copyTextToClipboard(value), true)
  assert.deepEqual(copied, values)
  clipboard.writeText = async () => { throw new Error('denied') }
  let removed = false
  globalThis.document = {
    createElement: () => ({ style: {}, setAttribute() {}, select() {} }),
    body: { appendChild() {}, removeChild() { removed = true } },
    execCommand: () => false
  }
  assert.equal(await copyTextToClipboard(root), false)
  assert.equal(removed, true)
})

test('ApiTokenManager displays amber warning banner for scope=full, focuses password on prefill, and enforces Tier 2 password gate', async t => {
  const sfcSource = fs.readFileSync(
    new URL('../src/frontend/views/admin/components/ApiTokenManager.vue', import.meta.url),
    'utf8'
  )
  const { descriptor } = parse(sfcSource)
  const templateContent = descriptor.template?.content || ''

  // Template renders amber full-scope warning banner when scope === 'full' and keeps password gate
  assert.match(templateContent, /v-if="scope === 'full'"[^>]*class="api-token-scope-warning"/)
  assert.match(templateContent, /trans\.apiTokenFullScopeWarningTitle/)
  assert.match(templateContent, /trans\.apiTokenFullScopeWarningBody/)
  assert.match(templateContent, /ref="passwordInput"[^>]*id="api-token-password"/)
  assert.match(templateContent, /:disabled="busy \|\| !name \|\| !password"/)

  const compiled = compileScript(descriptor, { id: 'api-token-manager-test' }).content
  const createComponent = new Function('dependencies', `
    const { computed, nextTick, onScopeDispose, ref, watch, http, getApiBases, getApiTokenUrls, copyTextToClipboard } = dependencies
    ${compiled.replace(/^import .* from ['"].*['"]\s*$/gm, '').replace('export default', 'return')}
  `)

  const previousWindow = globalThis.window
  globalThis.window = { location: { origin: 'https://panel.example.com' } }
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  })

  const httpCalls = []
  const component = createComponent({
    computed, nextTick, onScopeDispose, ref, watch,
    http: {
      async postByIndex(path, data, index) {
        httpCalls.push({ path, data, index })
        if (data.action === 'api_token_list') return { data: { tokens: [], env_key_configured: false } }
        if (data.action === 'audit_log_list') return { data: { logs: [] } }
        return { data: { token: 'demo_created_token_placeholder' } }
      }
    },
    getApiBases: () => ['https://panel.example.com'],
    getApiTokenUrls,
    copyTextToClipboard: async () => true
  })

  let prefilledCount = 0
  const props = reactive({
    prefill: null,
    trans: new Proxy({}, { get: (_, key) => String(key) }),
    apiIndex: 0,
    activeTab: 'apiMcp'
  })

  const scope = effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => component.setup(props, {
    emit(event) { if (event === 'prefilled') prefilledCount++ },
    expose() {}
  }))

  let focused = ''
  let scrolled = ''
  state.nameInput.value = {
    focus() { focused = 'name' },
    scrollIntoView() { scrolled = 'name' }
  }
  state.passwordInput.value = {
    focus() { focused = 'password' },
    scrollIntoView() { scrolled = 'password' }
  }

  // Deep link with scope=full and prefilled name focuses password input directly and leaves password empty
  props.prefill = { name: 'uTools CFSM Write', scope: 'full' }
  await nextTick()
  await nextTick()
  assert.equal(state.name.value, 'uTools CFSM Write')
  assert.equal(state.scope.value, 'full')
  assert.equal(state.password.value, '')
  assert.equal(focused, 'password')
  assert.equal(scrolled, 'password')
  assert.equal(prefilledCount, 1)

  // Tier 2 password gate: create() refuses to send request while password is empty
  const callsBeforeCreate = httpCalls.length
  await state.create()
  assert.equal(httpCalls.length, callsBeforeCreate, 'must not issue api_token_create without admin password')

  // Once admin manually enters password, create() submits with scope=full and clears password afterward
  state.password.value = 'AdminSecret!2026'
  await state.create()
  const createCall = httpCalls.find(c => c.data.action === 'api_token_create')
  assert.ok(createCall)
  assert.equal(createCall.data.name, 'uTools CFSM Write')
  assert.equal(createCall.data.scope, 'full')
  assert.equal(createCall.data.password, 'AdminSecret!2026')
  assert.equal(state.password.value, '')
})
