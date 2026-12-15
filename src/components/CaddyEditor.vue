<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { MkdConfirmButton as ConfirmButton } from 'mkd-ui';
import { getJson, post, refreshStatus } from '../api.js';
import { describe, newBlock, parse, serialize, tidy, toBody, toForm } from '../caddyfile.js';
import { toast } from '../toast.js';

// The shown server's Caddyfile as a list of sites (server/caddy.js saves it; Caddy validates it first).
const props = defineProps({ open: Boolean });
const emit = defineEmits(['close']);

const RESTART_KEY = 'mkd-caddy-restart';

const dialog = ref(null);
const formDialog = ref(null);
const items = ref([]);
const original = ref('');
const mtime = ref(0);
const error = ref('');
const loaded = ref(false);
const saving = ref(false);
const raw = ref(null); // text while the whole file is edited, else null
const restart = ref(true);
try {
  restart.value = localStorage.getItem(RESTART_KEY) !== '0';
} catch {}
watch(restart, (on) => {
  try {
    localStorage.setItem(RESTART_KEY, on ? '1' : '0');
  } catch {}
});

const text = computed(() => (raw.value !== null ? raw.value : serialize(items.value)));
const dirty = computed(() => loaded.value && text.value !== original.value);
const blocks = computed(() => items.value.filter((i) => i.type === 'block'));
const sites = computed(() => blocks.value.filter((b) => b.kind === 'site'));
const others = computed(() => blocks.value.filter((b) => b.kind !== 'site'));

const KINDS = {
  proxy: { label: 'Reverse proxy', icon: 'M4 12h14M13 6l6 6-6 6' },
  static: { label: 'Static site', icon: 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z' },
  redirect: { label: 'Redirect', icon: 'M5 19V11a4 4 0 0 1 4-4h10M15 3l4 4-4 4' },
  custom: { label: 'Custom', icon: 'M8 7l-5 5 5 5M16 7l5 5-5 5' },
};

async function load() {
  loaded.value = false;
  error.value = '';
  raw.value = null;
  try {
    const file = await getJson('/api/caddy');
    original.value = file.content;
    items.value = parse(file.content);
    mtime.value = file.mtime;
    loaded.value = true;
  } catch (err) {
    error.value = err.message;
  }
}

watch(() => props.open, (open) => {
  if (!open) return dialog.value?.close();
  items.value = [];
  dialog.value.showModal();
  load();
});

// A link for addresses that are plain host names.
function siteUrl(address) {
  const first = address.split(/[\s,]+/)[0];
  if (/^https?:\/\//.test(first)) return /\/\/:/.test(first) ? null : first;
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(first) ? `https://${first}` : null;
}

// ---- The site dialog (add and edit)

const editing = ref(null); // the block being edited, or 'new'
const form = reactive({ address: '', note: '', type: 'proxy', upstream: '', root: '', spa: true, to: '', permanent: true, tailnet: false, body: '' });
const formError = ref('');
const addressInput = ref(null);

function openForm(block) {
  formError.value = '';
  editing.value = block || 'new';
  const fields = block ? toForm(block.body) : null;
  Object.assign(form, {
    address: block?.address ?? '',
    note: block?.comment.join('\n') ?? '',
    type: block ? (fields?.type || 'custom') : 'proxy',
    upstream: '', root: '', spa: true, to: '', permanent: true, tailnet: false,
    body: block ? block.body.join('\n') : '',
    ...(fields || {}),
  });
  formDialog.value.showModal();
  nextTick(() => addressInput.value?.focus());
}

const isSite = computed(() => editing.value === 'new' || editing.value?.kind === 'site');

function checkForm() {
  if (isSite.value && !form.address.trim()) return 'An address is needed, e.g. example.com or :8080';
  if (/[{}\n]/.test(form.address)) return 'The address can’t contain braces';
  if (form.type === 'proxy' && !/^\S+$/.test(form.upstream.trim())) return 'Where should requests go? e.g. localhost:3000';
  if (form.type === 'static' && !/^\/\S*$/.test(form.root.trim())) return 'The folder must be an absolute path, e.g. /var/www/site';
  if (form.type === 'redirect' && !/^\S+$/.test(form.to.trim())) return 'Where should it redirect to?';
  if (form.type === 'custom' && (form.body.split('{').length !== form.body.split('}').length)) return 'The braces in the directives don’t match';
  return '';
}

function submitForm() {
  formError.value = checkForm();
  if (formError.value) return;
  const fields = {
    address: isSite.value ? form.address.trim().replace(/\s+/g, ' ') : editing.value.address,
    comment: form.note.trim() ? form.note.trim().split('\n').map((l) => l.trim()) : [],
    body: toBody(form),
  };
  if (editing.value === 'new') {
    const list = [...items.value];
    // Before trailing blank lines, after one blank line.
    let at = list.length;
    while (at > 0 && list[at - 1].type === 'text' && list[at - 1].lines.every((l) => !l.trim())) at--;
    list.splice(at, 0, { type: 'text', id: `gap-${Date.now()}`, lines: [''] }, newBlock(fields));
    items.value = tidy(list);
  } else {
    Object.assign(editing.value, fields, { dirty: true });
    items.value = [...items.value];
  }
  formDialog.value.close();
}

function toggle(block) {
  block.disabled = !block.disabled;
  block.dirty = true;
  items.value = [...items.value];
}

function remove(block) {
  items.value = tidy(items.value.filter((i) => i !== block));
}

// ---- The whole file

function editRaw() {
  raw.value = serialize(items.value);
}

function doneRaw() {
  items.value = parse(raw.value);
  raw.value = null;
}

function discard() {
  raw.value = null;
  items.value = parse(original.value);
  error.value = '';
}

async function save() {
  if (!dirty.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const content = text.value;
    const result = await post('/api/caddy', { content, mtime: mtime.value, restart: restart.value });
    mtime.value = result.mtime;
    original.value = content;
    if (raw.value === null) items.value = parse(content);
    toast(result.restarted ? 'Caddyfile saved, Caddy restarted' : 'Caddyfile saved');
    if (result.restarted) setTimeout(refreshStatus, 1500);
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}

function onKeydown(e) {
  if ((e.metaKey || e.ctrlKey) && e.key === 's') {
    e.preventDefault();
    save();
  }
}

function onCancel(e) {
  if (e.target !== dialog.value) return;
  if (dirty.value) e.preventDefault();
}
</script>

<template>
  <dialog ref="dialog" class="sheet caddy" @close="emit('close')" @cancel="onCancel" @keydown="onKeydown">
    <header class="sheet-head">
      <h3>Caddy</h3>
      <span v-if="loaded && raw === null" class="muted small count">{{ sites.length }} {{ sites.length === 1 ? 'site' : 'sites' }}</span>
      <span class="spacer"></span>
      <template v-if="loaded">
        <button v-if="raw === null" type="button" class="btn small" @click="editRaw">Edit file</button>
        <button v-else type="button" class="btn small" @click="doneRaw">Back to sites</button>
        <button v-if="raw === null" type="button" class="btn small primary" @click="openForm(null)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Add site
        </button>
      </template>
      <ConfirmButton v-if="dirty" class="small" label="Close" confirm="Discard changes?" @confirm="dialog.close()" />
      <button v-else type="button" class="btn small" @click="dialog.close()">Close</button>
    </header>

    <pre v-if="error" class="output error-text err">{{ error }}</pre>
    <div v-if="!loaded && !error" class="skeleton" style="height: 240px; border-radius: var(--r)"></div>

    <textarea v-if="loaded && raw !== null" v-model="raw" class="output rawtext" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>

    <div v-else-if="loaded" class="list-wrap">
      <ul class="sites">
        <li v-for="b in sites" :key="b.id" class="site" :class="{ disabled: b.disabled }">
          <span class="kind" :class="describe(b).kind" :title="describe(b).label">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="KINDS[describe(b).kind].icon"/></svg>
          </span>
          <div class="site-main">
            <div class="site-addr">
              <a v-if="siteUrl(b.address) && !b.disabled" :href="siteUrl(b.address)" target="_blank" rel="noopener">{{ b.address }}</a>
              <span v-else>{{ b.address }}</span>
              <span v-if="b.disabled" class="chip">Off</span>
              <span v-if="b.dirty && !b.original.length" class="chip new">New</span>
              <span v-else-if="b.dirty" class="chip new">Edited</span>
            </div>
            <div class="site-what">
              <span>{{ describe(b).label }}</span>
              <template v-if="describe(b).target"><span class="arrow">→</span><code>{{ describe(b).target }}</code></template>
            </div>
            <div v-if="describe(b).tags.length || b.comment.length" class="site-meta">
              <span v-for="t in describe(b).tags" :key="t" class="chip">{{ t }}</span>
              <span v-if="b.comment.length" class="note" :title="b.comment.join('\n')">{{ b.comment.join(' ') }}</span>
            </div>
          </div>
          <div class="site-actions">
            <button type="button" class="btn small" @click="openForm(b)">Edit</button>
            <button type="button" class="btn small" :title="b.disabled ? 'Turn this site back on' : 'Comment it out, keeping it in the file'" @click="toggle(b)">{{ b.disabled ? 'Enable' : 'Disable' }}</button>
            <ConfirmButton class="small" danger label="Remove" confirm="Remove?" @confirm="remove(b)" />
          </div>
        </li>
      </ul>
      <p v-if="!sites.length" class="muted empty-sites">No sites yet. Add one to start.</p>

      <template v-if="others.length">
        <p class="section-label">Other blocks</p>
        <ul class="sites">
          <li v-for="b in others" :key="b.id" class="site compact">
            <span class="kind custom"><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="KINDS.custom.icon"/></svg></span>
            <div class="site-main">
              <div class="site-addr">{{ b.kind === 'global' ? 'Global options' : b.address }}</div>
            </div>
            <div class="site-actions">
              <button type="button" class="btn small" @click="openForm(b)">Edit</button>
            </div>
          </li>
        </ul>
      </template>
    </div>

    <footer v-if="dirty" class="savebar">
      <span class="small"><b class="pending"></b>Unsaved changes</span>
      <span class="spacer"></span>
      <label class="restart small" title="Restart Caddy after saving, so the change takes effect">
        <input v-model="restart" type="checkbox"> Restart Caddy
      </label>
      <button type="button" class="btn small" :disabled="saving" @click="discard">Discard</button>
      <button type="button" class="btn small primary" :disabled="saving" @click="save">{{ saving ? 'Checking…' : 'Save' }}</button>
    </footer>

    <!-- Add or edit one site. -->
    <dialog ref="formDialog" class="sheet site-form" @close="editing = null">
      <form @submit.prevent="submitForm">
        <header class="sheet-head">
          <h3>{{ editing === 'new' ? 'Add site' : isSite ? 'Edit site' : 'Edit block' }}</h3>
        </header>

        <template v-if="isSite">
          <label class="field">
            <span>Address</span>
            <input ref="addressInput" v-model="form.address" class="input" placeholder="example.com, :8080 or http://:8446" autocapitalize="off" spellcheck="false">
          </label>
          <div class="field">
            <span>Type</span>
            <div class="seg" role="radiogroup">
              <button v-for="(k, key) in KINDS" :key="key" type="button" role="radio" :aria-checked="form.type === key" :class="{ on: form.type === key }" @click="form.type = key">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="k.icon"/></svg>{{ k.label }}
              </button>
            </div>
          </div>
        </template>

        <label v-if="form.type === 'proxy' && isSite" class="field">
          <span>Send requests to</span>
          <input v-model="form.upstream" class="input mono" placeholder="localhost:3000" autocapitalize="off" spellcheck="false">
        </label>
        <template v-if="form.type === 'static' && isSite">
          <label class="field">
            <span>Folder</span>
            <input v-model="form.root" class="input mono" placeholder="/var/www/site" autocapitalize="off" spellcheck="false">
          </label>
          <label class="check"><input v-model="form.spa" type="checkbox"> Single-page app <span class="muted">(unknown paths get index.html)</span></label>
        </template>
        <template v-if="form.type === 'redirect' && isSite">
          <label class="field">
            <span>Redirect to</span>
            <input v-model="form.to" class="input mono" placeholder="https://example.com{uri}" autocapitalize="off" spellcheck="false">
          </label>
          <label class="check"><input v-model="form.permanent" type="checkbox"> Permanent <span class="muted">(301)</span></label>
        </template>
        <label v-if="form.type !== 'custom' && isSite" class="check"><input v-model="form.tailnet" type="checkbox"> Tailnet only <span class="muted">(others get 403)</span></label>

        <label v-if="form.type === 'custom' || !isSite" class="field">
          <span>Directives</span>
          <textarea v-model="form.body" class="output mono body" spellcheck="false" autocapitalize="off" placeholder="reverse_proxy localhost:3000"></textarea>
        </label>

        <label class="field">
          <span>Note <span class="muted">(written as a comment above it)</span></span>
          <input v-model="form.note" class="input" placeholder="Optional">
        </label>

        <p v-if="formError" class="error-text small">{{ formError }}</p>
        <footer class="form-actions">
          <button type="button" class="btn small" @click="formDialog.close()">Cancel</button>
          <button type="submit" class="btn small primary">{{ editing === 'new' ? 'Add' : 'Done' }}</button>
        </footer>
      </form>
    </dialog>
  </dialog>
</template>

<style scoped>
.caddy { width: min(860px, calc(100vw - 32px)); }
.sheet-head h3 { margin: 0; }
.spacer { flex: 1; }
.btn svg { width: 14px; height: 14px; margin-right: 4px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.err { max-height: 180px; margin-bottom: 10px; }
.rawtext { width: 100%; height: min(65vh, 720px); resize: vertical; border: 0; outline: none; color: var(--text); }
.list-wrap { max-height: min(65vh, 720px); overflow: hidden auto; margin: 0 -4px; padding: 0 4px; }

.sites { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.site {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--card);
  transition: border-color 0.15s;
}
.site:hover { border-color: var(--line-strong); }
.site.disabled { opacity: 0.55; }
.site.compact { padding: 8px 14px; }
.kind { display: grid; flex: none; place-items: center; width: 36px; height: 36px; border-radius: var(--r-sm); background: var(--line); color: var(--muted); }
.kind svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.kind.proxy { background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent); }
.kind.static { background: color-mix(in srgb, var(--up) 16%, transparent); color: var(--up); }
.kind.redirect { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
.site-main { display: grid; flex: 1; grid-template-columns: minmax(0, 1fr); gap: 3px; min-width: 0; }
.site-addr { display: flex; align-items: center; gap: 8px; min-width: 0; font-weight: 600; }
.site-addr a, .site-addr > span:first-child { overflow: hidden; color: var(--text); text-decoration: none; text-overflow: ellipsis; white-space: nowrap; }
.site-addr a:hover { text-decoration: underline; }
.site-what { overflow: hidden; color: var(--muted); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.site-what code { color: var(--text); font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
.arrow { margin: 0 6px; opacity: 0.6; }
.site-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 3px; }
.note { flex: 1 1 0; min-width: 0; overflow: hidden; color: var(--muted); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.chip.new { border-color: color-mix(in srgb, var(--accent) 45%, var(--line)); color: var(--accent); }
.site-actions { display: flex; flex: none; gap: 6px; opacity: 0.85; }
.site:hover .site-actions { opacity: 1; }
.section-label { margin: 18px 2px 8px; color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }
.empty-sites { margin: 24px 0; text-align: center; }

.savebar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--card);
}
.pending { display: inline-block; width: 8px; height: 8px; margin-right: 8px; border-radius: 50%; background: var(--warn); }
.restart, .check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; }
.restart { color: var(--muted); }

.site-form { width: min(520px, calc(100vw - 32px)); }
.site-form form { display: grid; gap: 14px; }
.field { display: grid; gap: 6px; font-size: 13px; }
.field > span { color: var(--muted); font-weight: 550; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.body { width: 100%; min-height: 160px; resize: vertical; border: 0; outline: none; color: var(--text); }
.check { font-size: 13px; }
.seg { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--bg); }
.seg button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 6px;
  border: 0;
  border-radius: 7px;
  background: none;
  color: var(--muted);
  font-size: 12.5px;
  white-space: nowrap;
  cursor: pointer;
}
.seg button svg { width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.seg button.on { background: var(--card); color: var(--text); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12); }
.form-actions { display: flex; justify-content: flex-end; gap: 8px; }

@media (max-width: 640px) {
  .caddy { padding: 14px; }
  .count { display: none; }
  .caddy > .sheet-head { flex-wrap: wrap; }
  .caddy > .sheet-head h3 { flex: 1 0 100%; overflow: visible; }
  .caddy > .sheet-head .spacer { display: none; }
  .site { flex-wrap: wrap; }
  .site-actions { width: 100%; justify-content: flex-end; }
  .seg { grid-template-columns: repeat(2, 1fr); }
  .savebar { flex-wrap: wrap; }
}
</style>
