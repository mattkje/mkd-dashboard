// Host stats, system controls (power, cleanup, dashboard restart), processes and the system journal.
const fs = require('node:fs');
const os = require('node:os');
const { HttpError, run } = require('./http');
const jobs = require('./jobs');
const logs = require('./logs');

const SYSTEMCTL = process.env.SYSTEMCTL || 'systemctl';
const JOURNALCTL = process.env.JOURNALCTL || 'journalctl';
const CLOCK_TICKS = 100; // USER_HZ, 100 on every Linux the dashboard targets.
const PAGE_SIZE = 4096;
const PROCESS_LIMIT = 12;

// Root-owned script that performs the few root actions the dashboard may run (deploy/mkd-dashboard-helper).
// Development only: HELPER points at dev/fake-helper, which is run without sudo.
const HELPER_PATH = '/usr/local/libexec/mkd-dashboard-helper';
const HELPER = process.env.HELPER;

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

function osName() {
  const release = readText('/etc/os-release');
  const pretty = release?.match(/^PRETTY_NAME="?([^"\n]*)"?/m);
  return pretty ? pretty[1] : `${os.type()} ${os.release()}`;
}

function cpuTimes() {
  return os.cpus().reduce((sum, cpu) => {
    const t = cpu.times;
    sum.idle += t.idle;
    sum.total += t.user + t.nice + t.sys + t.idle + t.irq;
    return sum;
  }, { idle: 0, total: 0 });
}

// CPU usage since the caller's previous sample (or over a short sample on the first call).
// Each caller keeps its own sample, so the monitor and the System page don't skew each other.
async function cpuUsage(sample) {
  if (!sample.last) {
    sample.last = cpuTimes();
    await new Promise((r) => setTimeout(r, 250));
  }
  const now = cpuTimes();
  const total = now.total - sample.last.total;
  const usage = total > 0 ? 1 - (now.idle - sample.last.idle) / total : 0;
  sample.last = now;
  return Math.min(1, Math.max(0, usage));
}

const pageSample = {};

function memory() {
  const info = readText('/proc/meminfo');
  if (!info) return { total: os.totalmem(), used: os.totalmem() - os.freemem(), swapTotal: 0, swapUsed: 0 };
  const kb = (key) => Number(info.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1] || 0) * 1024;
  return {
    total: kb('MemTotal'),
    used: kb('MemTotal') - kb('MemAvailable'),
    swapTotal: kb('SwapTotal'),
    swapUsed: kb('SwapTotal') - kb('SwapFree'),
  };
}

// Real block devices only; skips tmpfs, loop/snap mounts and macOS system sub-volumes.
async function disks() {
  const result = await run('df', ['-kP']);
  if (!result.ok) return [];
  const seen = new Set();
  return result.stdout.split('\n').slice(1).map((line) => line.split(/\s+/)).flatMap((cols) => {
    const [device, size, used] = cols;
    const mount = cols.slice(5).join(' ');
    if (!device.startsWith('/dev/') || device.startsWith('/dev/loop') || seen.has(device)) return [];
    if (mount.startsWith('/snap/') || mount.startsWith('/private/var/')) return [];
    if (mount.startsWith('/System/Volumes/') && mount !== '/System/Volumes/Data') return [];
    seen.add(device);
    return [{ device, mount, total: Number(size) * 1024, used: Number(used) * 1024 }];
  });
}

function temperatures() {
  let zones = [];
  try {
    zones = fs.readdirSync('/sys/class/thermal').filter((name) => name.startsWith('thermal_zone'));
  } catch {}
  return zones.flatMap((zone) => {
    const milli = Number(readText(`/sys/class/thermal/${zone}/temp`));
    const type = readText(`/sys/class/thermal/${zone}/type`)?.trim() || zone;
    return Number.isFinite(milli) && milli > 0 ? [{ name: type, celsius: milli / 1000 }] : [];
  });
}

// IPv4 addresses people use to reach the machine: LAN and Tailscale, not Docker's bridges.
function network() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) => {
    if (/^(docker|br-|veth|virbr|lo)/.test(name)) return [];
    return addresses.filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, address: a.address, tailscale: name.startsWith('tailscale') }));
  });
}

// A restart or shutdown planned with `shutdown` (systemd writes it here).
function scheduledShutdown() {
  const text = readText('/run/systemd/shutdown/scheduled');
  const usec = Number(text?.match(/^USEC=(\d+)/m)?.[1]);
  if (!usec) return null;
  return { at: Math.round(usec / 1000), mode: text.match(/^MODE=(\w+)/m)?.[1] || 'reboot' };
}

// Failed units: what systemd knows about why, the unit's last log lines, likely causes with a fix,
// and the automatic retries. A unit that failed is retried AUTO_RETRIES times, RETRY_GAP_MS apart
// (most failures at boot are ordering: a disk or the network wasn't ready yet); after that it waits
// for a person. Root actions go through the helper (unit-retry, unit-reset), which only touches
// units that are failed at that moment.
const UNIT_NAME = /^[A-Za-z0-9][\w@.:-]*\.(service|socket|timer|mount|path)$/;
const AUTO_RETRIES = 2;
const RETRY_GAP_MS = 2 * 60 * 1000;
const RETRY_CHECK_MS = 60 * 1000;
// A unit that comes back keeps its count this long, so one that keeps failing isn't retried forever.
const FORGET_MS = 60 * 60 * 1000;
// Failing this soon after boot points at start-up order.
const BOOT_WINDOW_S = 180;
const LOG_LINES = 25;
const SHOW = ['Id', 'Description', 'Result', 'ExecMainCode', 'ExecMainStatus', 'NRestarts', 'Type', 'Restart',
  'InactiveEnterTimestampMonotonic', 'ExecStart', 'After', 'Wants', 'RequiresMountsFor', 'UnitFileState', 'User', 'WorkingDirectory'];
const retries = new Map(); // unit -> { attempts: [{ at, by, ok, error }], running, recoveredAt }

// Exit statuses systemd itself sets when it couldn't start the program (systemd.exec(5)).
const EXIT_CODES = {
  200: 'systemd couldn’t change to the WorkingDirectory: the folder is missing or not reachable for the User.',
  203: 'the program in ExecStart couldn’t be run: it is missing, not executable, or a script without a valid #! line.',
  209: 'systemd couldn’t set up the output (StandardOutput/StandardError).',
  217: 'the User or Group in the unit doesn’t exist.',
  226: 'systemd couldn’t set up the sandbox: usually a path in ReadWritePaths/ReadOnlyPaths that doesn’t exist.',
  243: 'systemd couldn’t set up the credentials (LoadCredential).',
};
// curl's exit statuses, for the many units that are a curl call.
const CURL_CODES = { 6: 'couldn’t resolve the host name (DNS not working yet?)', 7: 'couldn’t connect to the server', 28: 'timed out' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checkUnit = (unit) => {
  if (!UNIT_NAME.test(unit || '')) throw new HttpError(400, 'bad unit name');
  return unit;
};

async function unitProps(unit, props) {
  const result = await run(SYSTEMCTL, ['show', unit, ...props.map((p) => `--property=${p}`)]);
  if (!result.ok) return {};
  return Object.fromEntries(result.stdout.split('\n').map((line) => {
    const i = line.indexOf('=');
    return [line.slice(0, i), line.slice(i + 1)];
  }));
}

async function failedNames() {
  const result = await run(SYSTEMCTL, ['--failed', '--plain', '--no-legend', '--no-pager']);
  if (!result.ok) return [];
  return result.stdout.split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/)[0]);
}

// Whether the program is a small script containing `pattern` (e.g. a script that calls curl).
// Only matched, never returned: such scripts often hold passwords.
function scriptUses(command, pattern) {
  const file = command.split(/\s+/)[0];
  try {
    if (!file || fs.statSync(file).size > 64 * 1024) return false;
    const head = fs.readFileSync(file, 'utf8');
    return head.startsWith('#!') && pattern.test(head);
  } catch {
    return false;
  }
}

// "{ path=/usr/bin/x ; argv[]=/usr/bin/x -a b ; ... }" -> "/usr/bin/x -a b"
const commandLine = (execStart) => execStart?.match(/argv\[\]=([^;]*)/)?.[1].trim() || '';

const LOG_HINTS = [
  [/address already in use|bind: .*in use|EADDRINUSE/i, 'Its port is already taken by another program. Find it with `sudo ss -ltnp`, then stop that one or change the port.'],
  [/permission denied|EACCES|operation not permitted/i, 'Permission denied: the service’s User can’t read or write a file it needs. Check the owner of the paths in the log line.'],
  [/could not resolve|temporary failure in name resolution|name or service not known|network is unreachable|no route to host/i, 'The network or DNS wasn’t working when it ran. If that was at boot, it started too early (see the fix below).'],
  [/no such file or directory|ENOENT/i, 'A file or folder it needs doesn’t exist (a disk not mounted yet, a moved config, a missing program).'],
  [/out of memory|oom/i, 'It ran out of memory.'],
];

function diagnose(p, logText, bootSeconds) {
  const unit = p.Id;
  const hints = [];
  const dropIn = { unit: new Set(), service: new Set() };
  const status = Number(p.ExecMainStatus);
  const command = commandLine(p.ExecStart);
  const failedAt = Number(p.InactiveEnterTimestampMonotonic) / 1e6; // seconds after boot
  const atBoot = failedAt > 0 && failedAt < BOOT_WINDOW_S;
  const isCurl = /\bcurl\b/.test(command) || /\bcurl\b/.test(logText) || scriptUses(command, /\bcurl\b/);
  const restarts = Number(p.NRestarts) || 0;
  const gaveUp = p.Result === 'start-limit-hit' || (restarts > 0 && p.Restart && p.Restart !== 'no');
  let reason = '';

  if (p.Result === 'start-limit-hit') {
    reason = `It crashed ${p.NRestarts && p.NRestarts !== '0' ? `${p.NRestarts} times ` : ''}in quick succession, so systemd stopped restarting it.`;
  } else if (p.Result === 'oom-kill') reason = 'The kernel killed it for running out of memory.';
  else if (p.Result === 'timeout') reason = 'It took too long to start or stop, so systemd gave up on it.';
  else if (p.Result === 'signal' || p.Result === 'core-dump') reason = `It crashed (signal ${status}).`;
  else if (p.Result === 'exit-code' && p.ExecMainCode === '1') {
    reason = `It exited with status ${status}`;
    if (EXIT_CODES[status]) reason += `: ${EXIT_CODES[status]}`;
    else if (isCurl && CURL_CODES[status]) reason += `, which from curl means it ${CURL_CODES[status]}.`;
    else reason += ', an error from the program itself.';
  } else if (p.Result && p.Result !== 'success') reason = `systemd reports “${p.Result}”.`;
  if (p.Result === 'start-limit-hit' && p.ExecMainCode === '1' && status) reason += ` The last run exited with status ${status}.`;
  else if (gaveUp) reason += ` systemd restarted it ${restarts} ${restarts === 1 ? 'time' : 'times'}, then gave up.`;

  // A relative path ("./app.db") with no WorkingDirectory means "/", which only root can write.
  const relative = logText.match(/(?:^|[\s'"])(\.\/[^\s'":]+)[^\n]*(permission denied|read-only|no such file)/i);
  if (relative && !p.WorkingDirectory) {
    hints.push(`It opens \`${relative[1]}\` relative to its working directory, and the unit sets none, so that is \`/\`${p.User ? `, where ${p.User} can’t write` : ''}. Give it a WorkingDirectory (the fix below uses the User’s home) or a full path in ExecStart.`);
    dropIn.service.add(p.User && p.User !== 'root' ? 'WorkingDirectory=~' : 'WorkingDirectory=/var/lib/' + unit.replace(/\.service$/, ''));
  }
  for (const [pattern, text] of LOG_HINTS) if (pattern.test(logText)) hints.push(text);

  if (atBoot) {
    hints.push(`It failed ${Math.round(failedAt)} s after boot, so it most likely started before something it needs was ready. Running it again now usually works; the fix below stops it from happening at the next boot.`);
    // Paths under a mount point it doesn't wait for.
    const waits = (p.RequiresMountsFor || '').split(/\s+/).filter(Boolean);
    const mounts = (readText('/proc/mounts') || '').split('\n').map((l) => l.split(' ')[1]).filter((m) => m && m !== '/');
    const paths = [...new Set((command.match(/(?:^|[\s=])\/[^\s'"]+/g) || []).flatMap((m) => {
      const path = m.replace(/^[\s=]/, '');
      const mount = mounts.filter((mp) => path === mp || path.startsWith(`${mp}/`)).sort((a, b) => b.length - a.length)[0];
      return mount && !/^\/(proc|sys|dev|run|boot)/.test(mount) ? [mount] : [];
    }))];
    const missing = paths.filter((path) => !waits.some((w) => path.startsWith(w)));
    if (missing.length) {
      hints.push(`It uses ${missing.join(', ')} but doesn’t wait for ${missing.length === 1 ? 'that disk' : 'those disks'} to be mounted.`);
      dropIn.unit.add(`RequiresMountsFor=${missing.join(' ')}`);
    }
    const network = isCurl || /network-online/.test(`${p.After} ${p.Wants}`) || LOG_HINTS[2][0].test(logText);
    if (network && !/network-online\.target/.test(p.After)) {
      dropIn.unit.add('Wants=network-online.target');
      dropIn.unit.add('After=network-online.target');
    } else if (network) {
      hints.push('It already waits for network-online.target, but that only means an address is up: DNS (Pi-hole, if this machine runs it) or the internet may still be on its way.');
    }
  }
  if (p.Restart === 'no' || !p.Restart) {
    if (atBoot || p.Type === 'oneshot' || isCurl) {
      hints.push('It doesn’t try again by itself after failing.');
      dropIn.service.add('Restart=on-failure');
      dropIn.service.add('RestartSec=30');
    }
  } else if (gaveUp) {
    // Restarting every 100 ms burns through the limit before a slow disk or network shows up.
    dropIn.service.add('RestartSec=10');
  }
  if (!logText.trim()) {
    hints.push('The journal has nothing from it since boot (on machines that keep logs only in memory they are rotated out after a while). A retry will produce fresh log lines.');
  }

  const lines = [];
  if (dropIn.unit.size) lines.push('[Unit]', ...dropIn.unit);
  if (dropIn.service.size) lines.push(...(lines.length ? [''] : []), '[Service]', ...dropIn.service);
  return {
    reason,
    atBoot,
    command,
    hints,
    fix: lines.length ? { command: `sudo systemctl edit ${unit}`, text: lines.join('\n') } : null,
  };
}

async function failedUnits() {
  // The development fake knows nothing about failed units.
  if (process.env.SYSTEMCTL) return [];
  const names = await failedNames();
  return Promise.all(names.map(async (unit) => {
    const [p, log] = await Promise.all([
      unitProps(unit, SHOW),
      run(JOURNALCTL, ['-u', unit, '-b', '-n', String(LOG_LINES), '--no-pager', '-o', 'short-iso', '-q']),
    ]);
    const logText = log.ok ? log.stdout : '';
    const r = retries.get(unit);
    const failedAt = Number(p.InactiveEnterTimestampMonotonic) / 1e6;
    const autoUsed = r ? r.attempts.filter((a) => a.by === 'auto').length : 0;
    const last = r?.attempts.at(-1);
    return {
      unit,
      description: p.Description || '',
      failedAt: failedAt > 0 ? Math.round(Date.now() - (os.uptime() - failedAt) * 1000) : null,
      enabled: p.UnitFileState || '',
      log: logText,
      ...diagnose({ ...p, Id: unit }, logText),
      retry: {
        running: Boolean(r?.running),
        attempts: r?.attempts || [],
        autoLeft: Math.max(0, AUTO_RETRIES - autoUsed),
        next: autoUsed < AUTO_RETRIES && !r?.running ? (last ? last.at + RETRY_GAP_MS : null) : null,
      },
    };
  }));
}

// Waits for a restarted unit to settle: failed again, or up (or a finished one-shot) for 15 s.
async function settle(unit) {
  const end = Date.now() + 75000;
  let goodSince = 0;
  let s = {};
  while (Date.now() < end) {
    await sleep(3000);
    s = await unitProps(unit, ['ActiveState', 'Result']);
    if (s.ActiveState === 'failed') return false;
    const good = s.ActiveState === 'active' || (s.ActiveState === 'inactive' && s.Result === 'success');
    if (!good) goodSince = 0;
    else if (!goodSince) goodSince = Date.now();
    else if (Date.now() - goodSince >= 15000) return true;
  }
  return s.ActiveState === 'active';
}

// The helper is installed by deploy/install.sh, so a server can have one older than this code.
function helperError(result) {
  const text = result.stderr || result.stdout || '';
  if (/^usage:/m.test(text)) return 'the helper on this server is too old for this: re-run deploy/install.sh there';
  if (/password is required|not allowed to execute/i.test(text)) return 'sudo doesn’t allow the dashboard helper here: re-run deploy/install.sh';
  return text.split('\n').filter(Boolean).pop();
}

async function retryUnit(unit, by) {
  const r = retries.get(unit) || { attempts: [] };
  retries.set(unit, r);
  if (r.running) return;
  r.running = true;
  r.recoveredAt = 0;
  const attempt = { at: Date.now(), by, ok: false };
  try {
    const [cmd, args] = helperCommand('unit-retry', unit);
    const result = await run(cmd, args, { timeout: 60000 });
    if (!result.ok) attempt.error = helperError(result) || 'restart failed';
    attempt.ok = await settle(unit);
  } finally {
    r.running = false;
    r.attempts.push(attempt);
    r.attempts = r.attempts.slice(-6);
    console.log(`retry ${unit} (${by}): ${attempt.ok ? 'running again' : `still failing${attempt.error ? `: ${attempt.error}` : ''}`}`);
  }
}

async function autoRetry() {
  const failed = new Set(await failedNames());
  const now = Date.now();
  for (const [unit, r] of retries) {
    if (failed.has(unit) || r.running) continue;
    r.recoveredAt ||= now;
    if (now - r.recoveredAt > FORGET_MS) retries.delete(unit);
  }
  for (const unit of failed) {
    if (!UNIT_NAME.test(unit)) continue;
    const r = retries.get(unit);
    const auto = r ? r.attempts.filter((a) => a.by === 'auto').length : 0;
    const last = r?.attempts.at(-1)?.at || 0;
    if (r?.running || auto >= AUTO_RETRIES || now - last < RETRY_GAP_MS) continue;
    retryUnit(unit, 'auto').catch((err) => console.error(`retry ${unit}:`, err.message));
  }
}

function startAutoRetry() {
  if (process.env.SYSTEMCTL) return; // Development fake.
  setTimeout(() => autoRetry().catch(() => {}), 20000);
  setInterval(() => autoRetry().catch(() => {}), RETRY_CHECK_MS);
}

// From the System page. Answers at once; the page follows the attempt through stats().
async function unitAction(unit, action) {
  checkUnit(unit);
  if (!(await failedNames()).includes(unit)) throw new HttpError(409, `${unit} isn’t failed any more`);
  if (action === 'retry') {
    retryUnit(unit, 'manual').catch((err) => console.error(`retry ${unit}:`, err.message));
    return { ok: true };
  }
  if (action === 'reset') {
    // Clears the failed state without starting it: for a service nobody needs right now.
    const [cmd, args] = helperCommand('unit-reset', unit);
    const result = await run(cmd, args);
    if (!result.ok) throw new HttpError(500, helperError(result) || 'reset failed');
    retries.delete(unit);
    return { ok: true };
  }
  throw new HttpError(400, 'unknown action');
}

async function stats() {
  const [cpu, disk, failed] = await Promise.all([cpuUsage(pageSample), disks(), failedUnits()]);
  return {
    hostname: os.hostname(),
    os: osName(),
    kernel: os.release(),
    arch: os.arch(),
    uptime: os.uptime(),
    load: os.loadavg(),
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model.trim() || '',
    cpu,
    memory: memory(),
    disks: disk,
    temperatures: temperatures(),
    rebootRequired: fs.existsSync('/var/run/reboot-required'),
    bootTime: Date.now() - os.uptime() * 1000,
    network: network(),
    scheduled: scheduledShutdown(),
    failedUnits: failed,
  };
}

// Processes, by CPU (measured between two looks at /proc, like top) or by memory.

let users = null;
function userName(uid) {
  if (!users) {
    users = new Map((readText('/etc/passwd') || '').split('\n').map((line) => line.split(':')).map((f) => [Number(f[2]), f[0]]));
  }
  return users.get(uid) ?? String(uid);
}

function readProcesses() {
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    throw new HttpError(501, 'process list needs Linux');
  }
  return pids.flatMap((pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).split(' ');
      return [{
        pid: Number(pid),
        name: stat.slice(stat.indexOf('(') + 1, close),
        uid: fs.statSync(`/proc/${pid}`).uid,
        ticks: Number(fields[11]) + Number(fields[12]),
        started: Number(fields[19]),
        rss: Number(fields[21]) * PAGE_SIZE,
      }];
    } catch {
      return []; // Ended while we looked.
    }
  });
}

let lastLook = null;

async function processes(sort = 'cpu') {
  if (!lastLook || Date.now() - lastLook.t > 30000) {
    lastLook = { t: Date.now(), list: readProcesses() };
    await new Promise((r) => setTimeout(r, 400));
  }
  const now = Date.now();
  const list = readProcesses();
  const before = new Map(lastLook.list.map((p) => [p.pid, p]));
  const seconds = Math.max(0.1, (now - lastLook.t) / 1000);
  lastLook = { t: now, list };
  const total = os.totalmem();
  const cores = os.cpus().length;
  const rows = list.map((p) => {
    const prev = before.get(p.pid);
    const used = prev && prev.started === p.started ? (p.ticks - prev.ticks) / CLOCK_TICKS : 0;
    return { ...p, cpu: Math.max(0, used / seconds / cores), memory: p.rss / total };
  });
  rows.sort(sort === 'memory' ? (a, b) => b.rss - a.rss : (a, b) => b.cpu - a.cpu || b.rss - a.rss);
  return {
    count: rows.length,
    processes: rows.slice(0, PROCESS_LIMIT).map((p) => ({
      pid: p.pid,
      name: p.name,
      user: userName(p.uid),
      own: p.uid === process.getuid?.(),
      cpu: p.cpu,
      memory: p.memory,
      rss: p.rss,
      command: (readText(`/proc/${p.pid}/cmdline`) || '').replace(/\0+$/, '').replace(/\0/g, ' ').slice(0, 300) || `[${p.name}]`,
    })),
  };
}

// SIGTERM, as the dashboard's user: other users' processes are refused by the kernel.
function killProcess(value) {
  const pid = Number(value);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) throw new HttpError(400, 'not that one');
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err.code === 'EPERM') throw new HttpError(403, 'that process belongs to another user');
    if (err.code === 'ESRCH') throw new HttpError(404, 'that process has already ended');
    throw err;
  }
  return { ok: true };
}

async function journal(lines) {
  const result = await run(JOURNALCTL, ['-n', String(lines), '--no-pager', '-o', 'short-iso']);
  if (result.code === 'ENOENT') throw new HttpError(501, 'journalctl not available');
  if (!result.ok) throw new HttpError(500, result.stderr || 'journalctl failed');
  return { title: 'System journal', text: result.stdout };
}

function followJournal(lines, res) {
  logs.follow(JOURNALCTL, ['-n', String(lines), '--no-pager', '-o', 'short-iso', '--follow'], res);
}

// Root actions go through the helper; see deploy/mkd-dashboard-helper for what each one runs.
function helperCommand(action, ...extra) {
  if (HELPER) return [HELPER, [action, ...extra]];
  if (process.getuid?.() === 0) return [HELPER_PATH, [action, ...extra]];
  return ['sudo', ['-n', HELPER_PATH, action, ...extra]];
}

async function power(action) {
  if (action !== 'reboot' && action !== 'poweroff') throw new HttpError(400, 'unknown action');
  // Hold the job slot so no update starts while the machine goes down.
  const current = jobs.claim(action === 'reboot' ? 'Restart' : 'Shut down');
  const [cmd, args] = helperCommand(action);
  console.log(`power: ${action}`);
  const result = await run(cmd, args);
  current.output = result.stderr || result.stdout;
  jobs.finish(current, result.ok ? 0 : 1);
  if (!result.ok) throw new HttpError(500, result.stderr || `${action} failed`);
  return { ok: true };
}

async function helper(action) {
  const [cmd, args] = helperCommand(action);
  const result = await run(cmd, args);
  if (!result.ok) throw new HttpError(500, result.stderr || `${action} failed`);
  return { ok: true };
}

// Everything the System page's control panel can do. Each maps to one fixed helper action.
async function control(action) {
  switch (action) {
    case 'reboot':
    case 'poweroff':
      return power(action);
    case 'reboot-schedule':
    case 'shutdown-cancel':
      console.log(`power: ${action}`);
      return helper(action);
    case 'dashboard-restart': {
      // Answer first: the restart ends this process.
      console.log('dashboard: restart requested');
      const [cmd, args] = helperCommand(action);
      setTimeout(() => run(cmd, args), 500);
      return { ok: true };
    }
    case 'cleanup':
      return jobs.start('Clean up disk', [helperCommand('cleanup')]);
    default:
      throw new HttpError(400, 'unknown action');
  }
}

module.exports = { stats, power, control, unitAction, startAutoRetry, diagnose, processes, killProcess, journal, followJournal, helperCommand, osName, cpuUsage, memory, disks };
