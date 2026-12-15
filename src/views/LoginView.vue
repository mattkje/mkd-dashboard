<script setup>
import { onMounted, ref } from 'vue';
import { post } from '../api.js';
import { state } from '../store.js';
import { MkdLoginCard, MkdInput, MkdButton } from 'mkd-ui';

const password = ref('');
const error = ref('');
const busy = ref(false);
const input = ref(null);

onMounted(() => input.value?.$el?.querySelector('input')?.focus());

async function login() {
  error.value = '';
  busy.value = true;
  try {
    await post('/api/login', { password: password.value });
    password.value = '';
    state.session.authed = true;
  } catch (err) {
    error.value = err.message;
    input.value?.$el?.querySelector('input')?.select();
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <MkdLoginCard
    class="login-page"
    title="MKD"
    subtitle="Sign in to the control panel"
    @submit="login"
  >
    <template #logo><img src="/logo.svg" alt=""></template>

    <p v-if="!state.session.enabled" class="error-text">Login is disabled: ADMIN_PASSWORD is not set on the server.</p>
    <template v-else>
      <MkdInput
        ref="input"
        v-model="password"
        type="password"
        placeholder="Password"
        label="Password"
        autocomplete="current-password"
        :error="error || undefined"
      />
      <MkdButton type="submit" variant="primary" block :loading="busy" :disabled="!password">
        {{ busy ? 'Signing in…' : 'Sign in' }}
      </MkdButton>
    </template>
  </MkdLoginCard>
</template>

<style scoped>
.login-page { min-height: calc(100vh - 112px); }
.error-text { min-height: 1.4em; margin: 0; color: var(--down); font-size: 13px; text-align: center; }
</style>
