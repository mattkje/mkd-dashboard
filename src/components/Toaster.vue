<script setup>
import { dismiss, toasts } from '../toast.js';
import { MkdToast } from 'mkd-ui';
</script>

<template>
  <div class="toaster" role="status" aria-live="polite">
    <TransitionGroup name="toast">
      <MkdToast
        v-for="t in toasts"
        :key="t.id"
        class="toast-item"
        :variant="t.kind === 'error' ? 'danger' : 'success'"
        @dismiss="dismiss(t.id)"
      >{{ t.message }}</MkdToast>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toaster {
  position: fixed;
  right: 16px;
  bottom: calc(16px + env(safe-area-inset-bottom));
  z-index: 50;
  display: grid;
  justify-items: end;
  gap: 8px;
  max-width: min(420px, calc(100vw - 32px));
  pointer-events: none;
}
.toast-item { pointer-events: auto; }
.toast-enter-active, .toast-leave-active { transition: opacity 0.2s, transform 0.2s; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(8px); }
@media (max-width: 560px) {
  /* Above the bottom tab bar. */
  .toaster { bottom: calc(76px + env(safe-area-inset-bottom)); left: 16px; justify-items: stretch; }
}
</style>
