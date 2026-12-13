<template>
  <div>
    <router-view :key="$route.name === 'Server' ? $route.fullPath : $route.name" />
  </div>
</template>

<script setup>
import { onMounted, onUnmounted } from 'vue'
import { useTheme } from './composables/useTheme'

const { initTheme } = useTheme()

initTheme()

function closeTopDialog(event) {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  const dialogs = [...document.querySelectorAll('.modal-overlay.active, .theme-config-overlay')]
  const top = dialogs.sort((a, b) => (Number(getComputedStyle(a).zIndex) || 0) - (Number(getComputedStyle(b).zIndex) || 0)).pop()
  const close = top?.querySelector('.modal-close, [data-dismiss]')
  if (close) {
    event.preventDefault()
    close.click()
  }
}
onMounted(() => window.addEventListener('keydown', closeTopDialog))
onUnmounted(() => window.removeEventListener('keydown', closeTopDialog))
</script>