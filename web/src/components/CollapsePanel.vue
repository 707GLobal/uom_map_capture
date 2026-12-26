<script setup lang="ts">
const props = defineProps<{ open: boolean }>()
</script>

<template>
  <div class="collapse-panel" :class="{ 'is-open': props.open }" :aria-hidden="!props.open" :inert="!props.open">
    <div class="collapse-inner">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.collapse-panel {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition: grid-template-rows 200ms ease, opacity 160ms ease;
}

.collapse-panel.is-open {
  grid-template-rows: 1fr;
  opacity: 1;
}

.collapse-inner {
  min-height: 0;
  overflow: hidden;
}
</style>
