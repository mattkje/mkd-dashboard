<script setup>
// A centered message for "nothing here" and "can't load this" states.
// Built on mkd-ui's MkdEmptyState; keeps this app's dashed-border look and error icon.
import { MkdEmptyState } from 'mkd-ui';

defineProps({
  title: String,
  text: String,
  error: Boolean,
});
</script>

<template>
  <MkdEmptyState class="dash-empty" :class="{ error }" :title="title" :description="text">
    <template #icon>
      <svg viewBox="0 0 24 24" aria-hidden="true" class="es-icon">
        <template v-if="error"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.5"/></template>
        <template v-else><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16"/></template>
      </svg>
    </template>
    <template v-if="$slots.default" #action><slot /></template>
  </MkdEmptyState>
</template>

<style scoped>
.dash-empty {
  border: 1px dashed var(--line-strong);
  border-radius: var(--r);
}
.es-icon {
  width: 28px;
  height: 28px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.dash-empty.error :deep(.mkd-empty__icon) { color: var(--down); }
</style>
