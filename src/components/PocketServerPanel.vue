<script setup>
import { computed, onMounted, ref } from 'vue';
import { MkdConfirmButton as ConfirmButton } from 'mkd-ui';
import { getJson, post, upload } from '../api.js';
import { bytes, dateTime } from '../format.js';
import { attempt, toast } from '../toast.js';

// PocketServer on the iPhone (server/pocketserver.js): its settings, the home page and deployed sites.
const props = defineProps({ device: String });
const api = computed(() => `/api/devices/${encodeURIComponent(props.device)}/pocketserver`);

const info = ref(null);
const error = ref('');
const form = ref({ enabled: true, keepAwake: false, port: 8080 });
const saving = ref(false);

async function load() {
  try {
    info.value = await getJson(api.value);
    form.value = { enabled: info.value.enabled, keepAwake: info.value.keepAwake, port: info.value.port };
    error.value = '';
  } catch (err) {
    error.value = err.message;
  }
}

const changed = computed(() => info.value && (form.value.enabled !== info.value.enabled
  || form.value.keepAwake !== info.value.keepAwake || Number(form.value.port) !== info.value.port));

// The daemon restarts to pick up its settings; launchd brings it back within a few seconds.
const later = (ms) => new Promise((r) => setTimeout(r, ms));
async function save() {
  saving.value = true;
  const ok = await attempt(() => post(`${api.value}/settings`, { ...form.value, port: Number(form.value.port) }), 'Saved, restarting the server');
  if (ok) { await later(6000); await load(); }
  saving.value = false;
}

async function restart() {
  saving.value = true;
  if (await attempt(() => post(`${api.value}/restart`), 'Restarting the server')) { await later(6000); await load(); }
  saving.value = false;
}

const state = computed(() => {
  const s = info.value;
  if (!s) return null;
  if (!s.enabled) return ['Turned off', 'off'];
  if (!s.running) return ['Not running', 'bad'];
  if (!s.answering) return [s.keepAwake ? 'Running, not answering' : 'Running, not answering (the phone may be asleep)', 'warn'];
  return ['Serving', 'ok'];
});
const siteUrl = (name) => (info.value?.url ? `${info.value.url}${encodeURIComponent(name)}/` : null);

// ---------- home page ----------
const homeValue = computed(() => (info.value?.home.kind === 'site' ? info.value.home.site : info.value?.home.kind || 'list'));
async function setHome(site) {
  if (site === 'custom') return;
  await attempt(() => post(`${api.value}/home`, { site: site === 'list' ? null : site }), site === 'list' ? '"/" lists the sites' : `"/" opens ${site}`);
  load();
}

// ---------- deploying ----------
const siteName = ref('');
const deploying = ref('');
const dragging = ref(false);
const clean = (s) => s.replace(/\.zip$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);

// files: [{ file, path }] for a folder or loose files, or a single .zip (extracted on the phone).
async function deploy(files, guess) {
  const site = clean(siteName.value.trim() || guess || '');
  if (!site) { toast('Name the site first', 'error'); return; }
  const zip = files.length === 1 && /\.zip$/i.test(files[0].file.name);
  const replacing = info.value?.sites.some((s) => s.name === site);
  deploying.value = `Starting ${site}…`;
  try {
    await post(`${api.value}/deploy/begin`, { site });
    let n = 0;
    for (const { file, path } of files) {
      n += 1;
      deploying.value = zip ? `Uploading ${file.name} (${bytes(file.size)})…` : `Uploading ${n} of ${files.length}: ${path}`;
      await upload(`${api.value}/deploy/file`, zip ? { site, unzip: '1' } : { site, path }, file);
    }
    deploying.value = 'Publishing…';
    await post(`${api.value}/deploy/commit`, { site });
    toast(`${replacing ? 'Updated' : 'Deployed'} ${site}`);
    siteName.value = '';
  } catch (err) {
    toast(`Deploy failed: ${err.message}`, 'error');
  }
  deploying.value = '';
  load();
}

function pickZip(e) {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (f) deploy([{ file: f, path: f.name }], f.name);
}

function pickFolder(e) {
  const list = [...(e.target.files || [])];
  e.target.value = '';
  if (!list.length) return;
  deploy(list.map((f) => ({ file: f, path: f.webkitRelativePath || f.name })), list[0].webkitRelativePath?.split('/')[0]);
}

function onDrop(e) {
  dragging.value = false;
  const list = [...(e.dataTransfer?.files || [])];
  if (!list.length) return;
  deploy(list.map((f) => ({ file: f, path: f.name })), list.length === 1 ? list[0].name : '');
}

async function removeSite(site) {
  await attempt(() => post(`${api.value}/sites/${encodeURIComponent(site.name)}/delete`), `Deleted ${site.name}`);
  load();
}

onMounted(load);
</script>

<template>
  <section class="ps">
    <p v-if="error" class="banner bad">{{ error }}</p>
    <div v-if="!info && !error" class="skeleton" style="height: 260px"></div>

    <template v-if="info">
      <div class="top">
        <!-- Server -->
        <div class="panel">
          <h3>Server</h3>
          <div class="state">
            <span class="chip" :class="state[1]"><span class="sdot" :class="state[1] === 'ok' ? 'up' : 'down'"></span>{{ state[0] }}</span>
            <a v-if="info.url && info.enabled" class="mono small" :href="info.url" target="_blank" rel="noopener">{{ info.url }}</a>
          </div>
          <div class="form">
            <label class="check"><input v-model="form.enabled" type="checkbox"> On</label>
            <label class="check" title="The phone doesn't sleep while the server is on, so it answers with the screen locked. Keep it plugged in.">
              <input v-model="form.keepAwake" type="checkbox"> Stay awake
            </label>
            <label class="port small muted">Port <input v-model="form.port" class="input" type="number" min="1024" max="65535"></label>
          </div>
          <div class="actions">
            <button type="button" class="btn small" :disabled="!changed || saving" @click="save">{{ saving ? 'Working…' : 'Save' }}</button>
            <button type="button" class="btn small" :disabled="saving" @click="restart">Restart</button>
            <button type="button" class="btn small" :disabled="saving" @click="load">Refresh</button>
          </div>
          <p class="muted small note">Without “Stay awake” the server only answers while the phone is awake.</p>
        </div>

        <!-- Home page -->
        <div class="panel">
          <h3>Home page</h3>
          <p class="muted small">What <span class="mono">{{ info.url || '/' }}</span> shows.</p>
          <select class="input" :value="homeValue" @change="setHome($event.target.value)">
            <option value="list">List of sites</option>
            <option v-if="info.home.kind === 'custom'" value="custom">Its own index.html</option>
            <option v-for="s in info.sites" :key="s.name" :value="s.name">{{ s.name }}</option>
          </select>
          <p v-if="info.home.kind === 'custom'" class="muted small note">There's an index.html in the server's folder (PocketServer's “It works” page, or your own). Picking another option replaces it.</p>
          <p v-if="info.loose.length" class="muted small note">Also loose in the folder: {{ info.loose.join(', ') }}</p>
        </div>
      </div>

      <!-- Deploy -->
      <div class="panel deploy">
        <h3>Deploy a site</h3>
        <div class="deploy-bar">
          <input v-model="siteName" class="input" list="ps-sites" placeholder="Site name (default: the zip or folder name)" spellcheck="false" :disabled="!!deploying">
          <datalist id="ps-sites"><option v-for="s in info.sites" :key="s.name" :value="s.name" /></datalist>
          <label class="btn small" :class="{ disabled: deploying }">Upload .zip<input type="file" accept=".zip" hidden @change="pickZip"></label>
          <label class="btn small" :class="{ disabled: deploying }">Upload folder<input type="file" webkitdirectory hidden @change="pickFolder"></label>
        </div>
        <label class="drop" :class="{ over: dragging, busy: deploying }" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3M7 8l5-5 5 5M5 21h14"/></svg>
          <span v-if="deploying">{{ deploying }}</span>
          <span v-else><strong>Drop a .zip or files here</strong> <span class="muted">— a site with the same name is replaced</span></span>
        </label>
        <p class="muted small note">Each site is a folder served at <span class="mono">/name/</span>, so links inside it should be relative (<span class="mono">css/site.css</span>, not <span class="mono">/css/site.css</span>). A zip holding a single folder is unpacked from inside that folder.</p>
      </div>

      <!-- Sites -->
      <div class="panel list">
        <h3>Sites</h3>
        <div v-for="s in info.sites" :key="s.name" class="row">
          <div class="info">
            <strong class="ellipsis">
              <a v-if="siteUrl(s.name)" :href="siteUrl(s.name)" target="_blank" rel="noopener">{{ s.name }}</a><template v-else>{{ s.name }}</template>
              <span v-if="info.home.kind === 'site' && info.home.site === s.name" class="chip">Home page</span>
            </strong>
            <span class="muted small">{{ [`${s.files} file${s.files === 1 ? '' : 's'}`, bytes(s.size), dateTime(s.modified), !s.hasIndex && 'no index.html (shows a file list)'].filter(Boolean).join(' · ') }}</span>
          </div>
          <div class="row-actions">
            <button v-if="!(info.home.kind === 'site' && info.home.site === s.name)" type="button" class="btn small" @click="setHome(s.name)">Make home page</button>
            <ConfirmButton label="Delete" danger class="small" @confirm="removeSite(s)" />
          </div>
        </div>
        <p v-if="!info.sites.length" class="muted small">No sites yet. Deploy one above.</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.ps { display: grid; gap: 12px; }
.top { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
.state { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
.state .chip { display: inline-flex; align-items: center; gap: 6px; }
.chip.ok { color: var(--up); }
.chip.bad { color: var(--down); }
.form { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; margin-bottom: 14px; }
.check { display: inline-flex; align-items: center; gap: 6px; }
.port { display: inline-flex; align-items: center; gap: 8px; }
.port .input { width: 96px; }
.note { margin: 12px 0 0; }
select.input { width: 100%; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.deploy-bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.deploy-bar .input { flex: 1; min-width: 200px; }
label.btn.disabled { opacity: 0.5; pointer-events: none; }
.drop { display: flex; align-items: center; gap: 12px; padding: 18px 20px; border: 1.5px dashed var(--line-strong); border-radius: var(--r); cursor: pointer; }
.drop svg { flex: none; width: 22px; height: 22px; color: var(--muted); }
.drop.over { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--card)); }
.drop.busy { cursor: wait; }
.list { padding-bottom: 8px; }
.row { display: flex; align-items: center; gap: 12px; margin: 0 -10px; padding: 9px 10px; border-radius: var(--r-sm); }
.row:hover { background: var(--hover); }
.info { display: grid; flex: 1; min-width: 0; }
.info strong { display: flex; align-items: center; gap: 8px; font-weight: 550; }
.info a { color: inherit; }
.row-actions { display: flex; flex: none; flex-wrap: wrap; gap: 6px; }
.row-actions :deep(.btn) { height: 30px; padding: 0 10px; border-radius: 8px; font-size: 13px; }
@media (max-width: 760px) {
  .row { flex-wrap: wrap; }
}
</style>
