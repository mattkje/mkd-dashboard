<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import ConfirmButton from '../components/ConfirmButton.vue';
import DeviceTerminal from '../components/DeviceTerminal.vue';
import EmptyState from '../components/EmptyState.vue';
import PocketServerPanel from '../components/PocketServerPanel.vue';
import { getJson, post, upload } from '../api.js';
import { bytes, dateTime, duration, percent } from '../format.js';
import { attempt, toast } from '../toast.js';
import { fallback, thumb } from '../pictures.js';
import { deviceView, devices, loadSaved, loadSummary } from '../deviceCache.js';

// One device's dashboard: status, live screen, shell, adb commands, apps and files.
const route = useRoute();
const router = useRouter();
const id = computed(() => String(route.params.id));
const base = computed(() => `/api/devices/${encodeURIComponent(id.value)}`);

const TABS = [
  ['overview', 'Overview', 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'],
  ['screen', 'Screen', 'M3 5h18v12H3zM8 21h8M12 17v4'],
  ['terminal', 'Terminal', 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3'],
  ['commands', 'Commands', 'M5 7l5 5-5 5M12 17h7'],
  ['apps', 'Apps', 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM16.5 13v7M13 16.5h7'],
  ['files', 'Files', 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z'],
  ['pocketserver', 'Web server', 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z'],
];
// The device as far as it's known: saved info at once, live details as they arrive.
const device = computed(() => deviceView(id.value));
const isSsh = computed(() => device.value?.kind === 'ssh');
const isUvc = computed(() => device.value?.kind === 'uvc');
const isPs = computed(() => device.value?.kind === 'playstation');

// A device with its own web dashboard (the camera) shows that instead, with its tabs as ours:
// they're read from the embedded page (same origin through the proxy) and drive it.
const webFrame = ref(null);
const webTabs = ref([]);
// Only the parts this kind of device supports.
const tabs = computed(() => (device.value?.web
  ? webTabs.value
  : TABS.filter(([t]) => t === 'overview' || !device.value?.features || device.value.features.includes(t)
    || (t === 'screen' && device.value.features.includes('controls')))));
const tab = computed(() => (tabs.value.some(([t]) => t === route.query.tab) ? route.query.tab : tabs.value[0]?.[0] || 'overview'));

function webLoaded() {
  const doc = webFrame.value?.contentDocument;
  if (!doc) return;
  const style = doc.createElement('style');
  style.textContent = 'header.nav{display:none!important}body,body.embedded{padding:0!important;max-width:none!important;background:transparent!important}html{background:transparent!important}';
  doc.head.append(style);
  webTabs.value = [...doc.querySelectorAll('#tabs button[data-v], .nav .tabs button[data-v]')].map((b) => [
    b.dataset.v, b.textContent.trim(), b.querySelector('path')?.getAttribute('d') || '',
  ]);
  showWebTab(tab.value);
}

function showWebTab(v) {
  webFrame.value?.contentDocument?.querySelector(`#tabs button[data-v="${v}"]`)?.click();
}
const go = (t) => router.replace({ query: { ...route.query, tab: t } });

// ---------- device + status ----------
const status = ref(null);
const statusError = ref('');
const busy = ref('');
let statusTimer;

async function loadDevice() {
  if (!devices.saved) await loadSaved();
  await loadSummary(id.value);
}

async function loadStatus() {
  if (device.value?.web) return;  // its own dashboard shows its state
  try {
    status.value = await getJson(`${base.value}/status`);
    statusError.value = '';
  } catch (err) {
    statusError.value = err.message;
  }
}

async function act(name, label) {
  busy.value = name;
  const result = await attempt(() => post(`${base.value}/action/${name}`), label);
  busy.value = '';
  if (result?.address) toast(`Wireless adb on: ${result.address}`);
  setTimeout(() => { loadDevice(); loadStatus(); }, 1500);
}

// ---------- PlayStation Remote Play pairing ----------
const pairOpen = ref(false);
const pairForm = ref({ account: '', pin: '' });
async function psnSignIn() {
  const tab = window.open('', '_blank');
  const result = await attempt(() => getJson('/api/devices/psn-login'));
  if (result?.url && tab) tab.location = result.url;
  else tab?.close();
}
async function pair() {
  busy.value = 'pair';
  const account = pairForm.value.account.trim();
  const body = { pin: pairForm.value.pin, ...(/^https?:/.test(account) ? { redirectUrl: account } : { accountId: account }) };
  const result = await attempt(() => post(`${base.value}/pair`, body));
  busy.value = '';
  if (!result) return;
  toast(`Paired${result.nickname ? ` with ${result.nickname}` : ''}${result.onlineId ? ` as ${result.onlineId}` : ''}: Wake works now`);
  pairOpen.value = false;
  pairForm.value = { account: '', pin: '' };
  loadDevice();
  loadStatus();
}

const level = (v) => (v >= 0.9 ? 'bad' : v >= 0.75 ? 'warn' : '');
const memUsed = computed(() => (status.value ? 1 - status.value.memory.available / status.value.memory.total : 0));
const storageUsed = computed(() => (status.value?.storage ? status.value.storage.used / status.value.storage.total : 0));
const signal = (rssi) => (!Number.isFinite(rssi) ? '' : rssi > -55 ? 'Excellent' : rssi > -67 ? 'Good' : rssi > -75 ? 'Fair' : 'Weak');

// ---------- screen ----------
const live = ref(true);
// A hidden browser tab drops the live stream (the Apple TV spends ~20% CPU on it) and restarts it on return.
const hidden = ref(document.hidden);
const onVisibility = () => { hidden.value = document.hidden; if (!hidden.value) streamKey.value++; };
const eye = ref('left');
const streamKey = ref(0);
const shotKey = ref(Date.now());
const streamUrl = computed(() => `${base.value}/stream?eye=${eye.value}&k=${streamKey.value}`);
// A removed <img> can keep its MJPEG request open (Chrome does), and with it a capture on the
// device: point it elsewhere before it goes, which ends the request.
const vStream = { beforeUnmount(el) { el.src = 'data:,'; } };
const shotUrl = computed(() => `${base.value}/screen?eye=${eye.value}&t=${shotKey.value}`);
const isHeadset = computed(() => /quest/i.test(device.value?.model || status.value?.model || ''));

// ---------- remote (Apple TV) ----------
const hasRemote = computed(() => device.value?.features?.includes('remote'));
const hasControlCenter = computed(() => device.value?.features?.includes('controlcenter'));
const pressed = ref('');
async function press(button) {
  pressed.value = button;
  await attempt(() => post(`${base.value}/remote/${button}`));
  setTimeout(() => { if (pressed.value === button) pressed.value = ''; }, 150);
}
// Arrow keys, Enter, Esc/Backspace and Space work like the remote while the Screen tab is open.
const KEYS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'select', Escape: 'menu', Backspace: 'menu', ' ': 'play' };
function onKey(e) {
  if (hasControls.value) { onVitaKey(e); return; }
  if (tab.value !== 'screen' || !hasRemote.value || e.target.closest?.('input, textarea')) return;
  const button = KEYS[e.key] || (hasControlCenter.value && (e.key === 'c' || e.key === 'C') ? 'control' : null);
  if (!button) return;
  e.preventDefault();
  press(button);
}

// ---------- PS Vita controls (vitacompanion) ----------
const hasControls = computed(() => device.value?.features?.includes('controls'));
const hasScreen = computed(() => !device.value?.features || device.value.features.includes('screen'));
async function stick(which, x, y) {
  await attempt(() => post(`${base.value}/stick`, { stick: which, x, y, ms: 250 }));
}
// A click on the live picture taps the Vita's touchscreen at that spot.
async function tapScreen(e) {
  if (!hasControls.value || isPs.value) return;
  const r = e.target.getBoundingClientRect();
  await attempt(() => post(`${base.value}/touch`, { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }));
}
const VITA_KEYS = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'cross', Escape: 'circle', Backspace: 'circle',
  t: 'triangle', y: 'square', q: 'l', e: 'r', Tab: 'select', ' ': 'start', p: 'ps', b: 'touchpad',
};
const VITA_STICK = { w: [0, -1], s: [0, 1], a: [-1, 0], d: [1, 0] };
function onVitaKey(e) {
  if (tab.value !== 'screen' || !hasControls.value || e.target.closest?.('input, textarea')) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key === 'b' && !isPs.value) return;
  if (VITA_KEYS[key]) { e.preventDefault(); press(VITA_KEYS[key]); } else if (VITA_STICK[key]) { e.preventDefault(); stick('left-stick', ...VITA_STICK[key]); }
}

// ---------- commands ----------
const SSH_PRESETS = [
  ['System info', 'sw_vers; uname -a; uptime'],
  ['Storage', 'df -h'],
  ['Top processes', 'ps aux | sort -rk 3 | head -15'],
  ['Tweaks', 'ls /Library/MobileSubstrate/DynamicLibraries'],
  ['Built-in apps', 'ls /Applications'],
  ['Network', 'ifconfig 2>/dev/null | grep -E "^[a-z]|inet " || echo "Wi-Fi: $(ipconfig getifaddr en0)"'],
  ['Repositories', 'cat /etc/apt/sources.list.d/* 2>/dev/null'],
  ['Recent crash logs', 'ls -t /var/mobile/Library/Logs/CrashReporter 2>/dev/null | head -15'],
];
const PRESETS = [
  ['Device properties', 'getprop | grep -E "ro.product|ro.build.version|ro.serialno"'],
  ['Battery', 'dumpsys battery'],
  ['Storage', 'df -h /data /sdcard'],
  ['Top processes', 'top -b -n 1 -m 15'],
  ['Network', 'ip -f inet addr; dumpsys wifi | grep -m1 mWifiInfo'],
  ['Foreground app', 'dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity"'],
  ['Recent log errors', 'logcat -d -t 300 *:E'],
  ['Screen size', 'wm size; wm density'],
  ['Refresh rate', 'dumpsys display | grep -m3 -i "refreshrate\\|fps"'],
  ['Running services', 'dumpsys activity services | grep -E "ServiceRecord" | head -40'],
];
const command = ref('');
const runs = ref([]);
const running = ref(false);

async function runCommand(cmd = command.value) {
  if (!cmd.trim() || running.value) return;
  running.value = true;
  const entry = { cmd, output: '', ok: true, at: Date.now(), ms: 0, pending: true };
  runs.value.unshift(entry);
  try {
    const r = await post(`${base.value}/shell`, { command: cmd });
    Object.assign(entry, { output: r.output || '(no output)', ok: r.ok, ms: r.ms, pending: false });
  } catch (err) {
    Object.assign(entry, { output: err.message, ok: false, pending: false });
  }
  runs.value = [...runs.value];
  running.value = false;
  command.value = '';
}

// ---------- apps ----------
const apps = ref(null);
const appsError = ref('');
const showSystem = ref(false);
const appFilter = ref('');
const appBusy = ref('');
const installing = ref('');
const dragging = ref(false);

async function loadApps() {
  apps.value = null;
  try {
    apps.value = await getJson(`${base.value}/apps`, showSystem.value ? { all: 1 } : undefined);
    appsError.value = '';
  } catch (err) {
    appsError.value = err.message;
    apps.value = [];
  }
}

const filteredApps = computed(() => {
  const q = appFilter.value.trim().toLowerCase();
  return (apps.value || []).filter((a) => !q || a.package.toLowerCase().includes(q));
});

async function appAction(app, name, done) {
  appBusy.value = `${app.package}:${name}`;
  const ok = await attempt(() => post(`${base.value}/apps/${app.package}/${name}`), done);
  appBusy.value = '';
  if (ok && (name === 'uninstall' || name === 'disable' || name === 'enable')) loadApps();
}

async function installFiles(list) {
  for (const file of list) {
    const ext = isUvc.value ? 'vpk' : isSsh.value ? 'deb' : 'apk';
    if (!new RegExp(`\\.${ext}$`, 'i').test(file.name)) { toast(`${file.name} isn't an .${ext}`, 'error'); continue; }
    installing.value = file.name;
    await attempt(() => upload(`${base.value}/install`, { name: file.name }, file), `Installed ${file.name}`);
  }
  installing.value = '';
  loadApps();
}

const onDrop = (e) => { dragging.value = false; installFiles([...e.dataTransfer.files]); };
const pickApk = (e) => { installFiles([...e.target.files]); e.target.value = ''; };

// ---------- files ----------
const dir = ref('');
const listing = ref(null);
const filesError = ref('');
const fileBusy = ref(false);

async function loadFiles(path = dir.value || (isUvc.value ? '/ux0:' : isSsh.value ? '/var/mobile' : '/sdcard')) {
  listing.value = null;
  try {
    listing.value = await getJson(`${base.value}/files`, { path });
    dir.value = listing.value.path;
    filesError.value = '';
  } catch (err) {
    filesError.value = err.message;
    listing.value = { path, entries: [] };
  }
}

const crumbs = computed(() => {
  const parts = dir.value.split('/').filter(Boolean);
  return [{ name: '/', path: '/' }, ...parts.map((p, i) => ({ name: p, path: `/${parts.slice(0, i + 1).join('/')}` }))];
});
const join = (name) => `${dir.value === '/' ? '' : dir.value}/${name}`;
const downloadUrl = (name) => `${base.value}/files/download?${new URLSearchParams({ path: join(name) })}`;

async function removeFile(entry) {
  await attempt(() => post(`${base.value}/files/delete`, { path: join(entry.name) }), `Deleted ${entry.name}`);
  loadFiles();
}

async function newFolder() {
  const name = prompt('Folder name');
  if (!name) return;
  await attempt(() => post(`${base.value}/files/mkdir`, { path: join(name) }));
  loadFiles();
}

async function uploadFiles(e) {
  fileBusy.value = true;
  for (const file of e.target.files) await attempt(() => upload(`${base.value}/files/upload`, { path: dir.value, name: file.name }, file), `Uploaded ${file.name}`);
  e.target.value = '';
  fileBusy.value = false;
  loadFiles();
}

// ---------- lifecycle ----------
watch(tab, (t) => {
  if (device.value?.web) { showWebTab(t); return; }
  if (t === 'apps' && !apps.value) loadApps();
  if (t === 'files' && !listing.value && device.value) loadFiles();
  if (t === 'screen') { live.value = true; streamKey.value++; }
}, { immediate: true });
watch(showSystem, loadApps);

onMounted(() => {
  window.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onVisibility);
  // Both start at once: the header shows saved info right away, details fill in.
  loadDevice().then(() => { if (tab.value === 'files' && !listing.value) loadFiles(); });
  loadStatus();
  statusTimer = setInterval(loadStatus, 8000);
});
onUnmounted(() => { clearInterval(statusTimer); window.removeEventListener('keydown', onKey); document.removeEventListener('visibilitychange', onVisibility); });
</script>

<template>
  <div class="device-page">
    <RouterLink to="/devices" class="back small">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>Devices
    </RouterLink>

    <section class="panel hero">
      <div class="picture">
        <img v-if="device?.image" :src="thumb(device.image)" alt="" @error="fallback">
      </div>
      <div class="who">
        <h1>{{ device?.name || id }}</h1>
        <p class="muted small">
          {{ isPs
            ? [device?.model, status?.firmware && `System software ${status.firmware}`].filter(Boolean).join(' · ')
            : isSsh
            ? [device?.model, status?.model, status?.os || device?.os].filter(Boolean).join(' · ')
            : [status?.manufacturer, status?.model || device?.model, (status?.android || device?.android) && `Android ${status?.android || device?.android}`].filter(Boolean).join(' · ') }}
        </p>
        <div class="chips">
          <span class="chip" :class="device?.online ? 'ok' : 'off'"><span class="sdot" :class="device?.online ? 'up' : 'down'"></span>
            {{ device?.online ? (device.via === 'usb' ? 'USB' : device.via === 'ssh' ? `SSH via ${device.route}` : device.via === 'web' ? 'Online' : 'Wi-Fi') : 'Offline' }}</span>
          <span v-if="status?.battery && Number.isFinite(status.battery.level)" class="chip" :class="{ warn: status.battery.level < 20 }">
            {{ status.battery.level }}%{{ status.battery.charging ? ' · charging' : '' }}
          </span>
          <span v-if="status && 'awake' in status" class="chip">{{ isPs ? (status.awake ? 'On' : 'Rest mode') : status.awake ? 'Awake' : 'Asleep' }}</span>
          <span v-if="status && 'ui' in status" class="chip" :class="{ warn: !status.ui }">{{ status.ui ? 'Main menu running' : 'Main menu not running' }}</span>
          <span v-if="status?.foreground" class="chip ellipsis" :title="status.foreground">{{ status.foreground }}</span>
        </div>
      </div>
      <div v-if="isUvc && hasControls" class="quick">
        <button type="button" class="btn small" @click="act('screen-off', 'Screen off')">Screen off</button>
        <button type="button" class="btn small" @click="act('screen-on', 'Screen on')">Screen on</button>
        <ConfirmButton label="Quit apps" class="small" @confirm="act('quit-all', 'Closed the running apps')" />
        <ConfirmButton label="Reboot" danger class="small" @confirm="act('reboot', 'Rebooting')" />
      </div>
      <div v-else-if="isPs" class="quick">
        <button type="button" class="btn small" :disabled="busy === 'wake' || !device?.paired || !device?.online || device?.awake"
          :title="!device?.paired ? 'Pair it for Remote Play first' : device?.awake ? 'Already on' : 'Turn it on from rest mode'" @click="act('wake', 'Waking it up (takes about 20 s)')">Wake</button>
        <ConfirmButton v-if="device?.paired && device?.awake" label="Rest mode" class="small" @confirm="act('rest', 'Going into rest mode')" />
      </div>
      <div v-else-if="isUvc || device?.web" class="quick"></div>
      <div v-else-if="isSsh" class="quick">
        <ConfirmButton v-if="device?.appleTv" label="Restart main menu" class="small" :disabled="!device?.online" @confirm="act('restart-ui', 'Restarting the main menu')" />
        <ConfirmButton v-else label="Respring" class="small" :disabled="!device?.online" @confirm="act('respring', 'Restarting the home screen')" />
        <ConfirmButton label="Reboot" danger class="small" :disabled="!device?.online" @confirm="act('reboot', 'Rebooting')" />
      </div>
      <div v-else class="quick">
        <button type="button" class="btn small" :disabled="busy === 'wake' || !device?.online" @click="act('wake', 'Woke it up')">Wake</button>
        <button type="button" class="btn small" :disabled="busy === 'sleep' || !device?.online" @click="act('sleep', 'Put it to sleep')">Sleep</button>
        <button v-if="isHeadset" type="button" class="btn small" :disabled="!device?.online" title="Pretends the headset is worn, so it stays awake on the desk" @click="act('stay-awake', 'Stays awake off-head')">Stay awake</button>
        <button v-if="isHeadset" type="button" class="btn small" :disabled="!device?.online" @click="act('normal-sleep', 'Sleeps normally again')">Normal sleep</button>
        <button v-if="device?.via === 'usb'" type="button" class="btn small" :disabled="busy === 'wireless'" title="Lets you unplug the cable (until the device reboots)" @click="act('wireless')">Wireless adb</button>
        <ConfirmButton label="Reboot" danger class="small" :disabled="!device?.online" @confirm="act('reboot', 'Rebooting')" />
      </div>
    </section>

    <nav class="subtabs">
      <button v-for="[key, label, icon] in tabs" :key="key" type="button" :class="{ on: tab === key }" @click="go(key)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icon"/></svg>{{ label }}
      </button>
    </nav>

    <!-- The camera's own dashboard, proxied by this one (server/camera.js); works without adb. -->
    <iframe v-if="device?.web" ref="webFrame" class="web-frame" :src="device.web" title="Device dashboard" allow="microphone; camera; autoplay" @load="webLoaded"></iframe>

    <EmptyState v-else-if="device && !device.online" title="Device not connected"
      :text="isPs ? 'Not answering on the network: it is off (not in rest mode) or disconnected.' : isUvc ? (device.error || 'Plug it in with USB and start its USB video plugin.') : isSsh ? `Can't reach it over SSH (${device.route}). ${device.error || ''}` : device.address ? 'Wireless adb ends when the device reboots. Plug it in with USB once, then press Wireless adb.' : 'Plug it in with USB and allow USB debugging.'" />

    <!-- Overview -->
    <template v-else-if="tab === 'overview'">
      <p v-if="statusError" class="banner bad">{{ statusError }}</p>
      <div v-if="!status && !statusError" class="cards">
        <div v-for="n in 6" :key="n" class="skeleton card-skel"></div>
      </div>
      <div v-else-if="status && isPs" class="cards">
        <div class="panel stat">
          <h3>Power</h3>
          <p class="big">{{ status.awake ? 'On' : 'Rest mode' }}</p>
          <p class="muted small">{{ status.runningApp ? `Playing ${status.runningApp}` : status.awake ? 'On the home screen' : status.paired ? 'Press Wake to turn it on' : 'Not paired for Remote Play, so it can\'t be woken from here yet' }}</p>
        </div>
        <div class="panel stat">
          <h3>Network</h3>
          <p class="big ellipsis">{{ status.address }}</p>
          <p class="muted small">{{ status.name }} · {{ status.hostId }}</p>
        </div>
        <div class="panel stat">
          <h3>System</h3>
          <p class="big">{{ status.firmware || '–' }}</p>
          <p class="muted small">{{ status.type }} system software</p>
        </div>
      </div>
      <section v-if="status && isPs && (!status.paired || pairOpen)" class="panel pair">
        <h3>Pair for Remote Play</h3>
        <ol class="small">
          <li>Your PSN account id:
            <a href="#" @click.prevent="psnSignIn">sign in to PSN</a> and paste the address of the page you end on
            (a blank page starting with <code>remoteplay.dl.playstation.net/remoteplay/redirect?code=</code>), or paste the account id if you have it (base64, like <code>AbCdEfGhIjk=</code>).
            <input v-model="pairForm.account" class="input" placeholder="Redirect address or account id" spellcheck="false" autocomplete="off">
          </li>
          <li>On the PS4: Settings → Remote Play Connection Settings → Add Device, and type the 8-digit number it shows.
            <input v-model="pairForm.pin" class="input pin" inputmode="numeric" maxlength="9" placeholder="12345678" autocomplete="off">
          </li>
        </ol>
        <div class="row">
          <button type="button" class="btn small primary" :disabled="busy === 'pair' || !pairForm.account.trim() || pairForm.pin.replace(/\D/g, '').length !== 8" @click="pair">{{ busy === 'pair' ? 'Pairing…' : 'Pair' }}</button>
          <button v-if="status.paired" type="button" class="btn small" @click="pairOpen = false">Cancel</button>
        </div>
      </section>
      <p v-else-if="status && isPs" class="muted small">Paired for Remote Play. <a href="#" @click.prevent="pairOpen = true">Pair again</a></p>
      <div v-else-if="status && isUvc" class="cards">
        <div class="panel stat">
          <h3>Screen</h3>
          <p class="big">{{ status.node ? status.size : '–' }}</p>
          <p class="muted small">{{ status.node ? `USB video (${status.format}) on ${status.node}` : 'Not on USB right now' }}</p>
        </div>
        <div v-if="device?.companion" class="panel stat">
          <h3>Wi-Fi</h3>
          <p class="big">{{ status.address || 'Not reachable' }}</p>
          <p class="muted small">{{ status.address ? 'vitacompanion: controls, apps and files' : 'Install vitacompanion (~/mkd-vita/install.sh) and keep the Vita awake' }}</p>
        </div>
      </div>
      <div v-else-if="status && isSsh" class="cards">
        <div v-if="status.battery" class="panel stat">
          <h3>Battery</h3>
          <p class="big">{{ status.battery.level }}%</p>
          <div class="meter" :class="{ bad: status.battery.level < 20 }"><i :style="{ width: `${status.battery.level}%` }"></i></div>
          <p class="muted small">{{ [status.battery.full ? 'Charged' : status.battery.charging ? 'Charging' : status.battery.plugged ? 'Plugged in' : 'On battery', status.battery.temperature != null && `${status.battery.temperature.toFixed(1)} °C`, status.battery.health && `${status.battery.health}% health`, status.battery.cycles != null && `${status.battery.cycles} cycles`].filter(Boolean).join(' · ') }}</p>
        </div>
        <div v-for="d in status.disks" :key="d.mount" class="panel stat">
          <h3>Storage <span class="muted sub">{{ d.mount }}</span></h3>
          <p class="big">{{ bytes(d.total - d.used) }} <span class="muted unit">free</span></p>
          <div class="meter" :class="level(d.used / d.total)"><i :style="{ width: percent(d.used / d.total) }"></i></div>
          <p class="muted small">{{ bytes(d.used) }} of {{ bytes(d.total) }} used</p>
        </div>
        <div class="panel stat">
          <h3>Running</h3>
          <p class="big">{{ status.uptime ? duration(status.uptime) : '–' }}</p>
          <p class="muted small">Load {{ status.load.map((n) => n.toFixed(2)).join(' ') }} · {{ bytes(status.memory.total) }} memory</p>
        </div>
        <div class="panel stat">
          <h3>Network</h3>
          <p class="big ellipsis">{{ status.addresses[0] || '–' }}</p>
          <p class="muted small">Reached over SSH via {{ status.route }}</p>
        </div>
        <div class="panel stat">
          <h3>System</h3>
          <p class="mono small">{{ status.name }} · {{ status.model }}</p>
          <p class="muted small">{{ status.os }} ({{ status.build }})</p>
        </div>
      </div>
      <div v-else-if="status" class="cards">
        <div class="panel stat">
          <h3>Battery</h3>
          <p class="big">{{ status.battery.level }}%</p>
          <div class="meter" :class="{ bad: status.battery.level < 20 }"><i :style="{ width: `${status.battery.level}%` }"></i></div>
          <p class="muted small">{{ status.battery.charging ? `Charging (${status.battery.ac ? 'AC' : 'USB'})` : 'On battery' }} · {{ status.battery.temperature.toFixed(1) }} °C</p>
        </div>
        <div class="panel stat">
          <h3>Storage</h3>
          <p class="big">{{ status.storage ? bytes(status.storage.total - status.storage.used) : '–' }} <span class="muted unit">free</span></p>
          <div class="meter" :class="level(storageUsed)"><i :style="{ width: percent(storageUsed) }"></i></div>
          <p class="muted small">{{ status.storage ? `${bytes(status.storage.used)} of ${bytes(status.storage.total)} used` : '' }}</p>
        </div>
        <div class="panel stat">
          <h3>Memory</h3>
          <p class="big">{{ percent(memUsed) }} <span class="muted unit">used</span></p>
          <div class="meter" :class="level(memUsed)"><i :style="{ width: percent(memUsed) }"></i></div>
          <p class="muted small">{{ bytes(status.memory.available) }} available of {{ bytes(status.memory.total) }}</p>
        </div>
        <div class="panel stat">
          <h3>Wi-Fi</h3>
          <p class="big ellipsis">{{ status.wifi.ssid || 'Not connected' }}</p>
          <p class="muted small">{{ [status.wifi.ip, signal(status.wifi.rssi) && `${signal(status.wifi.rssi)} (${status.wifi.rssi} dBm)`, status.wifi.speed].filter(Boolean).join(' · ') }}</p>
        </div>
        <div class="panel stat">
          <h3>Running</h3>
          <p class="big">{{ duration(status.uptime) }}</p>
          <p class="muted small">Load {{ status.load.map((n) => n.toFixed(2)).join(' ') }}{{ status.temperature ? ` · SoC ${status.temperature.toFixed(0)} °C` : '' }}</p>
        </div>
        <div class="panel stat">
          <h3>System</h3>
          <p class="mono small">{{ status.build }}</p>
          <p class="muted small">Android {{ status.android }} (SDK {{ status.sdk }}) · {{ status.serial }}</p>
        </div>
      </div>
      <section v-if="status && device?.features?.includes('screen')" class="panel peek">
        <h3>Screen <span class="muted sub">· snapshot</span></h3>
        <img :src="shotUrl" alt="What the device shows" class="shot" @click="go('screen')">
        <div class="actions"><button type="button" class="btn small" @click="shotKey = Date.now()">Refresh</button><button type="button" class="btn small" @click="go('screen')">Watch live</button></div>
      </section>
    </template>

    <!-- Live screen -->
    <section v-else-if="tab === 'screen'" class="panel screen-panel">
      <div v-if="hasScreen" class="screen-bar">
        <div class="seg">
          <button type="button" :class="{ on: live }" @click="live = true; streamKey++">Live</button>
          <button type="button" :class="{ on: !live }" @click="live = false; shotKey = Date.now()">Still</button>
        </div>
        <div v-if="isHeadset" class="seg">
          <button type="button" :class="{ on: eye === 'left' }" @click="eye = 'left'">One eye</button>
          <button type="button" :class="{ on: eye === 'both' }" @click="eye = 'both'">Both eyes</button>
        </div>
        <a class="btn small" :href="`${base}/screen?eye=${eye}`" :download="`${device?.name || 'screen'}.jpg`">Save screenshot</a>
      </div>
      <div class="screen-row" :class="{ 'with-remote': hasRemote, 'with-pad': hasControls }">
        <div v-if="hasScreen" class="stage" :class="{ tappable: hasControls }" :title="hasControls ? 'Click to tap the touchscreen' : ''">
          <img v-if="live && !hidden" :key="streamUrl" v-stream :src="streamUrl" alt="Live screen" @click="tapScreen">
          <img v-else-if="!live" :key="shotUrl" :src="shotUrl" alt="Screenshot" @click="tapScreen">
        </div>
        <div v-else class="stage no-screen muted small">Plug the Vita in with USB (with its USB video plugin running) to see its screen.</div>
        <div v-if="hasControls" class="vita-pad" aria-label="PS Vita controls">
          <div class="shoulders">
            <button type="button" class="sh" @click="press('l')">{{ isPs ? 'L1' : 'L' }}</button>
            <button v-if="isPs" type="button" class="sh" title="Touchpad button (B)" @click="press('touchpad')">TOUCHPAD</button>
            <button type="button" class="sh" @click="press('r')">{{ isPs ? 'R1' : 'R' }}</button>
          </div>
          <div class="pad-row">
            <div class="cross4">
              <button type="button" class="c up" title="Up (↑)" @click="press('up')"><svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg></button>
              <button type="button" class="c left" title="Left (←)" @click="press('left')"><svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg></button>
              <button type="button" class="c right" title="Right (→)" @click="press('right')"><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></button>
              <button type="button" class="c down" title="Down (↓)" @click="press('down')"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
            </div>
            <div class="face">
              <button type="button" class="f triangle" title="Triangle (T)" @click="press('triangle')">△</button>
              <button type="button" class="f square" title="Square (Y)" @click="press('square')">□</button>
              <button type="button" class="f circle" title="Circle (Esc)" @click="press('circle')">○</button>
              <button type="button" class="f cross" title="Cross (Enter)" @click="press('cross')">✕</button>
            </div>
          </div>
          <div class="pad-row small-row">
            <div class="nub" title="Left stick (W A S D)">
              <button type="button" @click="stick('left-stick', 0, -1)">▲</button>
              <button type="button" @click="stick('left-stick', -1, 0)">◀</button>
              <button type="button" @click="stick('left-stick', 1, 0)">▶</button>
              <button type="button" @click="stick('left-stick', 0, 1)">▼</button>
            </div>
            <div class="mid">
              <button type="button" class="ps" title="PS button (P)" @click="press('ps')">PS</button>
              <div class="ss">
                <button type="button" :title="isPs ? 'Share (Tab)' : 'Select (Tab)'" @click="press('select')">{{ isPs ? 'SHARE' : 'SELECT' }}</button>
                <button type="button" :title="isPs ? 'Options (Space)' : 'Start (Space)'" @click="press('start')">{{ isPs ? 'OPTIONS' : 'START' }}</button>
              </div>
            </div>
            <div class="nub" title="Right stick">
              <button type="button" @click="stick('right-stick', 0, -1)">▲</button>
              <button type="button" @click="stick('right-stick', -1, 0)">◀</button>
              <button type="button" @click="stick('right-stick', 1, 0)">▶</button>
              <button type="button" @click="stick('right-stick', 0, 1)">▼</button>
            </div>
          </div>
          <p v-if="isPs" class="muted small hint">Keys: arrows, Enter ✕, Esc ○, T △, Y □, Q/E L1/R1, B touchpad, WASD stick, Tab Share, Space Options, P PS.</p>
          <p v-else class="muted small hint">Click the picture to tap. Keys: arrows, Enter ✕, Esc ○, T △, Y □, Q/E L/R, WASD stick, Tab Select, Space Start.</p>
        </div>
        <div v-if="hasRemote" class="remote" aria-label="Remote control">
          <div class="dpad">
            <button type="button" class="d up" :class="{ on: pressed === 'up' }" title="Up (↑)" @click="press('up')"><svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg></button>
            <button type="button" class="d left" :class="{ on: pressed === 'left' }" title="Left (←)" @click="press('left')"><svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg></button>
            <button type="button" class="d select" :class="{ on: pressed === 'select' }" title="Select (Enter)" @click="press('select')"></button>
            <button type="button" class="d right" :class="{ on: pressed === 'right' }" title="Right (→)" @click="press('right')"><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></button>
            <button type="button" class="d down" :class="{ on: pressed === 'down' }" title="Down (↓)" @click="press('down')"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
          </div>
          <div class="keys">
            <button type="button" class="key" :class="{ on: pressed === 'menu' }" title="Menu (Esc)" @click="press('menu')">MENU</button>
            <button type="button" class="key" :class="{ on: pressed === 'play' }" title="Play/Pause (Space)" @click="press('play')">
              <svg viewBox="0 0 24 24"><path d="M5 5l7 7-7 7zM15 5v14M19 5v14"/></svg>
            </button>
            <button v-if="hasControlCenter" type="button" class="key cc" :class="{ on: pressed === 'control' }" title="Control Center (C) — holding Play/Pause on the real remote" @click="press('control')">
              <svg viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="6.5" rx="3.25"/><rect x="3" y="13" width="18" height="6.5" rx="3.25"/><circle class="knob" cx="17.25" cy="7.75" r="1.9"/><circle class="knob" cx="6.75" cy="16.25" r="1.9"/></svg>
            </button>
          </div>
          <p class="muted small hint">Arrow keys, Enter, Esc and Space work too{{ hasControlCenter ? '; C opens Control Center' : '' }}.</p>
        </div>
      </div>
      <p v-if="hasScreen" class="muted small">{{ isPs
        ? 'Remote Play at 720p, about 12 frames a second, no sound. The session starts when you open this tab (a few seconds) and ends a minute after you leave; the PS4 shows a "connected using Remote Play" notice.'
        : isUvc
        ? 'Up to 24 frames a second over USB video; one viewer at a time.'
        : isSsh
        ? 'About two frames a second: the Apple TV re-renders its whole screen for each one.'
        : 'The live view updates when the picture changes (about 15 frames a second at most). A headset that\'s asleep shows its last frame.' }}</p>
    </section>

    <!-- Shell -->
    <PocketServerPanel v-else-if="tab === 'pocketserver'" :device="id" />

    <DeviceTerminal v-else-if="tab === 'terminal'" :device="id" :label="isSsh ? `ssh · ${device.route}` : 'adb shell'" />

    <!-- adb commands -->
    <section v-else-if="tab === 'commands'" class="commands">
      <form class="cmd-row" @submit.prevent="runCommand()">
        <span class="prompt mono">{{ isSsh ? 'sh' : 'adb shell' }}</span>
        <input v-model="command" class="input mono" placeholder="e.g. pm list packages -3" autocomplete="off" spellcheck="false">
        <button type="submit" class="btn primary" :disabled="running || !command.trim()">{{ running ? 'Running…' : 'Run' }}</button>
      </form>
      <div class="presets">
        <button v-for="[label, cmd] in (isSsh ? SSH_PRESETS : PRESETS)" :key="label" type="button" class="btn small" :title="cmd" :disabled="running" @click="runCommand(cmd)">{{ label }}</button>
      </div>
      <div v-for="r in runs" :key="r.at" class="panel run">
        <div class="run-head">
          <code class="mono">$ {{ r.cmd }}</code>
          <span class="muted small">{{ r.pending ? 'running…' : `${r.ok ? '' : 'failed · '}${(r.ms / 1000).toFixed(1)} s` }}</span>
        </div>
        <pre v-if="!r.pending" class="output" :class="{ failed: !r.ok }">{{ r.output }}</pre>
      </div>
      <p v-if="!runs.length" class="muted small">Commands run on the device{{ isSsh ? ' as root, over SSH' : ' with adb shell' }}. For an interactive shell, use the Terminal tab.</p>
    </section>

    <!-- Apps -->
    <section v-else-if="tab === 'apps'" class="apps">
      <label class="drop" :class="{ over: dragging, busy: installing }" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop">
        <input type="file" :accept="isUvc ? '.vpk' : isSsh ? '.deb' : '.apk'" multiple hidden @change="pickApk">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3M7 8l5-5 5 5M5 21h14"/></svg>
        <span v-if="installing">Installing {{ installing }}…</span>
        <span v-else><strong>Install {{ isUvc ? 'a .vpk' : isSsh ? 'a .deb package' : 'an APK' }}</strong> <span class="muted">— drop it here or click to choose</span></span>
      </label>
      <div class="apps-bar">
        <input v-model="appFilter" class="input" placeholder="Filter apps" spellcheck="false">
        <label v-if="!isUvc" class="check small"><input v-model="showSystem" type="checkbox"> {{ isSsh ? 'System packages' : 'System apps' }}</label>
        <button type="button" class="btn small" @click="loadApps">Refresh</button>
      </div>
      <p v-if="appsError" class="banner bad">{{ appsError }}</p>
      <div v-if="!apps" class="skeleton" style="height: 240px"></div>
      <div v-else class="panel app-list">
        <div v-for="a in filteredApps" :key="a.package" class="app-row" :class="{ disabled: a.disabled }">
          <img v-if="a.kind === 'vita'" class="app-icon" :src="`${base}/apps/${a.package}/icon`" alt="" loading="lazy" @error="(e) => (e.target.style.visibility = 'hidden')">
          <div class="app-info">
            <strong class="ellipsis">{{ a.kind === 'app' || a.kind === 'vita' ? a.name : a.package }}</strong>
            <span class="muted small">
              {{ [a.kind === 'vita' ? a.package : a.kind === 'app' ? 'In the main menu' : a.name !== a.package && a.name, a.version && `v${a.version}`, a.section && a.kind !== 'app' && a.section, a.system && 'system', a.disabled && 'disabled', a.updated && `updated ${dateTime(a.updated)}`].filter(Boolean).join(' · ') }}
            </span>
          </div>
          <div v-if="a.kind === 'vita'" class="app-actions">
            <button type="button" class="btn small" :disabled="appBusy !== ''" @click="appAction(a, 'launch', `Started ${a.name}`)">Open</button>
            <button type="button" class="btn small" :disabled="appBusy !== ''" @click="appAction(a, 'quit', `Closed ${a.name}`)">Quit</button>
          </div>
          <div v-else-if="isSsh" class="app-actions">
            <ConfirmButton v-if="a.kind === 'deb' && !a.system" label="Uninstall" danger :disabled="appBusy !== ''" @confirm="appAction(a, 'uninstall', `Removed ${a.package}`)" />
          </div>
          <div v-else class="app-actions">
            <button type="button" class="btn small" :disabled="appBusy !== '' || a.disabled" @click="appAction(a, 'launch', `Opened ${a.package}`)">Open</button>
            <button type="button" class="btn small" :disabled="appBusy !== ''" @click="appAction(a, 'stop', `Stopped ${a.package}`)">Stop</button>
            <ConfirmButton label="Clear data" confirm="Clear all its data?" :disabled="appBusy !== ''" @confirm="appAction(a, 'clear', `Cleared ${a.package}`)" />
            <ConfirmButton v-if="!a.system" label="Uninstall" danger :disabled="appBusy !== ''" @confirm="appAction(a, 'uninstall', `Uninstalled ${a.package}`)" />
            <ConfirmButton v-else :label="a.disabled ? 'Enable' : 'Disable'" :danger="!a.disabled" :disabled="appBusy !== ''" @confirm="appAction(a, a.disabled ? 'enable' : 'disable', `${a.disabled ? 'Enabled' : 'Disabled'} ${a.package}`)" />
          </div>
        </div>
        <p v-if="!filteredApps.length" class="muted small">No apps match.</p>
      </div>
    </section>

    <!-- Files -->
    <section v-else-if="tab === 'files'" class="files">
      <div class="files-bar">
        <div class="crumbs">
          <button v-for="c in crumbs" :key="c.path" type="button" @click="loadFiles(c.path)">{{ c.name }}</button>
        </div>
        <div class="actions">
          <button type="button" class="btn small" @click="newFolder">New folder</button>
          <label class="btn small" :class="{ disabled: fileBusy }">{{ fileBusy ? 'Uploading…' : 'Upload' }}<input type="file" multiple hidden @change="uploadFiles"></label>
        </div>
      </div>
      <p v-if="filesError" class="banner bad">{{ filesError }}</p>
      <div v-if="!listing" class="skeleton" style="height: 240px"></div>
      <div v-else class="panel file-list">
        <button v-if="dir !== '/'" type="button" class="file-row" @click="loadFiles(dir.replace(/\/[^/]+$/, '') || '/')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg><span>..</span>
        </button>
        <div v-for="e in listing.entries" :key="e.name" class="file-row">
          <button v-if="e.dir" type="button" class="file-name" @click="loadFiles(join(e.name))">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/></svg>
            <span class="ellipsis">{{ e.name }}</span>
          </button>
          <a v-else class="file-name" :href="downloadUrl(e.name)" :title="`Download ${e.name}`">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h9l4 4v14H6zM14 3v5h5"/></svg>
            <span class="ellipsis">{{ e.name }}</span>
          </a>
          <span class="muted small size">{{ e.dir ? '' : bytes(e.size) }}</span>
          <span class="muted small when">{{ dateTime(e.modified) }}</span>
          <ConfirmButton label="Delete" danger class="small" @confirm="removeFile(e)" />
        </div>
        <p v-if="!listing.entries.length" class="muted small">Empty folder.</p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.back { display: inline-flex; align-items: center; gap: 4px; margin-bottom: 12px; color: var(--muted); text-decoration: none; }
.back:hover { color: var(--text); }
.back svg { width: 16px; height: 16px; }
.hero { display: flex; align-items: center; gap: 22px; flex-wrap: wrap; }
.web-frame { display: block; width: 100%; height: calc(100vh - var(--nav-space) - 280px); min-height: 480px; border: 0; border-radius: var(--r); background: var(--card); }
.hero .picture { position: relative; flex: none; width: 180px; height: 120px; }
.hero .picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.who { flex: 1; min-width: 220px; }
.who h1 { margin: 0 0 2px; font-size: 24px; font-weight: 600; letter-spacing: -0.025em; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.chips .chip { display: inline-flex; align-items: center; gap: 6px; max-width: 280px; }
.quick { display: flex; flex-wrap: wrap; gap: 6px; max-width: 360px; justify-content: flex-end; }
.subtabs { display: flex; gap: 2px; margin: 18px 0; padding: 3px; border: 1px solid var(--line); border-radius: var(--r); background: var(--card); overflow-x: auto; scrollbar-width: none; }
.subtabs button { display: inline-flex; align-items: center; gap: 7px; padding: 7px 12px; border: 0; border-radius: var(--r-sm); background: none; color: var(--muted); font-size: 14px; font-weight: 500; white-space: nowrap; cursor: pointer; }
.subtabs button:hover { color: var(--text); }
.subtabs button.on { background: var(--hover); color: var(--text); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.subtabs svg { width: 16px; height: 16px; stroke-width: 1.8; }
.pair { margin-top: 12px; }
.pair ol { margin: 8px 0 12px; padding-left: 20px; display: grid; gap: 12px; line-height: 1.5; }
.pair code { font-size: 12px; word-break: break-all; }
.pair .input { display: block; width: 100%; max-width: 520px; margin-top: 6px; }
.pair .input.pin { max-width: 140px; font-variant-numeric: tabular-nums; letter-spacing: 0.08em; }
.pair .row { display: flex; gap: 8px; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
.card-skel { height: 130px; }
.stat h3 { margin-bottom: 8px; }
.stat .big { margin: 0 0 10px; font-size: 22px; font-weight: 650; letter-spacing: -0.01em; }
.stat .unit { font-size: 14px; font-weight: 500; }
.stat .meter { margin-bottom: 10px; }
.stat p.small { margin: 0; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.stat .mono { margin: 0 0 6px; word-break: break-all; }
.peek { margin-top: 12px; }
.sub { font-weight: 500; letter-spacing: 0; text-transform: none; }
.shot { display: block; max-width: 100%; max-height: 360px; margin-bottom: 12px; border-radius: var(--r-sm); background: #000; cursor: pointer; }
.screen-panel .stage { display: grid; place-items: center; min-height: 300px; margin: 12px 0; border-radius: var(--r); background: #000; overflow: hidden; }
.screen-panel .stage img { display: block; max-width: 100%; max-height: calc(100vh - var(--nav-space) - 330px); }
.screen-row { display: grid; gap: 16px; align-items: center; }
.screen-row.with-remote { grid-template-columns: minmax(0, 1fr) 200px; }
.remote { display: grid; justify-items: center; gap: 16px; padding: 18px 12px; border-radius: 28px; background: linear-gradient(#e9e9eb, #cfd0d4); }
.dpad { position: relative; display: grid; grid-template: repeat(3, 46px) / repeat(3, 46px); padding: 6px; border-radius: 50%; background: #fbfbfc; box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.15); }
.d { display: grid; place-items: center; padding: 0; border: 0; border-radius: 12px; background: none; color: #6b6d72; cursor: pointer; }
.d svg { width: 22px; height: 22px; }
.d:hover, .d.on { background: rgba(0, 0, 0, 0.08); color: #1c1c1e; }
.d.up { grid-area: 1 / 2; } .d.left { grid-area: 2 / 1; } .d.right { grid-area: 2 / 3; } .d.down { grid-area: 3 / 2; }
.d.select { grid-area: 2 / 2; width: 40px; height: 40px; margin: 3px; border-radius: 50%; background: #d9dadd; box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.2); }
.d.select:hover, .d.select.on { background: #c6c7cb; }
.keys { display: flex; gap: 14px; }
.key { display: grid; place-items: center; width: 54px; height: 54px; padding: 0; border: 0; border-radius: 50%; background: #2b2c2f; color: #f2f2f4; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; cursor: pointer; box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3); }
.key svg { width: 20px; height: 20px; fill: currentColor; stroke-width: 1.6; }
.key.cc svg { stroke: none; } .key.cc .knob { fill: #2b2c2f; } .key.cc:hover .knob, .key.cc.on .knob { fill: #45464b; }
.key:hover, .key.on { background: #45464b; }
.remote .hint { margin: 0; color: #6b6d72; text-align: center; }
@media (max-width: 900px) { .screen-row.with-remote { grid-template-columns: 1fr; } }
.screen-row.with-pad { grid-template-columns: minmax(0, 1fr) 300px; }
.stage.tappable img { cursor: crosshair; }
.stage.no-screen { display: grid; place-items: center; min-height: 200px; padding: 20px; text-align: center; background: var(--bg); }
.vita-pad { display: grid; gap: 14px; padding: 16px; border-radius: 26px; background: linear-gradient(#2a2b30, #17181b); color: #e8e8ec; }
.vita-pad button { border: 0; color: inherit; font: inherit; cursor: pointer; }
.shoulders { display: flex; justify-content: space-between; }
.sh { width: 70px; height: 26px; border-radius: 12px 12px 6px 6px; background: #3a3b41; font-size: 12px; font-weight: 700; }
.pad-row { display: flex; align-items: center; justify-content: space-between; }
.cross4 { display: grid; grid-template: repeat(3, 34px) / repeat(3, 34px); }
.c { display: grid; place-items: center; padding: 0; border-radius: 6px; background: #3a3b41; }
.c svg { width: 18px; height: 18px; }
.c.up { grid-area: 1 / 2; } .c.left { grid-area: 2 / 1; } .c.right { grid-area: 2 / 3; } .c.down { grid-area: 3 / 2; }
.face { display: grid; grid-template: repeat(3, 34px) / repeat(3, 34px); }
.f { width: 34px; height: 34px; padding: 0; border-radius: 50%; background: #3a3b41; font-size: 17px; line-height: 1; }
.f.triangle { grid-area: 1 / 2; color: #6fd3b9; } .f.square { grid-area: 2 / 1; color: #e59ad1; }
.f.circle { grid-area: 2 / 3; color: #f0727a; } .f.cross { grid-area: 3 / 2; color: #8fb4f0; }
.vita-pad button:hover { background: #4b4c53; }
.small-row { align-items: flex-end; }
.nub { display: grid; grid-template: repeat(3, 20px) / repeat(3, 20px); padding: 6px; border-radius: 50%; background: #101114; }
.nub button { padding: 0; border-radius: 4px; background: none; font-size: 10px; }
.nub button:nth-child(1) { grid-area: 1 / 2; } .nub button:nth-child(2) { grid-area: 2 / 1; }
.nub button:nth-child(3) { grid-area: 2 / 3; } .nub button:nth-child(4) { grid-area: 3 / 2; }
.mid { display: grid; justify-items: center; gap: 8px; }
.ps { width: 34px; height: 34px; border-radius: 50%; background: #3a3b41; font-size: 10px; font-weight: 800; }
.ss { display: flex; gap: 6px; }
.ss button { padding: 3px 7px; border-radius: 8px; background: #3a3b41; font-size: 9px; font-weight: 700; letter-spacing: 0.04em; }
.vita-pad .hint { margin: 0; color: #9a9ba2; text-align: center; }
.app-icon { flex: none; width: 44px; height: 44px; border-radius: var(--r-sm); object-fit: cover; background: var(--bg); }
@media (max-width: 900px) { .screen-row.with-pad { grid-template-columns: 1fr; } }
.screen-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.screen-bar .btn { margin-left: auto; }
.seg { display: inline-flex; padding: 3px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--bg); }
.seg button { height: 28px; padding: 0 12px; border: 0; border-radius: 7px; background: none; color: var(--muted); font-size: 13px; cursor: pointer; }
.seg button.on { background: var(--card); color: var(--text); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12); }
.input { height: 36px; padding: 0 12px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--card); color: var(--text); font: inherit; font-size: 14px; }
.input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.cmd-row { display: flex; align-items: center; gap: 8px; }
.cmd-row .prompt { flex: none; color: var(--muted); font-size: 13px; }
.cmd-row .input { flex: 1; min-width: 0; }
.presets { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 16px; }
.run { margin-bottom: 10px; padding: 14px 16px; }
.run-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.run-head code { overflow: hidden; font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.run .output { max-height: 420px; }
.run .output.failed { color: var(--down); }
.drop { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; padding: 18px 20px; border: 1.5px dashed var(--line-strong); border-radius: var(--r); background: var(--card); cursor: pointer; }
.drop svg { width: 22px; height: 22px; color: var(--muted); }
.drop.over { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--card)); }
.drop.busy { cursor: wait; }
.apps-bar, .files-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 12px; }
.apps-bar .input { flex: 1; min-width: 180px; }
.check { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); }
.app-list, .file-list { padding: 6px; }
.app-row, .file-row { display: flex; align-items: center; gap: 12px; padding: 9px 10px; border-radius: var(--r-sm); }
.app-row:hover, .file-row:hover { background: var(--hover); }
.app-row.disabled strong { color: var(--muted); }
.app-info { display: grid; flex: 1; min-width: 0; }
.app-info strong { font-weight: 550; }
.app-actions { display: flex; flex: none; flex-wrap: wrap; gap: 6px; }
.app-actions :deep(.btn), .file-row :deep(.btn) { height: 30px; padding: 0 10px; border-radius: 8px; font-size: 13px; }
.crumbs { display: flex; flex: 1; flex-wrap: wrap; align-items: center; gap: 2px; min-width: 0; }
.crumbs button { padding: 4px 8px; border: 0; border-radius: 7px; background: none; color: var(--muted); font-size: 14px; cursor: pointer; }
.crumbs button:hover { background: var(--hover); color: var(--text); }
.crumbs button:last-child { color: var(--text); font-weight: 550; }
.crumbs button + button::before { content: "/"; margin-right: 6px; color: var(--line-strong); }
.files-bar .actions { display: flex; gap: 6px; }
.files-bar label.btn.disabled { opacity: 0.5; pointer-events: none; }
.file-row { width: 100%; border: 0; background: none; color: inherit; text-align: left; font: inherit; }
button.file-row { cursor: pointer; }
.file-row svg { flex: none; width: 18px; height: 18px; color: var(--muted); }
.file-name { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; text-decoration: none; cursor: pointer; }
.file-row .size { width: 80px; text-align: right; }
.file-row .when { width: 160px; text-align: right; }
@media (max-width: 760px) {
  .quick { justify-content: flex-start; max-width: none; }
  .file-row .when { display: none; }
  .app-row { flex-wrap: wrap; }
}
</style>
