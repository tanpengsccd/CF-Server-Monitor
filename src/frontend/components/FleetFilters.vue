<template>
  <div class="fleet-tools" role="search">
    <input type="search" class="toolbar-input" v-model="text" aria-label="搜索主机" placeholder="主机名、标签或分组">
    <button v-for="item in options" :key="item.key" class="btn" type="button"
      :aria-pressed="item.key === filter" @click="$emit('select', item.key)">
      {{ item.title }} <b>{{ item.count }}</b>
    </button>
  </div>
</template>
<script setup>
const text = defineModel({ type: String })
defineProps({ options: Array, filter: String })
defineEmits(['select'])
</script>
