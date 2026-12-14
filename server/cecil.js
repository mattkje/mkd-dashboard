// Health of the Cecil download pipeline, for the panel on the Apps page.
//
// This machine's half (always, when ClamAV or the receiver is installed): the virus scanner that
// checks every delivery (clamd answering, signature age, freshclam), the receiver's unit, and
// deliveries sitting in staging.
//
// The Pi's half (VPN, qBittorrent, download queue) needs a login to cecil-api:
//   CECIL_URL=http://192.168.1.174:8080   CECIL_PASSWORD=<Cecil's admin password>
// A wrong password is tried once and then not again for LOGIN_BACKOFF_MS, so the dashboard never
// trips Cecil's login lockout for you.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { run } = require('./http');
const servers = require('./servers');

const CECIL_URL = (process.env.CECIL_URL || '').replace(/\/+$/, '');
const CECIL_PASSWORD = process.env.CECIL_PASSWORD || '';
const CLAMD_SOCKET = process.env.CLAMD_SOCKET || '/run/clamav/clamd.ctl';
const CLAMAV_DB = process.env.CLAMAV_DB || '/var/lib/clamav';
const STAGING = process.env.CECIL_STAGING || '/disk/.cecil-staging';
const SYSTEMCTL = process.env.SYSTEMCTL || 'systemctl';
const UNITS = ['cecil-receiver', 'clamav-daemon', 'clamav-freshclam'];

const CACHE_MS = 15000;
const REQUEST_TIMEOUT_MS = 8000;
const LOGIN_BACKOFF_MS = 10 * 60 * 1000;
const STALE_SIGNATURES_MS = 3 * 86400 * 1000;
const RECENT_FAILURE_MS = 86400 * 1000;
const ACTIVE = new Set(['queued', 'downloading', 'downloaded', 'transferring']);

const enabled = Boolean(CECIL_URL) || fs.existsSync(CLAMD_SOCKET) || fs.existsSync(STAGING);

let cached = null;
let session = '';
let loginFailedAt = 0;
let loginError = '';

function clamdPing() {
  return new Promise((resolve) => {
    const socket = net.createConnection(CLAMD_SOCKET);
    let reply = '';
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(3000, () => done(false));
    socket.on('connect', () => socket.write('zPING\0'));
    socket.on('data', (chunk) => {
      reply += chunk;
      if (reply.includes('\0')) done(reply.startsWith('PONG'));
    });
    socket.on('error', () => done(false));
  });
}

// The header of daily.cvd/.cld: "ClamAV-VDB:14 Dec 2026 06-24 +0000:28211:…" (build time, version).
function signatures() {
  for (const name of ['daily.cld', 'daily.cvd']) {
    let header;
    try {
      const fd = fs.openSync(path.join(CLAMAV_DB, name), 'r');
      const buf = Buffer.alloc(128);
      fs.readSync(fd, buf, 0, 128, 0);
      fs.closeSync(fd);
      header = buf.toString('latin1');
    } catch {
      continue;
    }
    const m = header.match(/^ClamAV-VDB:(\d{1,2} \w{3} \d{4}) (\d{2})-(\d{2}) ([+-]\d{4}):(\d+):/);
    if (!m) continue;
    const built = new Date(`${m[1]} ${m[2]}:${m[3]} ${m[4]}`);
    return { version: Number(m[5]), builtAt: Number.isNaN(built.getTime()) ? null : built.toISOString() };
  }
  return null;
}

async function units() {
  const result = await run(SYSTEMCTL, ['is-active', ...UNITS], { timeout: 5000 });
  const states = result.stdout.split('\n');
  return Object.fromEntries(UNITS.map((unit, i) => [unit, states[i] || 'unknown']));
}

function staged() {
  try {
    return fs.readdirSync(STAGING, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  } catch {
    return null;
  }
}

async function local() {
  const [answering, unitStates] = await Promise.all([clamdPing(), units()]);
  return { scanner: { answering, signatures: signatures() }, units: unitStates, staged: staged() };
}

// --- the Pi -------------------------------------------------------------------------------------

async function call(pathname, init = {}) {
  return fetch(CECIL_URL + pathname, {
    ...init,
    headers: { ...(init.headers || {}), ...(session ? { cookie: session } : {}) },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: 'manual',
  });
}

async function login() {
  if (loginFailedAt && Date.now() - loginFailedAt < LOGIN_BACKOFF_MS) throw new Error(loginError);
  session = '';
  const res = await call('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: CECIL_PASSWORD }),
  });
  if (res.status !== 204 && res.status !== 200) {
    loginFailedAt = Date.now();
    loginError = res.status === 401 ? 'Cecil refused CECIL_PASSWORD' : res.status === 429 ? 'Cecil’s login is locked for a minute' : `Cecil login failed (${res.status})`;
    throw new Error(loginError);
  }
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('cecil_session='));
  if (!cookie) throw new Error('Cecil sent no session');
  loginFailedAt = 0;
  session = cookie;
}

async function getJson(pathname) {
  if (!session) await login();
  let res = await call(pathname);
  if (res.status === 401) {
    await login();
    res = await call(pathname);
  }
  if (!res.ok) throw new Error(`Cecil answered ${res.status} for ${pathname}`);
  return res.json();
}

function jobSummary(job) {
  return {
    id: job.id,
    name: job.name,
    state: job.state,
    paused: Boolean(job.paused),
    progress: job.sizeBytes ? Math.min(1, (job.state === 'transferring' ? job.transferredBytes : job.downloadedBytes) / job.sizeBytes) : null,
    speed: job.state === 'transferring' ? job.transferSpeed : job.downloadSpeed,
    waitReason: job.waitReason || null,
    error: job.error || null,
    updatedAt: job.updatedAt,
  };
}

async function pi() {
  if (!CECIL_URL) return { configured: false };
  if (!CECIL_PASSWORD) return { configured: false, url: CECIL_URL };
  try {
    const [status, jobs] = await Promise.all([getJson('/api/status'), getJson('/api/jobs')]);
    const active = jobs.filter((j) => ACTIVE.has(j.state));
    const failed = jobs.filter((j) => j.state === 'failed' && Date.now() - j.updatedAt < RECENT_FAILURE_MS);
    const counts = {};
    for (const job of active) counts[job.state] = (counts[job.state] || 0) + 1;
    return {
      configured: true,
      reachable: true,
      url: CECIL_URL,
      vpn: status.vpn,
      qbittorrent: status.qbittorrent?.reachable ?? null,
      mainServer: status.mainServer?.reachable ?? null,
      volumes: status.volumes || [],
      counts,
      active: active.map(jobSummary),
      failed: failed.map(jobSummary),
    };
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'not answering' : err.cause?.code || err.message;
    return { configured: true, reachable: false, url: CECIL_URL, error: reason };
  }
}

// --- together -----------------------------------------------------------------------------------

function problems(here, there) {
  const list = [];
  const add = (tone, text) => list.push({ tone, text });
  if (here.units['cecil-receiver'] !== 'active') add('bad', 'The receiver isn’t running: nothing can be delivered');
  if (!here.scanner.answering) add('bad', 'Virus scanner isn’t answering: deliveries wait until it is');
  const built = here.scanner.signatures?.builtAt;
  if (!built) add('warn', 'No virus signatures found');
  else if (Date.now() - Date.parse(built) > STALE_SIGNATURES_MS) add('warn', 'Virus signatures are more than 3 days old');
  if (here.units['clamav-freshclam'] !== 'active') add('warn', 'Signature updates (freshclam) aren’t running');
  if (there.configured && !there.reachable) add('bad', `The Pi isn’t answering (${there.error})`);
  if (there.reachable) {
    if (!there.vpn?.connected) add('bad', 'VPN is down: downloads are stopped by the kill switch');
    if (there.qbittorrent === false) add('bad', 'qBittorrent isn’t answering');
    if (there.mainServer === false) add('warn', 'The Pi can’t reach this server: deliveries wait');
    if (there.failed.length) add('warn', `${there.failed.length} failed in the last day`);
  }
  return list;
}

// Which server in the switcher is the Pi: the one at CECIL_URL's address, else one named "cecil".
// The panel shows on that server's Apps page.
function serverId() {
  const list = servers.load();
  if (CECIL_URL) {
    const host = new URL(CECIL_URL).hostname;
    const match = list.find((s) => new URL(s.url).hostname === host);
    if (match) return match.id;
  }
  return list.find((s) => /cecil/i.test(`${s.id} ${s.name || ''}`))?.id ?? null;
}

async function health() {
  if (!enabled) return { enabled: false };
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const [here, there] = await Promise.all([local(), pi()]);
  const list = problems(here, there);
  const value = {
    enabled: true,
    serverId: serverId(),
    tone: list.some((p) => p.tone === 'bad') ? 'bad' : list.length ? 'warn' : 'good',
    problems: list,
    local: here,
    pi: there,
  };
  cached = { at: Date.now(), value };
  return value;
}

module.exports = { health };
