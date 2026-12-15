<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref } from 'vue';
import DeviceTerminal from './DeviceTerminal.vue';
import EmptyState from './EmptyState.vue';
import { getJson, post } from '../api.js';
import { fallback, thumb } from '../pictures.js';
import { state } from '../store.js';
import { toast } from '../toast.js';

// Devices on the local network (server/lan.js): a scan finds them, then each one has actions.
// Requests go to the shown server (its agent scans its own LAN), like the other per-server pages.
const data = ref(null);
const error = ref('');
const query = ref('');
const filter = ref('online');
const open = ref('');
// Per device: the action that's running, and the last result of each action.
const busy = reactive({});
const results = reactive({});
const sshUser = reactive({});
const renaming = ref('');
const newLabel = ref('');
const terminal = ref(null);
const sheet = ref(null);
let timer;

async function refresh() {
  try {
    data.value = await getJson('/api/lan');
    error.value = '';
  } catch (err) {
    error.value = err.message;
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, data.value?.scan.running ? 1000 : 30000);
}

async function scan() {
  try {
    data.value = await post('/api/lan/scan');
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
}

onMounted(async () => {
  await refresh();
  if (data.value && !data.value.lastScan && !data.value.scan.running) scan();
});
onUnmounted(() => clearTimeout(timer));

// ---------- list ----------

const ICONS = {
  router: '<rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 16.5h.01M11 16.5h.01M8 13V9M16 13V9M5.5 6.5a9 9 0 0 1 13 0M8.5 9a5 5 0 0 1 7 0"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  tablet: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M11 18h2"/>',
  computer: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M2 20h20"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  nas: '<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M9 7h6M9 11h6M12 17h.01"/>',
  tv: '<rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M8 21h8"/>',
  console: '<path d="M6 9h12a3 3 0 0 1 3 3v2a3 3 0 0 1-5.2 2L14 14h-4l-1.8 2A3 3 0 0 1 3 14v-2a3 3 0 0 1 3-3Z"/><path d="M8 11v2M7 12h2M16 11.5h.01M17.5 13h.01"/>',
  printer: '<path d="M7 9V3h10v6M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2"/><rect x="7" y="14" width="10" height="7" rx="1"/>',
  camera: '<path d="M3 8a2 2 0 0 1 2-2h2l1.5-2h7L17 6h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><circle cx="12" cy="12.5" r="3.5"/>',
  speaker: '<rect x="6" y="2" width="12" height="20" rx="2"/><circle cx="12" cy="14" r="3.5"/><path d="M12 6.5h.01"/>',
  iot: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3Z"/>',
  unknown: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7M12 17h.01"/>',
};

// Short labels for the port chips in the list.
const PORT_LABELS = {
  21: 'FTP', 22: 'SSH', 23: 'Telnet', 53: 'DNS', 80: 'HTTP', 139: 'NetBIOS', 443: 'HTTPS', 445: 'SMB', 515: 'LPD',
  548: 'AFP', 554: 'RTSP', 631: 'IPP', 1400: 'Sonos', 1883: 'MQTT', 3389: 'RDP', 5000: '5000', 5555: 'ADB', 5900: 'VNC',
  7000: 'AirPlay', 8008: 'Cast', 8009: 'Cast', 8080: '8080', 8096: 'Jellyfin', 8123: 'Home Assistant', 8443: '8443',
  9100: 'Print', 9295: 'Remote Play', 32400: 'Plex', 62078: 'Sync',
};
const portChips = (d) => [...new Set(d.ports.map((p) => PORT_LABELS[p] || String(p)))];

const title = (d) => d.label || d.name || d.kindLabel;
const subtitle = (d) => [d.label || d.name ? d.kindLabel : '', d.vendor && !d.kindLabel.startsWith(d.vendor.split(' ')[0]) ? d.vendor : '']
  .filter(Boolean).join(' · ');

const devices = computed(() => data.value?.devices || []);
const counts = computed(() => ({
  online: devices.value.filter((d) => d.online).length,
  offline: devices.value.filter((d) => !d.online).length,
  all: devices.value.length,
}));
const ipNumber = (ip) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);
const shown = computed(() => {
  const q = query.value.trim().toLowerCase();
  return devices.value
    .filter((d) => filter.value === 'all' || (filter.value === 'online' ? d.online : !d.online))
    .filter((d) => !q || [d.label, d.name, d.kindLabel, d.vendor, d.ip, d.mac, d.mdnsName, d.dnsName, d.netbios, d.model]
      .some((v) => v && v.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.online) - Number(a.online) || ipNumber(a.ip) - ipNumber(b.ip));
});

const short = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function ago(iso) {
  if (!iso) return 'never';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return short.format(new Date(iso));
}

function toggle(d) {
  open.value = open.value === d.key ? '' : d.key;
  renaming.value = '';
}

// ---------- actions ----------

async function act(d, name, body) {
  busy[d.key] = name;
  try {
    const result = await post(`/api/lan/devices/${encodeURIComponent(d.key)}/${name}`, body);
    results[d.key] = { ...(results[d.key] || {}), [name]: result };
    if (result.device) data.value.devices = data.value.devices.map((x) => (x.key === d.key ? result.device : x));
    if (name === 'wake') toast('Wake-on-LAN packet sent');
  } catch (err) {
    results[d.key] = { ...(results[d.key] || {}), [name]: { ok: false, title: name, summary: err.message } };
  } finally {
    busy[d.key] = '';
  }
}

// Results newest action last; Identify's result is shown in the facts above instead.
const ORDER = ['ssh', 'ping', 'web', 'ports', 'fullports', 'wake'];
const resultsOf = (d) => ORDER.map((n) => results[d.key]?.[n]).filter(Boolean);

const ACTION_LABELS = { ssh: 'Trying SSH…', ping: 'Pinging…', web: 'Looking for web pages…', ports: 'Scanning ports… (up to a minute)', fullports: 'Scanning all 65 535 ports… (a few minutes)', identify: 'Identifying…', wake: 'Sending…' };

function openSsh(d) {
  const user = (sshUser[d.key] || '').trim();
  terminal.value = { ip: d.ip, user, server: state.server, alias: d.known?.sshAlias || '', label: `ssh ${user ? `${user}@` : ''}${d.ip} · ${title(d)}${state.server ? ` (via ${state.server})` : ''}` };
  nextTick(() => sheet.value?.showModal());
}

function startRename(d) {
  renaming.value = d.key;
  newLabel.value = d.label || d.name || '';
}
async function saveRename(d) {
  try {
    const updated = await post(`/api/lan/devices/${encodeURIComponent(d.key)}/label`, { label: newLabel.value });
    data.value.devices = data.value.devices.map((x) => (x.key === d.key ? updated : x));
    renaming.value = '';
  } catch (err) {
    toast(err.message, 'error');
  }
}
async function forget(d) {
  try {
    await post(`/api/lan/devices/${encodeURIComponent(d.key)}/forget`);
    data.value.devices = data.value.devices.filter((x) => x.key !== d.key);
    open.value = '';
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${text}`);
  } catch {
    toast('Could not copy', 'error');
  }
}

const canWake = (d) => d.mac && !d.randomMac && !d.self;

// ---------- web interfaces ----------

// Ports that usually serve a device's web interface, best first (as server/lan.js checks them).
const WEB_PORTS = [80, 443, 8080, 8443, 8000, 8008, 8096, 8123, 3000, 5000, 9000, 81, 8888, 32400];
const TLS_PORTS = [443, 8443];
const webPort = (d) => WEB_PORTS.find((p) => (d.seenPorts || d.ports).includes(p));

// Opens the device's page through the dashboard's proxy port (server/lanweb.js), so it works from
// the Tailscale URL too. The tab opens at once (a popup after an await would be blocked).
async function openWeb(d, port, tls = TLS_PORTS.includes(port)) {
  const tab = window.open('about:blank', '_blank');
  try {
    const { url } = await post('/api/lanweb/open', { server: state.server, ip: d.ip, port, tls });
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      location.href = url;
    }
  } catch (err) {
    tab?.close();
    toast(err.message, 'error');
  }
}
</script>

<template>
  <div class="lan">
    <EmptyState v-if="error && !data" error title="Couldn’t load the local network" :text="error" />
    <div v-else-if="!data" class="skeleton" style="height: 420px"></div>
    <template v-else>
      <div class="scanbar">
        <div class="where muted small">
          <template v-for="n in data.networks" :key="n.cidr">
            <span class="mono">{{ n.cidr }}</span> on {{ n.interfaces.join(', ') }}
          </template>
          <template v-if="data.gateway"> · router <span class="mono">{{ data.gateway }}</span></template>
          <template v-if="data.lastScan && !data.scan.running"> · scanned {{ ago(data.lastScan) }}</template>
        </div>
        <MkdButton size="sm" variant="primary" :disabled="data.scan.running" @click="scan">
          {{ data.scan.running ? 'Scanning…' : 'Scan network' }}
        </MkdButton>
      </div>
      <div v-if="data.scan.running" class="progress">
        <span class="small">{{ data.scan.phase }}<template v-if="data.scan.total"> · {{ data.scan.done }} of {{ data.scan.total }}</template></span>
        <div class="meter"><i :style="{ width: data.scan.total ? `${(data.scan.done / data.scan.total) * 100}%` : '8%' }"></i></div>
      </div>
      <div v-if="data.scan.error" class="banner bad small">Scan failed: {{ data.scan.error }}</div>

      <div class="toolbar">
        <label class="search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input v-model="query" type="search" class="input" placeholder="Search by name, vendor, IP, MAC…" autocomplete="off" spellcheck="false">
        </label>
        <div class="seg" role="tablist" aria-label="Show">
          <button v-for="f in ['online', 'offline', 'all']" :key="f" type="button" role="tab" :aria-selected="filter === f" :class="{ on: filter === f }" @click="filter = f">
            {{ f[0].toUpperCase() + f.slice(1) }} <span class="n">{{ counts[f] }}</span>
          </button>
        </div>
      </div>

      <div class="table" role="table">
        <div class="row head" role="row">
          <span role="columnheader">Device</span>
          <span role="columnheader">Address</span>
          <span role="columnheader">Open ports</span>
          <span role="columnheader">Seen</span>
        </div>
        <template v-for="d in shown" :key="d.key">
          <div class="row device" :class="{ offline: !d.online, open: open === d.key }" role="row" tabindex="0"
            @click="toggle(d)" @keydown.enter.prevent="toggle(d)" @keydown.space.prevent="toggle(d)">
            <div class="machine" role="cell">
              <div class="pic">
                <img v-if="d.known?.image" :src="thumb(d.known.image)" alt="" @error="fallback">
                <svg v-else viewBox="0 0 24 24" aria-hidden="true" v-html="ICONS[d.kind] || ICONS.unknown"></svg>
              </div>
              <div class="who">
                <strong class="ellipsis">{{ title(d) }}</strong>
                <span v-if="subtitle(d)" class="muted small ellipsis">{{ subtitle(d) }}</span>
                <span v-if="d.self || d.gateway || d.known" class="tags">
                  <span v-if="d.self" class="chip">This machine</span>
                  <span v-if="d.gateway" class="chip">Gateway</span>
                  <span v-if="d.known" class="chip" :title="`Named in ${d.known.source}`">{{ d.known.source }}</span>
                </span>
              </div>
            </div>
            <div class="addr" role="cell">
              <span class="mono">{{ d.ip }}</span>
              <span class="muted small mono">{{ d.mac || '' }}<template v-if="d.randomMac"> · private</template></span>
            </div>
            <div class="ports" role="cell">
              <span v-for="p in portChips(d)" :key="p" class="chip">{{ p }}</span>
              <span v-if="!d.ports.length" class="muted small">—</span>
            </div>
            <div class="seen" role="cell">
              <i class="sdot" :class="{ up: d.online }"></i>{{ d.online ? 'Online' : ago(d.lastSeen) }}
            </div>
          </div>

          <div v-if="open === d.key" class="detail" @click.stop>
            <dl class="facts">
              <div><dt>IP address</dt><dd><button type="button" class="copy mono" @click="copy(d.ip)">{{ d.ip }}</button></dd></div>
              <div v-if="d.mac"><dt>MAC address</dt><dd><button type="button" class="copy mono" @click="copy(d.mac)">{{ d.mac }}</button><span v-if="d.randomMac" class="muted small"> (private, made up by the device)</span></dd></div>
              <div v-if="d.vendor"><dt>Maker</dt><dd>{{ d.vendor }}</dd></div>
              <div><dt>Looks like</dt><dd>{{ d.kindLabel }}</dd></div>
              <div v-if="d.model"><dt>Model</dt><dd class="mono">{{ d.model }}</dd></div>
              <div v-if="d.friendly"><dt>Calls itself</dt><dd>{{ d.friendly }}</dd></div>
              <div v-if="d.mdnsName"><dt>mDNS name</dt><dd class="mono">{{ d.mdnsName }}.local</dd></div>
              <div v-if="d.dnsName && !d.dnsName.startsWith('_')"><dt>DNS name</dt><dd class="mono">{{ d.dnsName }}</dd></div>
              <div v-if="d.netbios"><dt>NetBIOS name</dt><dd class="mono">{{ d.netbios }}</dd></div>
              <div v-if="d.known"><dt>Known as</dt><dd>{{ d.known.name }} <span class="muted small">({{ d.known.source }}<template v-if="d.known.tailscale">, {{ d.known.tailscale }}</template>)</span></dd></div>
              <div v-if="d.sshBanner"><dt>SSH server</dt><dd class="mono">{{ d.sshBanner }}</dd></div>
              <div v-if="d.services.length"><dt>Advertises</dt><dd class="mono small">{{ d.services.join(' ') }}</dd></div>
              <div><dt>First seen</dt><dd>{{ ago(d.firstSeen) }}</dd></div>
            </dl>

            <div class="actions">
              <div class="ssh-group">
                <input v-model="sshUser[d.key]" class="input user" :placeholder="d.known?.sshAlias ? `user (or ${d.known.sshAlias})` : data.user" autocomplete="off" spellcheck="false" aria-label="SSH user">
                <MkdButton size="sm" :disabled="!!busy[d.key]" @click="act(d, 'ssh', { user: (sshUser[d.key] || '').trim() })">Try SSH</MkdButton>
                <MkdButton size="sm" :disabled="!d.ports.includes(22) && !results[d.key]?.ssh?.output" :title="d.ports.includes(22) ? '' : 'Port 22 wasn’t open at the last scan'" @click="openSsh(d)">Open SSH terminal</MkdButton>
              </div>
              <MkdButton size="sm" v-if="webPort(d)" @click="openWeb(d, webPort(d))">Open web interface</MkdButton>
              <MkdButton size="sm" :disabled="!!busy[d.key]" @click="act(d, 'ports')">Scan open ports</MkdButton>
              <MkdButton size="sm" :disabled="!!busy[d.key]" @click="act(d, 'fullports')">Full port scan</MkdButton>
              <MkdButton size="sm" :disabled="!!busy[d.key]" @click="act(d, 'ping')">Ping</MkdButton>
              <MkdButton size="sm" :disabled="!!busy[d.key]" @click="act(d, 'web')">Find web pages</MkdButton>
              <MkdButton size="sm" :disabled="!!busy[d.key]" @click="act(d, 'identify')">Identify again</MkdButton>
              <MkdButton size="sm" v-if="canWake(d)" :disabled="!!busy[d.key]" @click="act(d, 'wake')">Wake-on-LAN</MkdButton>
              <MkdButton size="sm" @click="startRename(d)">Rename</MkdButton>
              <MkdButton size="sm" variant="danger" v-if="!d.online" @click="forget(d)">Forget</MkdButton>
            </div>

            <form v-if="renaming === d.key" class="rename" @submit.prevent="saveRename(d)">
              <input v-model="newLabel" class="input" placeholder="Name for this device (empty = automatic)" maxlength="60" autofocus>
              <MkdButton size="sm" variant="primary" type="submit">Save</MkdButton>
              <MkdButton size="sm" @click="renaming = ''">Cancel</MkdButton>
            </form>

            <p v-if="busy[d.key]" class="working small muted"><span class="spin"></span>{{ ACTION_LABELS[busy[d.key]] }}</p>

            <div v-for="r in resultsOf(d)" :key="r.title" class="result">
              <div class="result-head">
                <i class="sdot" :class="r.ok ? 'up' : 'down'"></i>
                <strong>{{ r.title }}</strong>
                <span class="small">{{ r.summary }}</span>
              </div>
              <table v-if="r.ports?.length" class="port-table small">
                <thead><tr><th>Port</th><th>Service</th><th>Version</th></tr></thead>
                <tbody>
                  <tr v-for="p in r.ports" :key="p.port"><td class="mono">{{ p.port }}/{{ p.proto }}</td><td>{{ p.service }}</td><td class="muted">{{ p.version }}</td></tr>
                </tbody>
              </table>
              <ul v-if="r.pages?.length" class="pages small">
                <li v-for="p in r.pages" :key="p.url">
                  <MkdButton size="sm" @click="openWeb(d, p.port, p.url.startsWith('https'))">Open</MkdButton>
                  <a :href="p.url" target="_blank" rel="noopener noreferrer" class="mono" title="Direct address: works only on that network">{{ p.url }}</a>
                  <span v-if="p.error" class="muted"> · {{ p.error }}</span>
                  <template v-else>
                    <span class="muted"> · {{ p.status }}</span>
                    <span v-if="p.title"> · {{ p.title }}</span>
                    <span v-if="p.server" class="muted"> · {{ p.server }}</span>
                    <span v-if="p.location" class="muted"> → {{ p.location }}</span>
                  </template>
                </li>
              </ul>
              <pre v-if="r.output" class="output">{{ r.output }}</pre>
            </div>
          </div>
        </template>
        <p v-if="!shown.length" class="none muted">
          {{ data.scan.running ? 'Scanning…' : devices.length ? 'No devices match.' : 'No devices yet. Scan the network to find them.' }}
        </p>
      </div>
    </template>

    <dialog ref="sheet" class="sheet ssh-sheet" @close="terminal = null">
      <template v-if="terminal">
        <div class="sheet-head">
          <h3>SSH to {{ terminal.ip }}</h3>
          <MkdButton size="sm" @click="sheet.close()">Close</MkdButton>
        </div>
        <DeviceTerminal :query="{ ssh: terminal.ip, ...(terminal.user ? { user: terminal.user } : {}), ...(terminal.server ? { server: terminal.server, ...(terminal.alias && !terminal.user ? { alias: terminal.alias } : {}) } : {}) }" :label="terminal.label" class="ssh-term" />
      </template>
    </dialog>
  </div>
</template>

<style scoped>
.scanbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
.mono { font-variant-numeric: tabular-nums; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
.progress { display: grid; gap: 6px; margin-bottom: 14px; }

.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
.toolbar .search { flex: 1; min-width: 220px; }
.toolbar .search .input { padding-left: 34px; }
.seg { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--side); }
.seg button { height: 28px; padding: 0 10px; border: 0; border-radius: 4px; background: none; color: var(--muted); font-size: 13px; font-weight: 500; cursor: pointer; }
.seg button.on { background: var(--card); color: var(--text); box-shadow: 0 0 0 1px var(--line), var(--shadow-btn); }
.seg .n { margin-left: 2px; opacity: 0.7; font-variant-numeric: tabular-nums; }

.table { display: grid; }
.row {
  display: grid;
  grid-template-columns: minmax(0, 2.2fr) minmax(0, 1.3fr) minmax(0, 1.5fr) minmax(0, 0.8fr);
  gap: 16px;
  align-items: start;
  padding: 14px 2px;
  border-bottom: 1px solid var(--line);
}
.row.head { padding: 8px 2px; color: var(--muted); font-size: 12px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; }
.row.device { cursor: pointer; }
.row.device:hover, .row.device.open { background: color-mix(in srgb, var(--text) 2.5%, transparent); }
.row.device:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.row.open { border-bottom-color: transparent; }

.machine { display: flex; gap: 12px; min-width: 0; }
.pic { display: grid; flex: none; place-items: center; width: 36px; height: 28px; color: var(--muted); }
.pic img { width: 100%; height: 100%; object-fit: contain; }
.pic svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.who { display: grid; gap: 1px; min-width: 0; }
.who strong { font-weight: 600; }
.tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.offline .who strong, .offline .addr .mono:first-child { color: var(--muted); }

.addr { display: grid; justify-items: start; gap: 1px; }
.ports { display: flex; flex-wrap: wrap; gap: 4px; }
.seen { display: flex; align-items: center; gap: 7px; white-space: nowrap; }
.seen .sdot { width: 7px; height: 7px; }

.detail {
  display: grid;
  gap: 14px;
  padding: 4px 2px 18px 50px;
  border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--text) 2.5%, transparent);
}
.facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px 20px; margin: 0; }
.facts dt { color: var(--muted); font-size: 12px; font-weight: 600; }
.facts dd { margin: 1px 0 0; overflow-wrap: anywhere; }
.copy { padding: 0; border: 0; background: none; color: var(--text); cursor: copy; }
.copy:hover { text-decoration: underline; }

.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ssh-group { display: inline-flex; flex-wrap: wrap; gap: 6px; padding-right: 8px; margin-right: 2px; border-right: 1px solid var(--line); }
.ssh-group .user { width: 170px; height: 30px; font-size: 13px; }
.rename { display: flex; flex-wrap: wrap; gap: 8px; max-width: 520px; }
.rename .input { flex: 1; min-width: 200px; height: 30px; }

.working { display: flex; align-items: center; gap: 8px; margin: 0; }
.spin { width: 12px; height: 12px; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.result { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--card); }
.result-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.result-head .sdot { width: 7px; height: 7px; align-self: center; }
.result .output { max-height: 240px; }
.port-table { width: 100%; border-collapse: collapse; }
.port-table th { color: var(--muted); font-size: 12px; font-weight: 600; text-align: left; }
.port-table th, .port-table td { padding: 4px 12px 4px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
.port-table tr:last-child td { border-bottom: 0; }
.pages { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.pages .btn { height: 24px; margin-right: 8px; padding: 0 8px; font-size: 12px; }

.none { margin: 24px 0; text-align: center; }

.ssh-sheet { width: min(960px, calc(100vw - 32px)); }
.ssh-term { height: min(70vh, 640px) !important; }

@media (max-width: 760px) {
  .row { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; }
  .row.head { display: none; }
  .addr, .ports { grid-column: 1; padding-left: 48px; }
  .seen { grid-column: 2; grid-row: 1; }
  .detail { padding-left: 2px; }
  .ssh-group { border-right: 0; }
}
</style>
