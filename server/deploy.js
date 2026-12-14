// Deploying builds from Gitea, in two halves that share deploy.json (not in git):
//
// On the main dashboard, entries with a "server" are projects deployed to that agent. A deploy
// takes a release asset from Gitea when the release has one, and otherwise clones the tag or
// branch and builds it here; the result is streamed to the agent, whose log is passed back.
//
//   { "id": "mkd-core", "name": "MKD Core", "server": "prod", "repo": "mattkje/mkd-core",
//     "build": [["./gradlew", "--no-daemon", "bootJar"]], "artifact": "build/libs/*.jar",
//     "assetPattern": "\\.jar$", "version": { "file": "gradle.properties", "pattern": "currentVersion=(.+)" } }
//
// On an agent, entries with a "target" say where a project is installed. Installing archives
// what runs now, puts the new build in place, restarts the service and waits for the health
// check; if that fails, the archived build goes back. Rolling back installs an archive the same way.
//
//   { "id": "mkd-core", "type": "jar", "target": "/var/opt/mkd/mkd-core.jar", "versionFile": "/var/opt/mkd/mkd-core-version",
//     "archiveDir": "/var/opt/mkd/archive", "archivePrefix": "mkd-", "service": "shelstad",
//     "healthUrl": "http://127.0.0.1:8443/api/actuator/health" }
//   { "id": "mkd-gui", "type": "static", "target": "/var/www/html", "versionFile": "/var/opt/mkd/mkd-gui-version",
//     "archiveDir": "/var/opt/mkd/archive/mkd-gui", "archivePrefix": "mkd-gui-", "exclude": ["data"], "keep": 5 }
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { HttpError, childEnv, readJson, run } = require('./http');

const DEPLOY_FILE = process.env.DEPLOY_FILE || path.join(__dirname, '..', 'deploy.json');
const GITEA_URL = (process.env.GITEA_URL || '').replace(/\/+$/, '');
const GITEA_TOKEN = process.env.GITEA_TOKEN || '';
const WORK_DIR = path.join(os.tmpdir(), 'mkd-deploy');
const ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const REF = /^[\w][\w.\-/]{0,100}$/;
const VERSION = /^[\w][\w.+-]{0,63}$/;
const UNIT = /^[A-Za-z0-9@._:-]+$/;
const OUTPUT_LIMIT = 1024 * 1024;
const BUILD_TIMEOUT_MS = 20 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// deploy.json

function loadAll() {
  try {
    const raw = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
    return (Array.isArray(raw) ? raw : []).filter((entry) => entry && ID.test(entry.id || ''));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`deploy.json: ${err.message}`);
    return [];
  }
}

const projects = (server) => loadAll().filter((p) => p.server && p.server === server && /^[^/\s]+\/[^/\s]+$/.test(p.repo || ''));
const targets = () => loadAll().filter((t) => t.target && ['jar', 'static'].includes(t.type) && path.isAbsolute(t.target) && path.isAbsolute(t.archiveDir || ''));

function findProject(server, id) {
  const project = projects(server).find((p) => p.id === id);
  if (!project) throw new HttpError(404, 'unknown project');
  return project;
}

function findTarget(id) {
  const target = targets().find((t) => t.id === id);
  if (!target) throw new HttpError(404, 'unknown deploy target');
  return target;
}

// ---------------------------------------------------------------------------------------------
// Agent side: what is installed, installing and rolling back.

const unitOf = (target) => {
  if (!target.service) return null;
  const unit = target.service.includes('.') ? target.service : `${target.service}.service`;
  return UNIT.test(unit) ? unit : null;
};
const archiveExt = (target) => (target.type === 'jar' ? '.jar' : '.tar.gz');
const prefixOf = (target) => target.archivePrefix ?? `${target.id}-`;

function readVersion(target) {
  try {
    return fs.readFileSync(target.versionFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// "mkd-1.14.2.jar" → 1.14.2; a timestamp added to keep two builds of one version apart is dropped.
function archiveVersion(target, name) {
  return name.slice(prefixOf(target).length, -archiveExt(target).length).replace(/~\d{14}$/, '');
}

function archives(target) {
  let names;
  try {
    names = fs.readdirSync(target.archiveDir);
  } catch {
    return [];
  }
  const prefix = prefixOf(target);
  const ext = archiveExt(target);
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith(ext) && name.length > prefix.length + ext.length)
    .map((name) => {
      const stat = fs.statSync(path.join(target.archiveDir, name), { throwIfNoEntry: false });
      return stat?.isFile() ? { name, version: archiveVersion(target, name), size: stat.size, mtime: stat.mtimeMs } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
}

async function targetsState() {
  return Promise.all(targets().map(async (target) => {
    const unit = unitOf(target);
    let service = null;
    if (unit) {
      const result = await run('systemctl', ['show', unit, '--property=ActiveState,ActiveEnterTimestamp', '--no-pager']);
      const props = Object.fromEntries(result.stdout.split('\n').map((line) => line.split('=')).filter((p) => p.length >= 2).map(([k, ...v]) => [k, v.join('=')]));
      service = { unit, active: props.ActiveState || null, since: Date.parse(props.ActiveEnterTimestamp) || null };
    }
    const stat = fs.statSync(target.target, { throwIfNoEntry: false });
    return {
      id: target.id,
      type: target.type,
      version: readVersion(target),
      installed: stat ? stat.mtimeMs : null,
      service,
      archives: archives(target),
    };
  }));
}

// A plain-text log streamed back to the main dashboard as it happens. The last line says how it went.
function logStream(res) {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  return (line) => res.write(`${line}\n`);
}

async function exec(log, cmd, args, { cwd, timeout = 600000, env } = {}) {
  log(`$ ${[cmd, ...args].join(' ')}`);
  const result = await new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: childEnv(env), timeout });
    let tail = '';
    const take = (chunk) => {
      tail = (tail + chunk).slice(-4000);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => resolve({ ok: false, tail: err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, tail, code }));
  });
  if (!result.ok) {
    if (result.tail.trim()) log(result.tail.trim());
    throw new Error(`${cmd} failed${result.code != null ? ` (exit ${result.code})` : ''}`);
  }
  return result;
}

async function systemctl(log, action, unit) {
  // A restart of a watched app is expected, not an outage (lazy: monitor requires apps).
  const result = process.getuid?.() === 0 ? await run('systemctl', [action, unit], { timeout: 120000 }) : await run('sudo', ['-n', 'systemctl', action, unit], { timeout: 120000 });
  if (!result.ok) throw new Error(`systemctl ${action} ${unit} failed: ${result.stderr || 'no permission? (re-run install.sh after adding the service to apps.json)'}`);
  log(`${action}ed ${unit}`);
}

function probe(url) {
  return new Promise((resolve) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { timeout: 5000, rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function waitHealthy(log, target) {
  const unit = unitOf(target);
  if (target.healthUrl) {
    const limit = (Number(target.healthTimeout) || 180) * 1000;
    const until = Date.now() + limit;
    log(`Waiting up to ${limit / 1000}s for ${target.healthUrl}`);
    let last = null;
    while (Date.now() < until) {
      last = await probe(target.healthUrl);
      if (last && last < 400) {
        log(`Healthy (HTTP ${last})`);
        return;
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error(`health check never passed (${last ? `HTTP ${last}` : 'no answer'})`);
  }
  if (unit) {
    await new Promise((r) => setTimeout(r, 3000));
    const result = await run('systemctl', ['is-active', unit]);
    if (result.stdout !== 'active') throw new Error(`${unit} is ${result.stdout || 'not running'} after the restart`);
    log(`${unit} is running`);
  }
}

const stamp = () => new Date().toISOString().replace(/\D/g, '').slice(0, 14);

// Keeps what runs now, unless an identical archive of it already exists. Returns its path, or null
// when there is nothing installed yet.
async function archiveCurrent(log, target) {
  const current = readVersion(target) || 'unknown';
  fs.mkdirSync(target.archiveDir, { recursive: true });
  if (!fs.existsSync(target.target)) {
    log(`${target.target} doesn’t exist yet, nothing to archive`);
    return { file: null, version: current };
  }
  const ext = archiveExt(target);
  let file = path.join(target.archiveDir, `${prefixOf(target)}${current}${ext}`);
  if (target.type === 'jar') {
    const now = fs.statSync(target.target);
    const existing = fs.statSync(file, { throwIfNoEntry: false });
    if (existing && existing.size === now.size && current !== 'unknown') {
      log(`${path.basename(file)} is already archived`);
      return { file, version: current };
    }
    if (existing) file = path.join(target.archiveDir, `${prefixOf(target)}${current}~${stamp()}${ext}`);
    fs.copyFileSync(target.target, file);
  } else {
    if (fs.existsSync(file)) file = path.join(target.archiveDir, `${prefixOf(target)}${current}~${stamp()}${ext}`);
    const excludes = (target.exclude || []).map((name) => `--exclude=./${name}`);
    await exec(log, 'tar', ['-czf', file, ...excludes, '-C', target.target, '.']);
  }
  log(`Archived ${current} as ${path.basename(file)}`);
  return { file, version: current };
}

// Puts a build in place: a jar is swapped atomically, a site is unpacked over the old one (files
// that are no longer in the build stay, as with the rsync deploys before this).
async function putInPlace(log, target, file) {
  if (target.type === 'jar') {
    const staged = `${target.target}.new`;
    fs.copyFileSync(file, staged);
    fs.chmodSync(staged, 0o644);
    fs.renameSync(staged, target.target);
    log(`Installed ${target.target}`);
  } else {
    fs.mkdirSync(target.target, { recursive: true });
    // Top-level entries only: the build is packed as ./…
    const excludes = (target.exclude || []).map((name) => `--exclude=./${name}`);
    await exec(log, 'tar', ['-xzf', file, ...excludes, '--no-same-owner', '--no-overwrite-dir', '-C', target.target]);
    log(`Unpacked into ${target.target}`);
  }
}

function writeVersion(target, version) {
  if (target.versionFile) fs.writeFileSync(target.versionFile, `${version}\n`);
}

function prune(log, target) {
  const keep = Number(target.keep) || 0;
  if (!keep) return;
  for (const old of archives(target).slice(keep)) {
    fs.rmSync(path.join(target.archiveDir, old.name), { force: true });
    log(`Removed old archive ${old.name}`);
  }
}

// Installs file as version, with a rollback to what ran before if anything fails.
async function installFile(log, target, file, version) {
  const unit = unitOf(target);
  const previous = await archiveCurrent(log, target);
  try {
    await putInPlace(log, target, file);
    if (unit && target.restart !== false) {
      require('./monitor').expect?.(`app:${target.id}`);
      await systemctl(log, 'restart', unit);
    }
    await waitHealthy(log, target);
    writeVersion(target, version);
  } catch (err) {
    log(`FAILED: ${err.message}`);
    if (!previous.file) throw err;
    log(`Rolling back to ${previous.version}`);
    await putInPlace(log, target, previous.file);
    writeVersion(target, previous.version);
    if (unit && target.restart !== false) await systemctl(log, 'restart', unit);
    throw new Error(`${err.message} (rolled back to ${previous.version})`);
  }
  prune(log, target);
  log(`OK ${target.id} is now ${version}`);
}

// One deploy at a time per machine.
let installing = null;

async function guarded(res, title, fn) {
  if (installing) throw new HttpError(409, `${installing} is still running`);
  installing = title;
  const log = logStream(res);
  try {
    await fn(log);
  } catch (err) {
    log(`ERROR ${err.message}`);
  } finally {
    installing = null;
    res.end();
  }
}

// POST /api/deploy/<id>/install?version=… with the build as the body (a .jar, or a .tar.gz of the site).
async function install(req, res, id, version) {
  const target = findTarget(id);
  if (!VERSION.test(version || '')) throw new HttpError(400, 'invalid version');
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const upload = path.join(WORK_DIR, `${id}-${Date.now()}${archiveExt(target)}`);
  await guarded(res, `Deploy of ${id}`, async (log) => {
    try {
      await pipeline(req, fs.createWriteStream(upload));
      log(`Received ${(fs.statSync(upload).size / 1048576).toFixed(1)} MB`);
      await installFile(log, target, upload, version);
    } finally {
      fs.rmSync(upload, { force: true });
    }
  });
}

// POST /api/deploy/<id>/rollback {"archive": "mkd-1.14.2.jar"}
async function rollback(req, res, id) {
  const target = findTarget(id);
  const { archive } = await readJson(req);
  const entry = archives(target).find((a) => a.name === archive);
  if (!entry) throw new HttpError(404, 'no such archive');
  fs.mkdirSync(WORK_DIR, { recursive: true });
  // A copy, since archiving what runs now could otherwise replace the file being installed.
  const copy = path.join(WORK_DIR, `${id}-rollback-${Date.now()}${archiveExt(target)}`);
  fs.copyFileSync(path.join(target.archiveDir, entry.name), copy);
  await guarded(res, `Rollback of ${id}`, async (log) => {
    try {
      log(`Rolling back ${id} to ${entry.version} (${entry.name})`);
      await installFile(log, target, copy, entry.version);
    } finally {
      fs.rmSync(copy, { force: true });
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Main dashboard side: Gitea, builds, and the job the Deploy page follows.

async function gitea(pathname) {
  if (!GITEA_URL) throw new HttpError(501, 'GITEA_URL is not set');
  const res = await fetch(`${GITEA_URL}/api/v1${pathname}`, {
    headers: { Accept: 'application/json', ...(GITEA_TOKEN ? { Authorization: `token ${GITEA_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Gitea ${res.status} for ${pathname}`);
  return res.json();
}

async function giteaRaw(repo, ref, file) {
  const res = await fetch(`${GITEA_URL}/${repo}/raw/branch/${encodeURIComponent(ref)}/${file}`, {
    headers: GITEA_TOKEN ? { Authorization: `token ${GITEA_TOKEN}` } : {},
    signal: AbortSignal.timeout(15000),
  });
  return res.ok ? res.text() : null;
}

const VERSION_DEFAULT = { file: 'package.json', pattern: '"version"\\s*:\\s*"([^"]+)"' };

function versionIn(project, text) {
  const spec = project.version || VERSION_DEFAULT;
  const match = text && text.match(new RegExp(spec.pattern, 'm'));
  return match ? match[1].trim() : null;
}

// What Gitea has: tags (with a release asset, if any) and branches, newest first.
async function repoInfo(project) {
  const [tags, branches, releases] = await Promise.all([
    gitea(`/repos/${project.repo}/tags?limit=30`),
    gitea(`/repos/${project.repo}/branches?limit=20`),
    gitea(`/repos/${project.repo}/releases?limit=30`).catch(() => []),
  ]);
  const pattern = new RegExp(project.assetPattern || '$^');
  const assets = new Map(releases.map((r) => [r.tag_name, (r.assets || []).find((a) => pattern.test(a.name))?.name || null]));
  const branchList = await Promise.all(branches.map(async (b) => {
    const spec = project.version || VERSION_DEFAULT;
    const text = await giteaRaw(project.repo, b.name, spec.file).catch(() => null);
    return { name: b.name, sha: b.commit?.id?.slice(0, 7), date: b.commit?.timestamp, message: (b.commit?.message || '').split('\n')[0], version: versionIn(project, text) };
  }));
  return {
    url: `${GITEA_URL}/${project.repo}`,
    tags: tags.map((t) => ({ name: t.name, sha: t.commit?.sha?.slice(0, 7), date: t.commit?.created, asset: assets.get(t.name) || null })),
    branches: branchList.sort((a, b) => (b.date || '').localeCompare(a.date || '')),
  };
}

// A deploy job: one at a time, followed by the page like the update jobs (same shape as jobs.js).
let job = null;

function jobState(offset = 0) {
  if (!job) return { job: null };
  const { output, dropped, ...rest } = job;
  return { job: { ...rest, offset: dropped + output.length, output: output.slice(Math.max(0, offset - dropped)) } };
}

function startJob(title, server, fn) {
  if (job && !job.done) throw new HttpError(409, `${job.title} is still running`);
  const current = { id: Date.now(), title, server, output: '', dropped: 0, done: false, code: null, started: Date.now() };
  job = current;
  const log = (text) => {
    current.output += text.endsWith('\n') ? text : `${text}\n`;
    const excess = current.output.length - OUTPUT_LIMIT;
    if (excess > 0) {
      current.output = current.output.slice(excess);
      current.dropped += excess;
    }
  };
  console.log(`${title}: started`);
  fn(log).then(
    () => Object.assign(current, { done: true, code: 0 }),
    (err) => {
      log(`\n${err.message}`);
      Object.assign(current, { done: true, code: 1 });
    },
  ).finally(() => console.log(`${title}: exit ${current.code}`));
  return jobState(0);
}

// Streams output of a build step into the job log.
function streamed(log, cmd, args, { cwd, env } = {}) {
  log(`$ ${[cmd, ...args].join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: childEnv({ CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', ...env }), timeout: BUILD_TIMEOUT_MS });
    let partial = '';
    const take = (chunk) => {
      // Colour codes and progress-bar carriage returns don't belong in a plain log.
      const text = (partial + chunk).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n');
      const cut = text.lastIndexOf('\n');
      if (cut >= 0) {
        log(text.slice(0, cut));
        partial = text.slice(cut + 1);
      } else {
        partial = text;
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', reject);
    child.on('close', (code) => {
      if (partial) log(partial);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} failed (exit ${code})`));
    });
  });
}

function globOne(dir, pattern) {
  const folder = path.join(dir, path.dirname(pattern));
  const re = new RegExp(`^${path.basename(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  const found = (fs.existsSync(folder) ? fs.readdirSync(folder) : []).filter((name) => re.test(name) && !name.endsWith('-plain.jar'));
  if (found.length !== 1) throw new Error(`expected one ${pattern} after the build, found ${found.length ? found.join(', ') : 'none'}`);
  return path.join(folder, found[0]);
}

// The build to ship: a release asset if the tag has one, otherwise built here from source.
// Returns { file, version } with file being a .jar, or a .tar.gz of the site.
async function produce(log, project, ref, work) {
  const tags = await gitea(`/repos/${project.repo}/tags?limit=50`);
  const isTag = tags.some((t) => t.name === ref);
  if (isTag && project.assetPattern) {
    const release = await gitea(`/repos/${project.repo}/releases/tags/${encodeURIComponent(ref)}`).catch(() => null);
    const asset = (release?.assets || []).find((a) => new RegExp(project.assetPattern).test(a.name));
    if (asset) {
      log(`Downloading release asset ${asset.name}`);
      const res = await fetch(asset.browser_download_url, { headers: GITEA_TOKEN ? { Authorization: `token ${GITEA_TOKEN}` } : {} });
      if (!res.ok) throw new Error(`download failed: ${res.status}`);
      const file = path.join(work, asset.name);
      await pipeline(res.body, fs.createWriteStream(file));
      return { file, version: ref };
    }
    log(`Release ${ref} has no asset matching ${project.assetPattern}; building from source`);
  }

  const src = path.join(work, 'src');
  const cloneUrl = `${GITEA_URL}/${project.repo}.git`;
  const auth = GITEA_TOKEN ? ['-c', `http.extraHeader=Authorization: token ${GITEA_TOKEN}`] : [];
  await streamed(log, 'git', [...auth, 'clone', '--quiet', '--depth', '1', '--branch', ref, cloneUrl, src]);
  const sha = (await run('git', ['-C', src, 'rev-parse', '--short', 'HEAD'])).stdout;
  const spec = project.version || VERSION_DEFAULT;
  const fileVersion = versionIn(project, fs.existsSync(path.join(src, spec.file)) ? fs.readFileSync(path.join(src, spec.file), 'utf8') : '');
  const version = isTag ? ref : (fileVersion || ref.replace(/[^\w.+-]/g, '-'));
  log(`${ref} is at ${sha}${fileVersion ? `, version ${fileVersion}` : ''}`);

  for (const command of project.build || []) {
    if (!Array.isArray(command) || !command.length) continue;
    await streamed(log, command[0], command.slice(1), { cwd: src, env: project.env });
  }

  if (project.type === 'static' || !/\*|\.jar$/.test(project.artifact || '')) {
    const dir = path.join(src, project.artifact || 'dist');
    if (!fs.existsSync(path.join(dir, 'index.html'))) log(`Warning: no index.html in ${project.artifact || 'dist'}`);
    const file = path.join(work, 'site.tar.gz');
    await streamed(log, 'tar', ['-czf', file, '-C', dir, '.']);
    return { file, version };
  }
  return { file: globOne(src, project.artifact || 'build/libs/*.jar'), version };
}

// Sends a build or a rollback to the agent and copies its log into the job.
function toAgent(log, server, pathAndQuery, body) {
  const servers = require('./servers');
  return new Promise((resolve, reject) => {
    const upstream = servers.request(servers.find(server), 'POST', pathAndQuery, body.file
      ? { 'content-type': 'application/octet-stream', 'content-length': String(fs.statSync(body.file).size) }
      : { 'content-type': 'application/json' });
    upstream.setTimeout(15 * 60 * 1000, () => upstream.destroy(new Error('the agent stopped answering')));
    upstream.on('response', (answer) => {
      let text = '';
      let last = '';
      answer.setEncoding('utf8');
      answer.on('data', (chunk) => {
        text += chunk;
        const cut = text.lastIndexOf('\n');
        if (cut >= 0) {
          const lines = text.slice(0, cut);
          lines.split('\n').forEach((line) => {
            last = line;
            log(line);
          });
          text = text.slice(cut + 1);
        }
      });
      answer.on('end', () => {
        if (text) {
          last = text;
          log(text);
        }
        if (answer.statusCode !== 200) return reject(new Error(`agent: HTTP ${answer.statusCode}`));
        if (last.startsWith('OK ')) resolve();
        else reject(new Error(last.replace(/^ERROR /, '') || 'the agent didn’t finish'));
      });
    });
    upstream.on('error', reject);
    if (body.file) fs.createReadStream(body.file).pipe(upstream);
    else upstream.end(JSON.stringify(body.json));
  });
}

async function agentJson(server, pathname) {
  const servers = require('./servers');
  return new Promise((resolve, reject) => {
    const upstream = servers.request(servers.find(server), 'GET', pathname);
    upstream.setTimeout(15000, () => upstream.destroy(new Error('timeout')));
    upstream.on('response', (answer) => {
      let text = '';
      answer.setEncoding('utf8');
      answer.on('data', (chunk) => { text += chunk; });
      answer.on('end', () => {
        try {
          const body = JSON.parse(text);
          if (answer.statusCode !== 200) reject(new Error(body.error || `HTTP ${answer.statusCode}`));
          else resolve(body);
        } catch {
          reject(new Error(answer.statusCode === 404 ? 'the agent is too old for deploys: update it' : `HTTP ${answer.statusCode}`));
        }
      });
    });
    upstream.on('error', reject);
    upstream.end();
  });
}

// GET: the server's projects with what runs there and what Gitea has.
async function overview(server) {
  const list = projects(server);
  if (!list.length) return { gitea: Boolean(GITEA_URL), projects: [] };
  const installed = await agentJson(server, '/api/deploy').catch((err) => ({ error: err.message }));
  const result = await Promise.all(list.map(async (project) => {
    const here = Array.isArray(installed) ? installed.find((t) => t.id === project.id) : null;
    const repo = await repoInfo(project).catch((err) => ({ error: err.message }));
    return {
      id: project.id,
      name: project.name || project.id,
      repo: project.repo,
      icon: project.icon || null,
      installed: here || null,
      installedError: installed.error || (here ? null : 'not set up on the server (deploy.json)'),
      ...repo,
    };
  }));
  return { gitea: Boolean(GITEA_URL), projects: result, job: job && job.server === server ? jobState(0).job : null };
}

async function start(server, req) {
  const { project: id, ref } = await readJson(req);
  const project = findProject(server, id);
  if (!REF.test(ref || '') || ref.includes('..')) throw new HttpError(400, 'invalid tag or branch');
  return startJob(`Deploy ${project.name || project.id} ${ref}`, server, async (log) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `mkd-build-${project.id}-`));
    try {
      const { file, version } = await produce(log, project, ref, work);
      log(`\nSending ${version} to ${server} (${(fs.statSync(file).size / 1048576).toFixed(1)} MB)`);
      await toAgent(log, server, `/api/deploy/${project.id}/install?version=${encodeURIComponent(version)}`, { file });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });
}

async function rollbackTo(server, req) {
  const { project: id, archive } = await readJson(req);
  const project = findProject(server, id);
  if (typeof archive !== 'string' || !archive || archive.includes('/')) throw new HttpError(400, 'invalid archive');
  return startJob(`Roll back ${project.name || project.id}`, server, (log) => toAgent(log, server, `/api/deploy/${project.id}/rollback`, { json: { archive } }));
}

// Routes the main dashboard answers itself for /api/servers/<id>/api/deploy…
function handleRemote(req, server, rest, url) {
  if (req.method === 'GET' && rest === '/api/deploy') return overview(server);
  if (req.method === 'GET' && rest === '/api/deploy/job') return job && job.server === server ? jobState(Number(url.searchParams.get('offset')) || 0) : { job: null };
  if (req.method === 'POST' && rest === '/api/deploy/start') return start(server, req);
  if (req.method === 'POST' && rest === '/api/deploy/rollback') return rollbackTo(server, req);
  throw new HttpError(404, 'not found');
}

// Servers with something to deploy, for the navigation.
const serversWithProjects = () => new Set(loadAll().filter((p) => p.server).map((p) => p.server));

module.exports = { targetsState, install, rollback, handleRemote, serversWithProjects };
