<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import EmptyState from '../components/EmptyState.vue';
import LanDevices from '../components/LanDevices.vue';
import { localJson } from '../api.js';
import { fallback, thumb } from '../pictures.js';
import { state } from '../store.js';
import { toast } from '../toast.js';

// Two views: the tailnet, as `tailscale status` on this machine sees it (server/tailscale.js),
// and the local network this machine is on (components/LanDevices.vue). ?view=lan picks the second.
// Another server (its agent) gets only the local network view: its own LAN; the tailnet is this one's.
const route = useRoute();
const router = useRouter();
const remote = computed(() => Boolean(state.server));
const serverName = computed(() => state.servers.find((s) => s.id === state.server)?.name || state.server);
const view = computed(() => (remote.value || route.query.view === 'lan' ? 'lan' : 'tailnet'));
const setView = (v) => router.replace({ query: { ...route.query, view: v === 'lan' ? 'lan' : undefined } });

const data = ref(null);
const error = ref('');
const query = ref('');
const filter = ref('all');
const showShared = ref(false);
let timer;

async function refresh() {
  try {
    data.value = await localJson('/api/tailscale');
    error.value = data.value.available ? '' : data.value.error;
  } catch (err) {
    error.value = err.message;
  }
}
// The tailnet list refreshes only while it's shown.
function startTailnet() {
  clearInterval(timer);
  if (view.value !== 'tailnet') return;
  refresh();
  timer = setInterval(refresh, 15000);
}
onMounted(startTailnet);
watch(view, startTailnet);
onUnmounted(() => clearInterval(timer));

const DAY = 86400000;
const SOON = 14 * DAY;
const OS = { linux: 'Linux', windows: 'Windows', android: 'Android', macOS: 'macOS', iOS: 'iOS', tvOS: 'tvOS' };
const osName = (os) => OS[os] || os || 'Unknown';

const time = (iso) => (iso ? Date.parse(iso) : null);
const expiresIn = (m) => (m.keyExpiry ? time(m.keyExpiry) - Date.now() : null);
const isExpired = (m) => m.expired || (m.keyExpiry && expiresIn(m) <= 0);

const own = computed(() => (data.value?.machines || []).filter((m) => !m.shared));
const shared = computed(() => (data.value?.machines || []).filter((m) => m.shared));
const counts = computed(() => ({
  all: own.value.length,
  online: own.value.filter((m) => m.online).length,
  expired: own.value.filter(isExpired).length,
}));

// This machine first, then online ones, then by when they were last seen.
const rank = (m) => (m.self ? 2 : m.online ? 1 : 0);
const machines = computed(() => {
  const q = query.value.trim().toLowerCase();
  return (showShared.value ? [...own.value, ...shared.value] : own.value)
    .filter((m) => filter.value === 'all' || (filter.value === 'online' ? m.online : isExpired(m)))
    .filter((m) => !q || [m.name, m.hostName, m.os, osName(m.os), ...m.addresses].some((v) => v.toLowerCase().includes(q)))
    .sort((a, b) => rank(b) - rank(a) || (time(b.lastSeen) || 0) - (time(a.lastSeen) || 0) || a.name.localeCompare(b.name));
});

const short = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const withYear = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function seen(m) {
  if (m.online) return 'Connected';
  const t = time(m.lastSeen);
  if (!t) return '—';
  const date = new Date(t);
  if (Date.now() - t < DAY) return `${short.format(date)}, ${clock.format(date)}`;
  return date.getFullYear() === new Date().getFullYear() ? short.format(date) : withYear.format(date);
}
const fullDate = (iso) => (iso ? full.format(new Date(iso)) : '');

function expiry(m) {
  if (m.shared) return null;
  if (!m.keyExpiry) return { text: 'Expiry disabled', tone: '' };
  if (isExpired(m)) return { text: `Expired ${withYear.format(new Date(m.keyExpiry))}`, tone: 'bad' };
  const left = expiresIn(m);
  if (left < SOON) {
    const days = Math.max(1, Math.round(left / DAY));
    return { text: `Expires in ${days} day${days === 1 ? '' : 's'}`, tone: 'warn' };
  }
  return null;
}

function connection(m) {
  if (m.self) return 'This machine';
  if (!m.online) return '';
  return m.connection === 'direct' ? 'Direct' : m.relay ? `Relay (${m.relay})` : 'Relay';
}

// The OS host name, when it says more than the machine name ("Matti’s Mac Pro", not "JVTVX7F490").
const slug = (text) => text.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const showHostName = (m) => !m.shared && m.hostName && m.hostName !== 'localhost' && slug(m.hostName) !== m.name;

async function copy(address) {
  try {
    await navigator.clipboard.writeText(address);
    toast(`Copied ${address}`);
  } catch {
    toast('Could not copy', 'error');
  }
}
</script>

<template>
  <div class="network-page">
    <div class="page-head">
      <div>
        <h1 class="title">Network</h1>
        <p v-if="view === 'lan'" class="muted small">Devices on the local network {{ remote ? serverName : 'this server' }} is connected to.</p>
        <p v-else class="muted small">
          Machines on your tailnet<template v-if="data?.dnsSuffix"> ({{ data.dnsSuffix }})</template>, as this server sees them.
        </p>
      </div>
      <div class="head-actions">
        <div v-if="!remote" class="seg" role="tablist" aria-label="Network">
          <button type="button" role="tab" :aria-selected="view === 'tailnet'" :class="{ on: view === 'tailnet' }" @click="setView('tailnet')">Tailnet</button>
          <button type="button" role="tab" :aria-selected="view === 'lan'" :class="{ on: view === 'lan' }" @click="setView('lan')">Local network</button>
        </div>
        <MkdButton size="sm" v-if="view === 'tailnet'" @click="refresh">Refresh</MkdButton>
      </div>
    </div>

    <LanDevices v-if="view === 'lan'" />
    <EmptyState v-else-if="error" error title="Tailscale isn’t available" :text="error" />
    <div v-else-if="!data" class="skeleton" style="height: 420px"></div>
    <template v-else>
      <div v-for="h in data.health" :key="h" class="banner bad small">{{ h }}</div>

      <div class="toolbar">
        <label class="search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input v-model="query" type="search" class="input" placeholder="Search by name, OS, address…" autocomplete="off" spellcheck="false">
        </label>
        <div class="seg" role="tablist" aria-label="Show">
          <button v-for="f in ['all', 'online', 'expired']" :key="f" type="button" role="tab" :aria-selected="filter === f" :class="{ on: filter === f }" @click="filter = f">
            {{ f[0].toUpperCase() + f.slice(1) }} <span class="n">{{ counts[f] }}</span>
          </button>
        </div>
      </div>

      <div class="meta">
        <span class="pill">{{ machines.length }} machine{{ machines.length === 1 ? '' : 's' }}</span>
        <label v-if="shared.length" class="shared-toggle muted small">
          <input v-model="showShared" type="checkbox"> Include {{ shared.length }} shared with you
        </label>
      </div>

      <div class="table" role="table">
        <div class="row head" role="row">
          <span role="columnheader">Machine</span>
          <span role="columnheader">Address</span>
          <span role="columnheader">OS</span>
          <span role="columnheader">Last seen</span>
        </div>
        <div v-for="m in machines" :key="m.id" class="row" :class="{ offline: !m.online }" role="row">
          <div class="machine" role="cell">
            <div class="pic">
              <img v-if="m.picture" :src="thumb(m.picture)" alt="" @error="fallback">
              <svg v-else viewBox="0 0 24 24" aria-hidden="true">
                <template v-if="['iOS', 'android'].includes(m.os)"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></template>
                <template v-else-if="['macOS', 'windows'].includes(m.os)"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M2 20h20"/></template>
                <template v-else-if="m.os === 'tvOS'"><rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M8 21h8"/></template>
                <template v-else><rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/></template>
              </svg>
            </div>
            <div class="who">
              <strong class="ellipsis" :title="m.dnsName || m.hostName">{{ m.shared ? m.hostName === 'device-of-shared-to-user' ? 'Shared device' : m.hostName : m.name }}</strong>
              <span v-if="showHostName(m)" class="muted small ellipsis">{{ m.hostName }}</span>
              <span class="tags">
                <span v-if="m.self" class="chip">This machine</span>
                <span v-if="m.shared" class="chip">Shared with you</span>
                <span v-if="m.exitNode" class="chip">Exit node</span>
                <span v-else-if="m.exitNodeOption" class="chip">Offers exit node</span>
                <span v-if="expiry(m)" class="chip" :class="expiry(m).tone" :title="m.keyExpiry ? `Key expiry: ${fullDate(m.keyExpiry)}` : ''">{{ expiry(m).text }}</span>
              </span>
            </div>
          </div>
          <div class="addr" role="cell">
            <button v-if="m.addresses[0]" type="button" class="copy" :title="`Copy ${m.addresses[0]}`" @click="copy(m.addresses[0])">
              <span class="mono">{{ m.addresses[0] }}</span>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>
            </button>
            <span v-if="connection(m)" class="muted small">{{ connection(m) }}</span>
          </div>
          <div class="os" role="cell">{{ m.shared ? '' : osName(m.os) }}</div>
          <div class="seen" role="cell" :title="m.lastSeen ? `Last seen ${fullDate(m.lastSeen)}` : ''">
            <i class="sdot" :class="{ up: m.online }"></i>{{ seen(m) }}
          </div>
        </div>
        <p v-if="!machines.length" class="none muted">No machines match.</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.title { margin: 0 0 2px; font-size: 24px; font-weight: 600; letter-spacing: -0.025em; }
.page-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
.head-actions { display: flex; align-items: center; gap: 8px; }
.page-head p { margin: 0; }

.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
.toolbar .search { flex: 1; min-width: 220px; }
.toolbar .search .input { padding-left: 34px; }
.seg { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--side); }
.seg button { height: 28px; padding: 0 10px; border: 0; border-radius: 4px; background: none; color: var(--muted); font-size: 13px; font-weight: 500; cursor: pointer; }
.seg button.on { background: var(--card); color: var(--text); box-shadow: 0 0 0 1px var(--line), var(--shadow-btn); }
.seg .n { margin-left: 2px; opacity: 0.7; font-variant-numeric: tabular-nums; }

.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; margin-bottom: 18px; }
.pill { padding: 3px 8px; border: 1px solid var(--line); border-radius: 99px; font-size: 12px; font-weight: 500; }
.shared-toggle { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }

/* Tailscale's machine table: uppercase header, a rule between rows, no outer box. */
.table { display: grid; }
.row {
  display: grid;
  grid-template-columns: minmax(0, 2.2fr) minmax(0, 1.4fr) minmax(0, 0.8fr) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
  padding: 14px 2px;
  border-bottom: 1px solid var(--line);
}
.row.head { padding: 8px 2px; color: var(--muted); font-size: 12px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; }
.row:not(.head):hover { background: color-mix(in srgb, var(--text) 2.5%, transparent); }

.machine { display: flex; gap: 12px; min-width: 0; }
.pic { display: grid; flex: none; place-items: center; width: 36px; height: 28px; color: var(--muted); }
.pic img { width: 100%; height: 100%; object-fit: contain; }
.pic svg { width: 20px; height: 20px; stroke-width: 1.6; }
.who { display: grid; gap: 1px; min-width: 0; }
.who strong { font-weight: 600; }
.tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.tags:empty { display: none; }
.chip.bad { border-color: color-mix(in srgb, var(--down) 40%, var(--line)); color: var(--down); }

.addr { display: grid; justify-items: start; gap: 1px; }
.copy { display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; color: var(--text); cursor: pointer; }
.copy svg { width: 13px; height: 13px; color: var(--muted); opacity: 0; transition: opacity 0.15s; }
.copy:hover svg, .copy:focus-visible svg { opacity: 1; }
.mono { font-variant-numeric: tabular-nums; }

.seen { display: flex; align-items: center; gap: 7px; white-space: nowrap; }
.seen .sdot { width: 7px; height: 7px; }
.offline .who strong { color: var(--muted); }

.none { margin: 24px 0; text-align: center; }

@media (max-width: 760px) {
  .row { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; }
  .row.head { display: none; }
  .addr { grid-column: 1; padding-left: 48px; }
  .os { display: none; }
  .seen { grid-column: 2; grid-row: 1; }
}
</style>
