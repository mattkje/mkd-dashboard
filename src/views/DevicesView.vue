<script setup>
import { computed, onMounted, onUnmounted } from 'vue';
import { RouterLink } from 'vue-router';
import DeviceBadges from '../components/DeviceBadges.vue';
import EmptyState from '../components/EmptyState.vue';
import { deviceView, devices, loadSaved, loadSummary, loadUnsaved } from '../deviceCache.js';
import { fallback, thumb } from '../pictures.js';

// Saved devices show at once (devices.json); each one's live state loads on its own.
let timer;

const list = computed(() => [...(devices.saved || []), ...devices.extra].map((d) => deviceView(d.id)));

async function refresh() {
  const saved = await loadSaved();
  await Promise.all([...saved.map((d) => loadSummary(d.id)), loadUnsaved()]);
}

// Spinner only until the first answer; later refreshes update quietly.
const loading = (d) => devices.loading[d.id] && !(d.id in devices.summary);
onMounted(() => { refresh(); timer = setInterval(refresh, 15000); });
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <div class="devices-page">
    <div class="page-head">
      <div>
        <h1 class="title">Devices</h1>
        <p class="muted small">Headsets, consoles, cameras and Apple TVs this machine can reach.</p>
      </div>
      <button type="button" class="btn small" @click="refresh">Refresh</button>
    </div>

    <div v-if="!devices.saved" class="list">
      <div v-for="n in 3" :key="n" class="skeleton card-skeleton"></div>
    </div>
    <EmptyState v-else-if="!list.length" title="No devices" text="Connect a device with USB, or add it to devices.json." />
    <div v-else class="list">
      <RouterLink v-for="d in list" :key="d.id" :to="`/devices/${encodeURIComponent(d.id)}`" class="device" :class="{ offline: d.online === false }">
        <div class="picture">
          <img v-if="d.image" :src="thumb(d.image)" alt="" @error="fallback">
          <svg v-else viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/></svg>
        </div>
        <div class="info">
          <strong class="name">{{ d.name }}</strong>
          <span class="muted small">{{ [d.model, d.android ? `Android ${d.android}` : d.os].filter(Boolean).join(' · ') || ' ' }}</span>
          <DeviceBadges :device="d" :loading="loading(d)" />
        </div>
        <div v-if="d.online && Number.isFinite(d.battery)" class="battery" :class="{ low: d.battery < 20, charging: d.charging }" :title="d.charging ? 'Charging' : 'Battery'">
          <span class="cell"><i :style="{ width: `${d.battery}%` }"></i></span>
          <span class="small">{{ d.battery }}%</span>
          <svg v-if="d.charging" viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>
        </div>
        <svg class="chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
      </RouterLink>
    </div>
  </div>
</template>

<style scoped>
.title { margin: 0 0 2px; font-size: 24px; font-weight: 600; letter-spacing: -0.025em; }
.list { display: grid; gap: 12px; margin-top: 20px; }
.card-skeleton { height: 132px; }
.device {
  display: flex;
  align-items: center;
  gap: 20px;
  padding: 16px 20px 16px 16px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--card);
  color: inherit;
  text-decoration: none;
  transition: border-color 0.15s, background 0.15s;
}
.device:hover { border-color: var(--line-strong); background: var(--hover); }
.device.offline .picture img { filter: grayscale(1); opacity: 0.55; }
/* The image is pinned to the box, so pictures of any shape scale down inside it. */
.picture { position: relative; display: grid; flex: none; place-items: center; width: 150px; height: 100px; }
.picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.picture svg { width: 48px; height: 48px; color: var(--muted); stroke-width: 1.4; }
.info { display: grid; flex: 1; gap: 3px; min-width: 0; }
.name { font-size: 17px; font-weight: 600; }
.battery { display: flex; flex: none; align-items: center; gap: 8px; color: var(--muted); }
.battery svg { width: 14px; height: 14px; color: var(--warn); }
.cell { position: relative; width: 34px; height: 16px; padding: 2px; border: 1.5px solid var(--line-strong); border-radius: 5px; box-sizing: border-box; }
.cell::after { content: ""; position: absolute; top: 4px; right: -4px; width: 2px; height: 5px; border-radius: 0 2px 2px 0; background: var(--line-strong); }
.cell i { display: block; height: 100%; border-radius: 2px; background: var(--up); }
.battery.low .cell i { background: var(--down); }
.chevron { flex: none; width: 18px; height: 18px; color: var(--muted); }
@media (max-width: 560px) {
  .device { gap: 12px; padding: 12px; }
  .picture { width: 88px; height: 64px; }
  .battery .small { display: none; }
}
</style>
