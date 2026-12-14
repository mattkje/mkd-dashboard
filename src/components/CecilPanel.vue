<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { localJson } from '../api.js';
import { bytes, percent } from '../format.js';

// Health of the Cecil pipeline (server/cecil.js): the Pi's VPN and queue, and this server's
// virus scanner that checks every delivery. Asked of this dashboard (which signs in to the Pi), but
// shown only on the Pi's own Apps page: the server the answer names.
const props = defineProps({ server: { type: String, required: true } });
const data = ref(null);
const error = ref('');
let timer;

async function refresh() {
  try {
    data.value = await localJson('/api/cecil');
    error.value = '';
  } catch (err) {
    error.value = err.message;
  }
}
onMounted(() => { refresh(); timer = setInterval(refresh, 20000); });
onUnmounted(() => clearInterval(timer));

const pi = computed(() => data.value?.pi || {});
const local = computed(() => data.value?.local || {});

function ago(iso) {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

const vpn = computed(() => {
  if (!pi.value.configured) return { tone: '', value: 'Not connected', note: 'Set CECIL_URL and CECIL_PASSWORD' };
  if (!pi.value.reachable) return { tone: 'bad', value: 'Pi unreachable', note: pi.value.error };
  const v = pi.value.vpn || {};
  if (!v.connected) return { tone: 'bad', value: 'Down', note: 'Kill switch holds downloads' };
  return { tone: 'good', value: [v.city, v.country].filter(Boolean).join(', ') || 'Connected', note: v.publicIp || '' };
});

const STATES = [['downloading', 'downloading'], ['queued', 'queued'], ['downloaded', 'waiting to deliver'], ['transferring', 'delivering']];
const queue = computed(() => {
  if (!pi.value.reachable) return { tone: '', value: '—', note: '' };
  const parts = STATES.filter(([s]) => pi.value.counts?.[s]).map(([s, label]) => `${pi.value.counts[s]} ${label}`);
  const failed = pi.value.failed?.length;
  return {
    tone: failed ? 'warn' : parts.length ? 'good' : '',
    value: parts.length ? parts[0] : 'Idle',
    note: parts.slice(1).join(' · '),
  };
});

const scanner = computed(() => {
  const s = local.value.scanner;
  if (!s) return { tone: '', value: '—', note: '' };
  if (!s.answering) return { tone: 'bad', value: 'Down', note: 'Deliveries wait' };
  const built = s.signatures?.builtAt;
  const stale = !built || Date.now() - Date.parse(built) > 3 * 86400000;
  return {
    tone: stale || local.value.units?.['clamav-freshclam'] !== 'active' ? 'warn' : 'good',
    value: 'Running',
    note: built ? `Signatures ${ago(built)} old` : 'No signatures',
  };
});

const receiver = computed(() => {
  const state = local.value.units?.['cecil-receiver'];
  if (!state) return { tone: '', value: '—', note: '' };
  const staged = local.value.staged;
  return {
    tone: state === 'active' ? 'good' : 'bad',
    value: state === 'active' ? 'Running' : state,
    note: staged ? `${staged} ${staged === 1 ? 'delivery' : 'deliveries'} arriving` : 'Nothing arriving',
  };
});

const cells = computed(() => [
  { label: 'VPN', ...vpn.value },
  { label: 'Queue', ...queue.value },
  { label: 'Virus scan', ...scanner.value },
  { label: 'Receiver', ...receiver.value },
]);

const LABEL = { queued: 'Queued', downloading: 'Downloading', downloaded: 'Waiting to deliver', transferring: 'Delivering' };
const all = computed(() => [...(pi.value.failed || []), ...(pi.value.active || [])]);
const jobs = computed(() => all.value.slice(0, 6));
const more = computed(() => Math.max(0, all.value.length - jobs.value.length));
</script>

<template>
  <div v-if="data?.enabled && data.serverId === props.server" class="cecil panel">
    <template v-if="data">
      <div class="cells">
        <div v-for="c in cells" :key="c.label" class="cell">
          <span class="label">{{ c.label }}</span>
          <span class="value"><i class="sdot" :class="{ up: c.tone === 'good', down: c.tone === 'bad', warn: c.tone === 'warn' }"></i>{{ c.value }}</span>
          <span class="note muted small ellipsis" :title="c.note">{{ c.note || '\u00a0' }}</span>
        </div>
      </div>

      <ul v-if="data.problems.length" class="problems">
        <li v-for="p in data.problems" :key="p.text" :class="p.tone">{{ p.text }}</li>
      </ul>

      <ul v-if="jobs.length" class="jobs">
        <li v-for="j in jobs" :key="j.id" :class="{ failed: j.state === 'failed' }">
          <span class="name ellipsis" :title="j.name">{{ j.name }}</span>
          <span v-if="j.state === 'failed'" class="state small error-text ellipsis" :title="j.error">Failed</span>
          <span v-else class="state muted small">
            {{ j.paused ? 'Paused' : j.waitReason || LABEL[j.state] }}<template v-if="j.speed && !j.paused"> · {{ bytes(j.speed) }}/s</template>
          </span>
          <span v-if="j.state === 'failed'" class="why muted small ellipsis" :title="j.error">{{ j.error }}</span>
          <span v-else-if="j.progress !== null" class="bar" :title="percent(j.progress)"><i :style="{ width: percent(j.progress) }"></i></span>
        </li>
        <li v-if="more" class="muted small">and {{ more }} more</li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.cecil { max-width: 680px; margin: 0 0 20px; padding: 14px 16px; }
.cells { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px 20px; }
.cell { display: grid; align-content: start; gap: 1px; min-width: 0; }
.label { color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; }
.value { display: flex; align-items: center; gap: 7px; font-weight: 600; }
.value .sdot { width: 7px; height: 7px; }
.sdot.warn { background: var(--warn); }

.problems { display: grid; gap: 4px; margin: 12px 0 0; padding: 10px 0 0; border-top: 1px solid var(--line); list-style: none; font-size: 13px; }
.problems li.bad { color: var(--down); }
.problems li.warn { color: var(--warn); }

.jobs { display: grid; gap: 8px; margin: 12px 0 0; padding: 12px 0 0; border-top: 1px solid var(--line); list-style: none; }
.jobs li { display: grid; grid-template-columns: minmax(0, 1fr) auto 120px; align-items: center; gap: 12px; }
.jobs .name { font-size: 13px; font-weight: 500; }
.bar { height: 4px; border-radius: 99px; background: var(--line); overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--accent); }
.jobs .why { grid-column: 1 / -1; margin-top: -6px; }

@media (max-width: 760px) {
  .cells { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .jobs li { grid-template-columns: minmax(0, 1fr) 80px; }
  .jobs .state { grid-column: 1; grid-row: 2; }
  .jobs .bar { grid-row: 1 / 3; grid-column: 2; }
}
</style>
