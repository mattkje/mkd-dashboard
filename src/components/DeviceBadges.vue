<script setup>
import { computed } from 'vue';

// A device's state as a row of small icons, each with a tooltip: how it's connected (USB, Wi-Fi,
// SSH, web), a warning or error when something needs attention, and what it can do right now.
const props = defineProps({ device: { type: Object, required: true }, loading: Boolean });

const ICONS = {
  usb: ['<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>'],
  wifi: ['<path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.86a10 10 0 0 1 14 0"/><path d="M8.5 16.43a5 5 0 0 1 7 0"/>'],
  ssh: ['<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>'],
  web: ['<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>'],
  warning: ['<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'],
  error: ['<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>'],
  offline: ['<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>'],
  screen: ['<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>'],
  remote: ['<rect x="7" y="2" width="10" height="20" rx="3"/><circle cx="12" cy="8" r="2"/><path d="M12 14h.01"/><path d="M12 17.5h.01"/>'],
  gamepad: ['<path d="M6 11h4"/><path d="M8 9v4"/><path d="M15 12h.01"/><path d="M18 10h.01"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59C2.6 9.42 2 14.46 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.41-1.41A2 2 0 0 1 9.83 16h4.34a2 2 0 0 1 1.41.59L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.55-.6-6.58-.69-7.26A4 4 0 0 0 17.32 5z"/>'],
  asleep: ['<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'],
};

const CONNECTION = { usb: 'Connected over USB', wifi: 'Connected over Wi-Fi', web: 'Online (web dashboard)' };

const badges = computed(() => {
  const d = props.device;
  const out = [];
  if (d.unauthorized) {
    out.push({ icon: 'warning', tone: 'warn', tip: 'Waiting for USB debugging approval: put on the headset and accept the prompt' });
  } else if (d.online) {
    const tip = d.via === 'ssh' ? `Connected over SSH via ${(d.route || '').split(' → ')[0]}` : CONNECTION[d.via] || 'Connected';
    out.push({ icon: d.via in ICONS ? d.via : 'wifi', tone: 'up', tip: d.address && d.via === 'wifi' ? `${tip} (${d.address})` : tip });
    if (d.error) out.push({ icon: 'warning', tone: 'warn', tip: d.error });
  } else if (d.error) {
    out.push({ icon: 'error', tone: 'down', tip: d.error });
  } else {
    out.push({ icon: 'offline', tone: 'off', tip: 'Not connected' });
  }
  if (!d.online) return out;
  // What it can do right now.
  const f = d.features || [];
  if (d.awake === false) out.push({ icon: 'asleep', tone: 'info', tip: d.kind === 'playstation' ? 'Rest mode' : 'Asleep' });
  if (f.includes('screen')) out.push({ icon: 'screen', tone: 'info', tip: 'Live screen' });
  if (f.includes('remote')) out.push({ icon: 'remote', tone: 'info', tip: 'Remote control' });
  if (f.includes('controls')) out.push({ icon: 'gamepad', tone: 'info', tip: 'Controls over Wi-Fi' });
  return out;
});
</script>

<template>
  <span class="badges">
    <span v-if="loading" class="badge info" data-tip="Checking…"><span class="spinner"></span></span>
    <template v-else>
      <span v-for="b in badges" :key="b.icon" class="badge" :class="b.tone" :data-tip="b.tip" :aria-label="b.tip" role="img">
        <!-- eslint-disable-next-line vue/no-v-html -->
        <svg viewBox="0 0 24 24" aria-hidden="true" v-html="ICONS[b.icon][0]"></svg>
      </span>
    </template>
  </span>
</template>

<style scoped>
.badges { display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; }
.badge {
  position: relative;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--bg);
  color: var(--muted);
}
.badge svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.badge.up { background: color-mix(in srgb, var(--up) 16%, transparent); color: var(--up); }
.badge.warn { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
.badge.down { background: color-mix(in srgb, var(--down) 16%, transparent); color: var(--down); }
.badge.off { color: var(--muted); }
/* Tooltip */
.badge::after {
  content: attr(data-tip);
  position: absolute;
  top: 50%;
  left: calc(100% + 8px);
  z-index: 20;
  width: max-content;
  max-width: 280px;
  padding: 6px 9px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--menu, var(--card));
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
  color: var(--text, inherit);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.35;
  white-space: normal;
  pointer-events: none;
  opacity: 0;
  transform: translate(-4px, -50%);
  transition: opacity 0.12s, transform 0.12s;
}
.badge:hover::after { opacity: 1; transform: translate(0, -50%); }
.spinner { width: 11px; height: 11px; border: 2px solid var(--line-strong); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
