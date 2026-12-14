<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import ConfirmButton from '../components/ConfirmButton.vue';
import EmptyState from '../components/EmptyState.vue';
import JobOutput from '../components/JobOutput.vue';
import { getJson, post } from '../api.js';
import { iconSrc } from '../apps.js';
import { bytes, dateTime } from '../format.js';
import { attempt } from '../toast.js';

// Builds from Gitea deployed to this server, and rolling back to archived ones (server/deploy.js).
const data = ref(null);
const error = ref('');
const jobRunning = ref(false);
const jobOutput = ref(null);
// Per project: the picked tag or branch, and whether every archive is listed.
const picked = reactive({});
const allArchives = reactive({});

const ARCHIVES_SHOWN = 6;

// 1.10.2 > 1.9.0; anything that isn't a version sorts by name.
function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/);
  const pb = String(b).replace(/^v/, '').split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return y === undefined ? 0 : (/^\d+$/.test(y) ? -1 : 1);
    if (y === undefined) return /^\d+$/.test(x) ? 1 : -1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function latestTag(project) {
  return [...(project.tags || [])].sort((a, b) => compareVersions(b.name, a.name))[0] || null;
}

// The newest thing in Gitea: the default branch's version or the latest tag, whichever is higher.
function giteaNewest(project) {
  const tag = latestTag(project)?.name;
  const branch = project.branches?.find((b) => b.name === 'main' || b.name === 'master') || project.branches?.[0];
  const candidates = [tag, branch?.version].filter(Boolean);
  return candidates.sort((a, b) => compareVersions(b, a))[0] || null;
}

function status(project) {
  const running = project.installed?.version;
  const newest = giteaNewest(project);
  if (!running || !newest) return null;
  const diff = compareVersions(newest, running);
  if (diff > 0) return { kind: 'warn', text: `${newest} available` };
  if (diff < 0) return { kind: 'muted', text: 'Newer than Gitea (not pushed)' };
  return { kind: 'good', text: 'Up to date' };
}

const projects = computed(() => data.value?.projects ?? []);

function defaultRef(project) {
  const branch = project.branches?.find((b) => b.name === 'main' || b.name === 'master');
  const tag = latestTag(project);
  if (tag && (!branch?.version || compareVersions(tag.name, branch.version) >= 0)) return tag.name;
  return branch?.name || tag?.name || '';
}

async function load() {
  try {
    const result = await getJson('/api/deploy');
    data.value = result;
    for (const p of result.projects) if (!picked[p.id]) picked[p.id] = defaultRef(p);
    error.value = '';
  } catch (err) {
    error.value = err.message;
  }
}

function refLabel(project, ref) {
  const tag = project.tags?.find((t) => t.name === ref);
  if (tag) return `${ref}${tag.asset ? ' (release build)' : ''}`;
  const branch = project.branches?.find((b) => b.name === ref);
  return branch ? `${ref}${branch.version ? ` (${branch.version})` : ''}` : ref;
}

async function deploy(project) {
  const ref = picked[project.id];
  if (!ref) return;
  if (await attempt(() => post('/api/deploy/start', { project: project.id, ref }), `Deploying ${project.name} ${ref}`)) jobOutput.value?.poll();
}

async function rollback(project, archive) {
  if (await attempt(() => post('/api/deploy/rollback', { project: project.id, archive: archive.name }), `Rolling back ${project.name} to ${archive.version}`)) jobOutput.value?.poll();
}

const shownArchives = (project) => {
  const list = project.installed?.archives ?? [];
  return allArchives[project.id] ? list : list.slice(0, ARCHIVES_SHOWN);
};

onMounted(load);
</script>

<template>
  <div class="deploy">
    <header class="page-head">
      <p class="muted">Builds from Gitea. A tag with a release build is downloaded; anything else is built on this dashboard’s machine, then installed on the server. A failed health check puts the previous build back.</p>
      <button type="button" class="btn small" :disabled="jobRunning" @click="load">Refresh</button>
    </header>

    <JobOutput ref="jobOutput" class="panel" url="/api/deploy/job" @running="jobRunning = $event" @done="load" />

    <EmptyState v-if="error && !data" error title="Could not load deployments" :text="error" />
    <template v-else-if="!data">
      <div v-for="n in 2" :key="n" class="skeleton" style="height: 220px; border-radius: var(--r)"></div>
    </template>
    <EmptyState
      v-else-if="!projects.length"
      title="Nothing to deploy here"
      text="Add projects for this server to deploy.json on the main dashboard."
    />
    <p v-if="data && !data.gitea" class="banner bad">GITEA_URL is not set on the main dashboard, so Gitea can’t be read.</p>

    <section v-for="project in projects" :key="project.id" class="panel project">
      <header class="project-head">
        <img v-if="project.icon" :src="iconSrc(project.icon)" alt="" class="project-icon">
        <div class="project-title">
          <h2>{{ project.name }}</h2>
          <a v-if="project.url" :href="project.url" target="_blank" rel="noopener" class="muted small">{{ project.repo }}</a>
          <span v-else class="muted small">{{ project.repo }}</span>
        </div>
        <div class="running">
          <span class="muted small">Running</span>
          <strong class="version">{{ project.installed?.version || 'unknown' }}</strong>
          <span v-if="status(project)" class="chip" :class="status(project).kind">{{ status(project).text }}</span>
        </div>
      </header>

      <p v-if="project.installedError" class="error-text small">Server: {{ project.installedError }}</p>
      <p v-if="project.installed?.service" class="muted small svc">
        {{ project.installed.service.unit }} · {{ project.installed.service.active }}<template v-if="project.installed.service.since"> since {{ dateTime(project.installed.service.since) }}</template>
      </p>

      <div class="block">
        <h3>Deploy</h3>
        <p v-if="project.error" class="error-text small">Gitea: {{ project.error }}</p>
        <div v-else class="deploy-row">
          <select v-model="picked[project.id]" class="input select" :disabled="jobRunning" aria-label="Tag or branch">
            <optgroup v-if="project.branches?.length" label="Branches">
              <option v-for="b in project.branches" :key="`b-${b.name}`" :value="b.name">{{ refLabel(project, b.name) }} · {{ b.sha }}</option>
            </optgroup>
            <optgroup v-if="project.tags?.length" label="Tags">
              <option v-for="t in [...project.tags].sort((a, b) => compareVersions(b.name, a.name))" :key="`t-${t.name}`" :value="t.name">{{ refLabel(project, t.name) }}</option>
            </optgroup>
          </select>
          <ConfirmButton
            class="small primary"
            label="Deploy"
            :confirm="`Deploy ${picked[project.id]}? Click again`"
            :disabled="jobRunning || !picked[project.id] || !project.installed"
            @confirm="deploy(project)"
          />
        </div>
        <p v-if="!project.error" class="muted small hint">
          <template v-if="latestTag(project)">Latest tag {{ latestTag(project).name }}<template v-if="latestTag(project).date"> ({{ dateTime(Date.parse(latestTag(project).date)) }})</template>.</template>
          <template v-for="b in project.branches?.filter((x) => x.name === 'main' || x.name === 'master')" :key="b.name">
            {{ b.name }} is at {{ b.sha }}<template v-if="b.version">, version {{ b.version }}</template>: “{{ b.message }}”.
          </template>
        </p>
      </div>

      <div class="block">
        <h3>Roll back</h3>
        <p v-if="!project.installed?.archives?.length" class="muted small">No archived builds yet. Every deploy keeps the build it replaces.</p>
        <ul v-else class="archives">
          <li v-for="a in shownArchives(project)" :key="a.name">
            <span class="version">{{ a.version }}</span>
            <span class="muted small ellipsis" :title="a.name">{{ dateTime(a.mtime) }} · {{ bytes(a.size) }}</span>
            <ConfirmButton
              class="small"
              label="Roll back"
              :confirm="`Install ${a.version}? Click again`"
              :disabled="jobRunning"
              @confirm="rollback(project, a)"
            />
          </li>
        </ul>
        <button
          v-if="(project.installed?.archives?.length || 0) > ARCHIVES_SHOWN"
          type="button"
          class="link small"
          @click="allArchives[project.id] = !allArchives[project.id]"
        >{{ allArchives[project.id] ? 'Show fewer' : `Show all ${project.installed.archives.length}` }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.deploy { display: grid; gap: 16px; }
.page-head { margin-bottom: 0; flex-wrap: nowrap; align-items: flex-start; }
.page-head p { max-width: 70ch; }
.project { display: grid; gap: 14px; }
.project-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.project-icon { width: 44px; height: 44px; border-radius: var(--r-sm); object-fit: contain; }
.project-title { display: grid; flex: 1; min-width: 0; }
.project-title h2 { margin: 0; font-size: 18px; font-weight: 600; }
.project-title a { text-decoration: none; }
.project-title a:hover { text-decoration: underline; }
.running { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.version { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; }
.running .version { font-size: 18px; }
.chip.good { border-color: color-mix(in srgb, var(--up) 45%, var(--line)); color: var(--up); }
.svc { margin: -6px 0 0; }
.block h3 { margin-bottom: 10px; }
.block { padding-top: 14px; border-top: 1px solid var(--line); }
.deploy-row { display: flex; gap: 8px; align-items: center; }
.select { flex: 1; min-width: 0; height: 30px; padding: 0 8px; border-radius: 8px; font-size: 13px; }
.hint { margin: 8px 0 0; }
.archives { display: grid; margin: 0; padding: 0; list-style: none; }
.archives li { display: grid; grid-template-columns: minmax(80px, auto) 1fr auto; align-items: center; gap: 12px; padding: 6px 0; border-top: 1px solid var(--line); }
.archives li:first-child { border-top: 0; }
.link { margin-top: 8px; padding: 0; border: 0; background: none; color: var(--muted); text-decoration: underline; cursor: pointer; }
@media (max-width: 560px) {
  .page-head { flex-wrap: wrap; }
  .running { width: 100%; }
}
</style>
