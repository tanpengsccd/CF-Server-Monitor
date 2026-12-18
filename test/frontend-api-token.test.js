import test from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, nextTick, reactive, ref } from 'vue'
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
