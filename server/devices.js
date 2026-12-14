// Device manager. Two kinds of devices:
// - adb (Android: a Quest headset, phones), listed from `adb devices` and identified by their
//   hardware serial, so one device on USB and Wi-Fi at once shows once. devices.json adds a name,
//   a picture and a network address to reconnect wireless adb to.
// - ssh (a jailbroken Apple TV): only in devices.json, with "kind": "ssh" and "ssh": the hops to
//   reach it, e.g. ["mkd-server", "appletv"] when another server is on its network.
// - uvc (a PS Vita running a USB video plugin): only in devices.json, with "kind": "uvc" and
//   "video": the name its /dev/video* device reports ("PSVita"). Screen only.
// - playstation (a PS4 on the LAN): only in devices.json, with "kind": "playstation", "address"
//   and "hostId" (its MAC, from discovery). Status (on, in rest mode or off), and Wake once
//   "registKey" from Remote Play registration is saved.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { HttpError, childEnv, readJson, run, runMerged } = require('./http');
const vita = require('./vita');
const playstation = require('./playstation');

const ADB = process.env.ADB || 'adb';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
// DEVICES_CONFIG points at another file for testing.
const CONFIG = process.env.DEVICES_CONFIG || path.join(__dirname, '..', 'devices.json');
const INSTALL_LIMIT = 8 * 1024 ** 3;
const PACKAGE = /^[A-Za-z][\w.]*$/;

function config() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  } catch {
    return [];
  }
}

const adb = (args, opts) => run(ADB, args, opts);

// Transport serial (USB serial or ip:port) -> hardware serial, so both transports map to one device.
const hardware = new Map();
let lastReconnect = 0;

async function transports() {
  // Wireless adb drops when the device sleeps long or the adb server restarts: reconnect known
  // addresses now and then (cheap when they're already connected).
  if (Date.now() - lastReconnect > 20000) {
    lastReconnect = Date.now();
    const listed = (await adb(['devices'])).stdout;
    await Promise.all(config().filter((d) => d.address && !listed.includes(d.address))
      .map((d) => adb(['connect', d.address], { timeout: 5000 })));
  }
  const result = await adb(['devices', '-l'], { timeout: 10000 });
  if (!result.ok) throw new HttpError(500, result.stderr || 'adb not available');
  const rows = result.stdout.split('\n').slice(1).map((line) => line.trim().split(/\s+/)).filter((cols) => cols.length >= 2);
  return Promise.all(rows.map(async ([serial, state, ...rest]) => {
    const props = Object.fromEntries(rest.map((kv) => kv.split(':')).filter((kv) => kv.length === 2));
    let hw = hardware.get(serial);
    if (!hw && state === 'device') {
      hw = (await adb(['-s', serial, 'shell', 'getprop', 'ro.serialno'], { timeout: 5000 })).stdout || serial;
      hardware.set(serial, hw);
    }
    return { serial, state, hw: hw || serial, network: serial.includes(':'), model: props.model, product: props.product };
  }));
}

// All devices: from adb, plus configured ones that aren't connected right now.
async function list() {
  const all = await transports();
  const byId = new Map();
  for (const t of all) {
    const d = byId.get(t.hw) || { id: t.hw, transports: [] };
    d.transports.push({ serial: t.serial, state: t.state, network: t.network });
    d.model ||= t.model;
    byId.set(t.hw, d);
  }
  for (const c of config()) if (!c.kind && c.serial && !byId.has(c.serial)) byId.set(c.serial, { id: c.serial, transports: [] });
  const devices = await Promise.all([...byId.values()].map(async (d) => {
    const c = config().find((x) => x.serial === d.id) || {};
    const usable = d.transports.find((t) => t.state === 'device' && !t.network) || d.transports.find((t) => t.state === 'device');
    const out = {
      id: d.id,
      kind: 'adb',
      features: features('adb'),
      name: c.name || (d.model || d.id).replace(/_/g, ' '),
      image: c.image || null,
      model: d.model ? d.model.replace(/_/g, ' ') : c.model || '',
      online: Boolean(usable),
      via: usable ? (usable.network ? 'wifi' : 'usb') : null,
      address: c.address || null,
      // A web UI the device serves (the camera's dashboard, proxied at /cam-ui/).
      web: c.web || null,
      transports: d.transports,
      unauthorized: d.transports.some((t) => t.state === 'unauthorized'),
    };
    if (usable) {
      const info = await adb(['-s', usable.serial, 'shell', 'getprop ro.build.version.release; dumpsys battery | grep -E "level:|status:"'], { timeout: 6000 });
      const lines = info.stdout.split('\n');
      out.android = lines[0]?.trim() || '';
      out.battery = Number(info.stdout.match(/level:\s*(\d+)/)?.[1] ?? NaN);
      out.charging = /status:\s*[25]/.test(info.stdout);
    }
    return out;
  }));
  return devices.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

// The serial to talk to a device through (USB preferred).
async function transport(id) {
  const all = await transports();
  const mine = all.filter((t) => t.hw === id && t.state === 'device');
  const t = mine.find((x) => !x.network) || mine[0];
  if (!t) throw new HttpError(409, 'device is not connected');
  return t.serial;
}

const shellOut = async (serial, cmd, timeout = 15000) => (await adb(['-s', serial, 'shell', cmd], { timeout })).stdout;

// Everything the overview shows, in one round trip (sections split by markers).
async function status(id) {
  const serial = await transport(id);
  const script = [
    'echo @@props; getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.display.id; getprop ro.build.version.sdk',
    'echo @@battery; dumpsys battery',
    'echo @@storage; df /data | tail -1',
    'echo @@memory; head -3 /proc/meminfo',
    'echo @@uptime; cat /proc/uptime; cat /proc/loadavg',
    'echo @@wifi; ip -f inet addr show wlan0 | grep inet; dumpsys wifi | grep -m1 mWifiInfo',
    'echo @@power; dumpsys power | grep -m1 mWakefulness=',
    'echo @@top; dumpsys activity activities | grep -m1 -E "mResumedActivity|topResumedActivity"',
    'echo @@temp; cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | head -20',
  ].join('; ');
  const raw = await shellOut(serial, script, 20000);
  const sec = {};
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('@@')) { cur = line.slice(2).trim(); sec[cur] = []; } else if (cur) sec[cur].push(line);
  }
  const p = sec.props || [];
  const battery = (sec.battery || []).join('\n');
  const num = (re, text) => Number(text.match(re)?.[1] ?? NaN);
  const df = (sec.storage?.[0] || '').trim().split(/\s+/);
  const mem = (sec.memory || []).join('\n');
  const [up] = (sec.uptime?.[0] || '0').split(' ');
  const wifi = (sec.wifi || []).join('\n');
  const temps = (sec.temp || []).map(Number).filter((t) => t > 1000 && t < 150000);
  const top = (sec.top || []).join(' ').match(/\{\S+ \S+ ([\w.]+)\/([\w.$]+)/);
  return {
    id,
    serial,
    via: serial.includes(':') ? 'wifi' : 'usb',
    manufacturer: p[0]?.trim(), model: p[1]?.trim(), android: p[2]?.trim(), build: p[3]?.trim(), sdk: Number(p[4]),
    battery: {
      level: num(/level:\s*(\d+)/, battery),
      charging: /status:\s*[25]/.test(battery),
      temperature: num(/temperature:\s*(\d+)/, battery) / 10,
      ac: /AC powered:\s*true/.test(battery), usb: /USB powered:\s*true/.test(battery),
    },
    // df on Android reports 1K blocks.
    storage: df.length >= 4 ? { total: Number(df[1]) * 1024, used: Number(df[2]) * 1024 } : null,
    memory: { total: num(/MemTotal:\s+(\d+)/, mem) * 1024, available: num(/MemAvailable:\s+(\d+)/, mem) * 1024 },
    uptime: Number(up),
    load: (sec.uptime?.[1] || '').split(' ').slice(0, 3).map(Number),
    wifi: {
      ip: wifi.match(/inet ([\d.]+)/)?.[1] || null,
      ssid: wifi.match(/SSID: ([^,]+)/)?.[1] || null,
      rssi: num(/RSSI: (-?\d+)/, wifi),
      speed: wifi.match(/Link speed: (\d+Mbps)/)?.[1] || null,
    },
    awake: /mWakefulness=Awake/.test((sec.power || []).join('')),
    foreground: top ? top[1] : null,
    temperature: temps.length ? Math.max(...temps) / 1000 : null,
  };
}

// A shell command, output as a terminal shows it.
async function shell(id, req) {
  const { command } = await readJson(req, 16384);
  if (!command || typeof command !== 'string') throw new HttpError(400, 'command missing');
  const serial = await transport(id);
  const started = Date.now();
  const result = await runMerged(ADB, ['-s', serial, 'shell', command], { timeout: 120000 });
  return { ok: result.ok, output: result.output, code: result.code, ms: Date.now() - started };
}

// Fixed device actions (buttons on the overview).
const ACTIONS = {
  // The power key toggles (the Quest ignores WAKEUP/SLEEP), so press it only when it changes something.
  wake: ['shell', 'dumpsys power 2>/dev/null | grep -q "mWakefulness=Awake" || input keyevent KEYCODE_POWER'],
  sleep: ['shell', 'dumpsys power 2>/dev/null | grep -q "mWakefulness=Awake" && input keyevent KEYCODE_POWER; true'],
  // Quest: pretend the proximity sensor is covered, so it stays awake off-head (and undo it).
  'stay-awake': ['shell', 'am broadcast -a com.oculus.vrpowermanager.prox_close'],
  'normal-sleep': ['shell', 'am broadcast -a com.oculus.vrpowermanager.automation_disable'],
  home: ['shell', 'input keyevent KEYCODE_HOME'],
  back: ['shell', 'input keyevent KEYCODE_BACK'],
  reboot: ['reboot'],
};

async function action(id, name) {
  if (name === 'wireless') return enableWireless(id);
  const args = ACTIONS[name];
  if (!args) throw new HttpError(400, 'unknown action');
  const serial = await transport(id);
  const result = await runMerged(ADB, ['-s', serial, ...args], { timeout: 30000 });
  if (!result.ok && name !== 'reboot') throw new HttpError(500, result.output.trim() || `${name} failed`);
  return { ok: true, output: result.output };
}

// Switches a USB-connected device to wireless adb and connects to it (lasts until it reboots).
async function enableWireless(id) {
  const all = await transports();
  const usb = all.find((t) => t.hw === id && t.state === 'device' && !t.network);
  if (!usb) throw new HttpError(409, 'connect it with USB first');
  const ip = (await shellOut(usb.serial, 'ip -f inet addr show wlan0')).match(/inet ([\d.]+)/)?.[1];
  await adb(['-s', usb.serial, 'tcpip', '5555']);
  await new Promise((r) => setTimeout(r, 2500));
  const configured = config().find((c) => c.serial === id)?.address;
  const targets = [configured, ip && `${ip}:5555`].filter(Boolean);
  for (const target of targets) {
    const r = await adb(['connect', target], { timeout: 8000 });
    if (/connected/.test(r.stdout)) return { ok: true, address: target };
  }
  throw new HttpError(500, 'wireless adb is on, but connecting failed');
}

// ---------- apps ----------
async function apps(id, all) {
  const serial = await transport(id);
  const dump = await adb(['-s', serial, 'shell', 'dumpsys package packages'], { timeout: 60000 });
  const third = new Set((await shellOut(serial, 'pm list packages -3')).split('\n').map((l) => l.replace('package:', '').trim()).filter(Boolean));
  const disabled = new Set((await shellOut(serial, 'pm list packages -d')).split('\n').map((l) => l.replace('package:', '').trim()));
  const list = [];
  for (const block of dump.stdout.split(/\n {2}Package \[/).slice(1)) {
    const name = block.slice(0, block.indexOf(']'));
    if (!all && !third.has(name)) continue;
    const field = (key) => block.match(new RegExp(`\\b${key}=([^\\s]+)`))?.[1];
    list.push({
      package: name,
      version: field('versionName') || '',
      versionCode: Number(field('versionCode')) || 0,
      installed: Date.parse(block.match(/firstInstallTime=([^\n]+)/)?.[1]?.trim() || '') || null,
      updated: Date.parse(block.match(/lastUpdateTime=([^\n]+)/)?.[1]?.trim() || '') || null,
      system: !third.has(name),
      disabled: disabled.has(name),
      path: field('codePath') || '',
    });
  }
  return list.sort((a, b) => a.package.localeCompare(b.package));
}

async function appAction(id, pkg, name) {
  if (!PACKAGE.test(pkg)) throw new HttpError(400, 'invalid package');
  const serial = await transport(id);
  const commands = {
    launch: ['shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`],
    stop: ['shell', `am force-stop ${pkg}`],
    clear: ['shell', `pm clear ${pkg}`],
    uninstall: ['uninstall', pkg],
    disable: ['shell', `pm disable-user --user 0 ${pkg}`],
    enable: ['shell', `pm enable ${pkg}`],
  };
  if (!commands[name]) throw new HttpError(400, 'unknown app action');
  const result = await runMerged(ADB, ['-s', serial, ...commands[name]], { timeout: 60000 });
  if (!result.ok || /Failure|Error|No activities found/.test(result.output)) throw new HttpError(500, result.output.trim() || `${name} failed`);
  return { ok: true, output: result.output.trim() };
}

// Saves the uploaded body to a temporary file, then hands it to fn(file).
function receive(req, name, fn) {
  const temp = path.join(os.tmpdir(), `mkd-device-${process.pid}-${Date.now()}-${path.basename(name || 'upload')}`);
  return new Promise((resolve, reject) => {
    let size = 0;
    const out = fs.createWriteStream(temp);
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > INSTALL_LIMIT) { req.destroy(); out.destroy(); reject(new HttpError(413, 'file too large')); }
    });
    req.pipe(out);
    out.on('finish', async () => {
      try { resolve(await fn(temp, size)); } catch (err) { reject(err); } finally { fs.rm(temp, { force: true }, () => {}); }
    });
    out.on('error', reject);
    req.on('error', reject);
  });
}

async function install(req, id, name) {
  if (!/\.apk$/i.test(name || '')) throw new HttpError(400, 'only .apk files');
  const serial = await transport(id);
  return receive(req, name, async (file) => {
    const result = await runMerged(ADB, ['-s', serial, 'install', '-r', '-g', file], { timeout: 15 * 60000 });
    if (!result.ok || !/Success/.test(result.output)) throw new HttpError(500, result.output.trim().split('\n').pop() || 'install failed');
    return { ok: true, output: result.output.trim() };
  });
}

// ---------- files ----------
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function checkPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) throw new HttpError(400, 'invalid path');
  return path.posix.normalize(p);
}

async function files(id, dir) {
  dir = checkPath(dir || '/sdcard');
  const serial = await transport(id);
  const out = await shellOut(serial, `cd ${quote(dir)} && for f in * .[!.]*; do [ -e "$f" ] && stat -c '%F|%s|%Y|%n' "$f"; done`, 20000);
  if (/No such file|Not a directory|Permission denied/.test(out)) throw new HttpError(404, out.trim());
  const entries = out.split('\n').filter((l) => l.split('|').length >= 4).map((line) => {
    const [type, size, mtime, ...name] = line.split('|');
    return { name: name.join('|'), dir: type === 'directory', link: type.includes('link'), size: Number(size), modified: Number(mtime) * 1000 };
  });
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  return { path: dir, entries };
}

async function download(id, file, res) {
  file = checkPath(file);
  const serial = await transport(id);
  const child = spawn(ADB, ['-s', serial, 'exec-out', `cat ${quote(file)}`], { env: childEnv() });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(file))}`,
    'X-Content-Type-Options': 'nosniff',
  });
  child.stdout.pipe(res);
  res.on('close', () => child.kill());
}

async function upload(req, id, dir, name) {
  dir = checkPath(dir);
  if (!name || name.includes('/')) throw new HttpError(400, 'invalid name');
  const serial = await transport(id);
  return receive(req, name, async (temp) => {
    const result = await runMerged(ADB, ['-s', serial, 'push', temp, path.posix.join(dir, name)], { timeout: 15 * 60000 });
    if (!result.ok) throw new HttpError(500, result.output.trim() || 'upload failed');
    return { ok: true };
  });
}

async function remove(id, req) {
  const { path: p } = await readJson(req);
  const target = checkPath(p);
  if (target.split('/').filter(Boolean).length < 2) throw new HttpError(400, 'refusing to delete a top-level folder');
  const serial = await transport(id);
  const result = await runMerged(ADB, ['-s', serial, 'shell', `rm -rf ${quote(target)}`]);
  if (!result.ok || result.output.trim()) throw new HttpError(500, result.output.trim() || 'delete failed');
  return { ok: true };
}

async function mkdir(id, req) {
  const { path: p } = await readJson(req);
  const serial = await transport(id);
  const result = await runMerged(ADB, ['-s', serial, 'shell', `mkdir -p ${quote(checkPath(p))}`]);
  if (!result.ok) throw new HttpError(500, result.output.trim() || 'mkdir failed');
  return { ok: true };
}

// ---------- screen ----------
// Quest headsets render both eyes side by side; showing the left eye reads like a normal screen.
const isHeadset = (model) => /quest|monterey|hollywood|seacliff|eureka/i.test(model || '');

const CROP = 'crop=iw/2*0.84:ih*0.8:iw/2*0.08:ih*0.12';

// One JPEG of the current screen.
function snapshot(serial, headset, eye) {
  return new Promise((resolve) => {
    const crop = headset && eye !== 'both' ? ['-vf', CROP] : [];
    const cap = spawn(ADB, ['-s', serial, 'exec-out', 'screencap -p'], { env: childEnv() });
    const ff = spawn(FFMPEG, ['-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0', ...crop, '-q:v', '3', '-f', 'mjpeg', 'pipe:1'], { env: childEnv() });
    cap.stdout.pipe(ff.stdin);
    ff.stdin.on('error', () => {});
    const chunks = [];
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.on('close', () => resolve(Buffer.concat(chunks)));
    ff.on('error', () => resolve(Buffer.alloc(0)));
  });
}

async function screenshot(id, res, eye) {
  const serial = await transport(id);
  const headset = isHeadset((await shellOut(serial, 'getprop ro.product.model')).trim());
  const jpeg = await snapshot(serial, headset, eye);
  if (!jpeg.length) throw new HttpError(500, 'screenshot failed');
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store' });
  res.end(jpeg);
}

// Live view: screenrecord's H.264 turned into MJPEG, which an <img> plays as it arrives.
// screenrecord sends frames only when the picture changes (nothing while a headset sleeps), so
// the stream starts with a screenshot; it also stops after 3 minutes, so it's restarted.
async function stream(id, req, res, eye) {
  const serial = await transport(id);
  const headset = isHeadset((await shellOut(serial, 'getprop ro.product.model')).trim());
  const filters = `${headset && eye !== 'both' ? `${CROP},` : ''}scale=960:-2:out_range=full,format=yuvj420p`;
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=ffmpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  let closed = false;
  let rec;
  let ff;
  res.on('close', () => { closed = true; rec?.kill(); ff?.kill(); });
  const first = await snapshot(serial, headset, eye);
  if (first.length && !closed) res.write(Buffer.concat([Buffer.from(`--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${first.length}\r\n\r\n`), first, Buffer.from('\r\n')]));
  const start = () => {
    if (closed) return;
    rec = spawn(ADB, ['-s', serial, 'exec-out', `screenrecord --output-format=h264 --bit-rate 6000000 ${headset ? '--size 2160x1200 ' : ''}-`], { env: childEnv() });
    // Small probe so frames come at once; wall-clock timestamps make -r 15 a real 15 frames a
    // second (the raw stream has none). Not -fflags nobuffer or -flags low_delay: both lose frames.
    ff = spawn(FFMPEG, ['-loglevel', 'fatal', '-probesize', '32', '-analyzeduration', '0', '-use_wallclock_as_timestamps', '1',
      '-f', 'h264', '-i', 'pipe:0', '-vf', filters, '-r', '15', '-q:v', '6', '-f', 'mpjpeg', 'pipe:1'], { env: childEnv() });
    rec.stdout.pipe(ff.stdin);
    ff.stdin.on('error', () => {});
    ff.stdout.on('data', (chunk) => { if (!closed) res.write(chunk); });
    ff.on('close', () => { if (!closed) setTimeout(start, 300); });
  };
  start();
}

// ---------- ssh devices ----------
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'LogLevel=ERROR', '-o', 'ControlMaster=auto',
  '-o', `ControlPath=${path.join(os.homedir(), '.ssh', 'cm-mkd-device-%C')}`, '-o', 'ControlPersist=10m', '-o', 'ServerAliveInterval=30'];
const MARK = '__mkd_device__';
const sshDevice = (id) => config().find((c) => c.kind === 'ssh' && c.id === id);
const features = (kind) => (kind === 'ssh' ? ['terminal', 'commands', 'apps', 'files'] : ['screen', 'terminal', 'commands', 'apps', 'files']);

// argv for running `remote` on the device (null: an interactive login), hopping through servers.
function sshArgv(dev, remote, tty = false) {
  const [first, ...rest] = dev.ssh;
  const flag = tty ? '-tt' : '-T';
  let cmd = remote;
  for (const hop of rest.reverse()) cmd = `ssh -o BatchMode=yes -o LogLevel=ERROR ${flag} ${hop}${cmd == null ? '' : ` ${quote(cmd)}`}`;
  return ['ssh', ...SSH_OPTS, flag, first, ...(cmd == null ? [] : [cmd])];
}

// Runs a shell script on the device (sent on stdin, so nothing needs quoting through the hops).
function sshExec(dev, script, timeout = 20000) {
  return new Promise((resolve) => {
    const [cmd, ...args] = sshArgv(dev, 'sh -s');
    const child = spawn(cmd, args, { env: childEnv() });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out: '', err: e.message, code: -1 }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const at = out.indexOf(`${MARK}\n`);
      resolve({ ok: code === 0, out: at >= 0 ? out.slice(at + MARK.length + 1) : out, err, code });
    });
    child.stdin.end(`echo ${MARK}\n${script}\n`);
  });
}

const probes = new Map();
async function sshProbe(dev) {
  const cached = probes.get(dev.id);
  if (cached && Date.now() - cached.at < 30000) return cached;
  // mkd-screen comes from the MKD Device Agent package (~/mkd-atv), installed on the Apple TV.
  const r = await sshExec(dev, 'sw_vers -productVersion 2>/dev/null; sysctl -n hw.machine; test -x /usr/bin/mkd-screen && echo screen || echo none; test -x /usr/bin/mkd-remote && echo remote || echo none; test -x /usr/libexec/pocketserverd && echo pocketserver || echo none; test -x /usr/bin/ccctl && echo controlcenter || echo none; ioreg -rc IOPMPowerSource 2>/dev/null | grep -E \'"(CurrentCapacity|MaxCapacity|IsCharging)" =\'; true', 15000);
  const [version, machine, screen, remote, pocketserver, controlcenter, ...power] = r.out.trim().split('\n');
  const probe = {
    at: Date.now(), online: r.ok && Boolean(machine), version, machine, screen: screen === 'screen', remote: remote === 'remote',
    pocketserver: pocketserver === 'pocketserver', controlcenter: controlcenter === 'controlcenter', battery: battery(power), error: r.ok ? '' : r.err.trim(),
  };
  probes.set(dev.id, probe);
  return probe;
}

async function sshListEntry(dev) {
  const p = await sshProbe(dev);
  return {
    id: dev.id, kind: 'ssh', name: dev.name || dev.id, image: dev.image || null, model: dev.model || p.machine || '',
    online: p.online, via: p.online ? 'ssh' : null, os: p.version ? `${dev.os || 'iOS'} ${p.version}` : null,
    route: dev.ssh.join(' → '), error: p.error || undefined, appleTv: /^AppleTV/.test(p.machine || ''),
    ...(p.battery ? { battery: p.battery.level, charging: p.battery.charging } : {}),
    features: [...(p.screen ? ['screen'] : []), ...(p.remote ? ['remote'] : []), ...features('ssh'), ...(p.pocketserver ? ['pocketserver'] : []), ...(p.controlcenter ? ['controlcenter'] : [])],
  };
}

function needSsh(id) {
  const dev = sshDevice(id);
  if (!dev) throw new HttpError(404, 'no such device');
  return dev;
}

async function sshStatus(id) {
  const dev = needSsh(id);
  const script = [
    'echo @@props; hostname 2>/dev/null || uname -n; sysctl -n hw.machine; sw_vers -productVersion; sw_vers -buildVersion',
    'echo @@boot; sysctl -n kern.boottime; sysctl -n vm.loadavg',
    'echo @@storage; df -k / /private/var | tail -n +2',
    'echo @@memory; sysctl -n hw.memsize',
    // An iPhone without network-cmds has no ifconfig; ipconfig still knows the Wi-Fi address.
    'echo @@net; ifconfig 2>/dev/null | grep "inet " | grep -v 127.0.0.1 || { a=$(ipconfig getifaddr en0 2>/dev/null) && echo "inet $a"; }',
    'echo @@ui; ps ax | grep -v grep | grep -c /Applications/AppleTV.app/AppleTV',
    'echo @@battery; ioreg -rc IOPMPowerSource 2>/dev/null | grep -E \'"(CurrentCapacity|MaxCapacity|IsCharging|ExternalConnected|FullyCharged|Temperature|CycleCount|DesignCapacity|AppleRawMaxCapacity)" =\'',
    'true',
  ].join('\n');
  const r = await sshExec(dev, script, 20000);
  if (!r.ok) throw new HttpError(502, r.err.trim() || 'device not reachable');
  const sec = {};
  let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('@@')) { cur = line.slice(2).trim(); sec[cur] = []; } else if (cur) sec[cur].push(line);
  }
  const p = sec.props || [];
  const appleTv = /^AppleTV/.test(p[1]?.trim() || '');
  const boot = Number((sec.boot?.[0] || '').match(/sec = (\d+)/)?.[1]);
  const disks = (sec.storage || []).map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 6)
    .map((c) => ({ mount: c[c.length - 1], total: Number(c[1]) * 1024, used: Number(c[2]) * 1024 }));
  return {
    id, kind: 'ssh', serial: p[1]?.trim(), name: p[0]?.trim(), model: p[1]?.trim(), os: `iOS ${p[2]?.trim()}`, build: p[3]?.trim(),
    uptime: boot ? Date.now() / 1000 - boot : null,
    load: (sec.boot?.[1] || '').replace(/[{}]/g, '').trim().split(/\s+/).slice(0, 3).map(Number),
    disks,
    memory: { total: Number(sec.memory?.[0]) || null },
    addresses: (sec.net || []).map((l) => l.match(/inet ([\d.]+)/)?.[1]).filter(Boolean),
    ...(appleTv ? { ui: Number(sec.ui?.[0]) > 0 } : {}),
    battery: battery(sec.battery),
    route: dev.ssh.join(' → '),
  };
}

// iOS battery from ioreg's IOPMPowerSource (capacities in mAh; temperature in hundredths of a °C).
function battery(lines = []) {
  const v = {};
  for (const l of lines) {
    const m = l.match(/"(\w+)" = (\S+)/);
    if (m) v[m[1]] = m[2] === 'Yes' ? true : m[2] === 'No' ? false : Number(m[2]);
  }
  if (!v.MaxCapacity) return undefined;
  return {
    level: Math.round((v.CurrentCapacity / v.MaxCapacity) * 100),
    charging: Boolean(v.IsCharging), plugged: Boolean(v.ExternalConnected), full: Boolean(v.FullyCharged),
    temperature: Number.isFinite(v.Temperature) ? v.Temperature / 100 : null,
    cycles: v.CycleCount ?? null,
    health: v.DesignCapacity ? Math.round(((v.AppleRawMaxCapacity || v.MaxCapacity) / v.DesignCapacity) * 100) : null,
  };
}

async function sshShell(id, req) {
  const dev = needSsh(id);
  const { command } = await readJson(req, 16384);
  if (!command || typeof command !== 'string') throw new HttpError(400, 'command missing');
  const started = Date.now();
  const r = await sshExec(dev, `${command} 2>&1`, 120000);
  return { ok: r.ok, output: r.out + (r.ok ? '' : r.err), code: r.code, ms: Date.now() - started };
}

const SSH_ACTIONS = {
  // The Apple TV's main menu (and every app in it) is AppleTV.app; launchd starts it again.
  'restart-ui': 'killall -9 AppleTV',
  // An iPhone's home screen (SpringBoard); launchd starts it again.
  respring: 'killall -9 SpringBoard',
  reboot: 'reboot',
};

// Remote control buttons (mkd-remote from the MKD Device Agent package).  'control'
// opens or closes Control Center (the remote's Play/Pause hold; ccctl from the
// Control Center tweak, ~/atv-controlcenter).
const REMOTE_BUTTONS = new Set(['up', 'down', 'left', 'right', 'select', 'menu', 'play', 'home', 'control']);
async function sshRemote(id, button) {
  const dev = needSsh(id);
  if (!REMOTE_BUTTONS.has(button)) throw new HttpError(400, 'unknown button');
  const r = await sshExec(dev, button === 'control' ? '/usr/bin/ccctl toggle' : `/usr/bin/mkd-remote ${button}`, 15000);
  if (!r.ok) throw new HttpError(500, r.err.trim() || 'button failed (is the MKD Device Agent installed?)');
  return { ok: true };
}

async function sshAction(id, name) {
  const dev = needSsh(id);
  if (!SSH_ACTIONS[name]) throw new HttpError(400, 'unknown action');
  const r = await sshExec(dev, SSH_ACTIONS[name], 20000);
  if (!r.ok && name !== 'reboot') throw new HttpError(500, r.err.trim() || `${name} failed`);
  return { ok: true };
}

// Installed Debian packages, and the apps (appliances) in the main menu.
async function sshApps(id, all) {
  const dev = needSsh(id);
  const r = await sshExec(dev, "dpkg-query -W -f='${Package}|${Version}|${Name}|${Essential}|${Priority}|${Section}\\n'\necho @@apps\nls /Applications", 30000);
  if (!r.ok) throw new HttpError(500, r.err.trim() || 'dpkg failed');
  const [pkgs, appsPart = ''] = r.out.split('@@apps\n');
  const list = pkgs.split('\n').filter((l) => l.includes('|')).map((l) => {
    const [pkg, version, name, essential, priority, section] = l.split('|');
    // Base system and the jailbreak's plumbing: removing these breaks things, so they're hidden by default.
    const system = essential === 'yes' || ['required', 'important'].includes(priority) || /^(gsc\.|cy\+)/.test(pkg)
      || /^(Packaging|Development|System|Repositories|Data_Storage|Networking|Security|Terminal_Support|Text_Editors|Archiving|Administration|Libraries|Scripting)$/.test(section);
    return { package: pkg, version, name: name || '', section, system, kind: 'deb' };
  });
  const appliances = appsPart.split('\n').map((l) => l.trim()).filter((l) => /\.(frappliance|app)$/.test(l))
    .map((a) => ({ package: a, version: '', name: a.replace(/\.(frappliance|app)$/, ''), system: !/\.frappliance$/.test(a), kind: 'app', section: 'Main menu' }));
  return [...appliances, ...list].filter((a) => all || !a.system).sort((a, b) => (a.kind === b.kind ? a.package.localeCompare(b.package) : a.kind === 'app' ? -1 : 1));
}

async function sshAppAction(id, pkg, name) {
  const dev = needSsh(id);
  if (!PACKAGE.test(pkg) || name !== 'uninstall') throw new HttpError(400, 'not supported on this device');
  const r = await sshExec(dev, `dpkg -r ${pkg} 2>&1`, 120000);
  if (!r.ok) throw new HttpError(500, r.out.trim().split('\n').pop() || 'uninstall failed');
  return { ok: true, output: r.out.trim() };
}

// Streams a request body to a command's stdin on the device.
function sshPipeIn(dev, remote, req) {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = sshArgv(dev, remote);
    const child = spawn(cmd, args, { env: childEnv() });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.stdin.on('error', () => {});
    req.pipe(child.stdin);
    // An aborted upload never ends stdin: stop ssh instead of leaving it waiting.
    req.on('error', (err) => { child.kill(); reject(err); });
    req.on('aborted', () => child.kill());
    child.on('close', (code) => resolve({ ok: code === 0, output: out }));
  });
}

async function sshInstall(req, id, name) {
  const dev = needSsh(id);
  if (!/\.deb$/i.test(name || '')) throw new HttpError(400, 'only .deb packages');
  const r = await sshPipeIn(dev, 'cat > /tmp/mkd-install.deb && dpkg -i /tmp/mkd-install.deb 2>&1; s=$?; rm -f /tmp/mkd-install.deb; exit $s', req);
  if (!r.ok) throw new HttpError(500, r.output.trim().split('\n').pop() || 'install failed');
  return { ok: true, output: r.output.trim() };
}

async function sshFiles(id, dir) {
  const dev = needSsh(id);
  dir = checkPath(dir || '/var/mobile');
  const r = await sshExec(dev, `cd ${quote(dir)} && for f in * .[!.]*; do [ -e "$f" ] && stat -c '%F|%s|%Y|%n' "$f"; done; true`, 20000);
  if (/No such file|Not a directory|Permission denied|can't cd/.test(r.out + r.err)) throw new HttpError(404, (r.err || r.out).trim());
  const entries = r.out.split('\n').filter((l) => l.split('|').length >= 4).map((line) => {
    const [type, size, mtime, ...rest] = line.split('|');
    return { name: rest.join('|'), dir: type === 'directory', link: type.includes('link'), size: Number(size), modified: Number(mtime) * 1000 };
  });
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  return { path: dir, entries };
}

async function sshDownload(id, file, res) {
  const dev = needSsh(id);
  file = checkPath(file);
  const [cmd, ...args] = sshArgv(dev, `cat ${quote(file)}`);
  const child = spawn(cmd, args, { env: childEnv() });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(file))}`,
    'X-Content-Type-Options': 'nosniff',
  });
  child.stdout.pipe(res);
  res.on('close', () => child.kill());
}

async function sshUpload(req, id, dir, name) {
  const dev = needSsh(id);
  dir = checkPath(dir);
  if (!name || name.includes('/')) throw new HttpError(400, 'invalid name');
  const r = await sshPipeIn(dev, `cat > ${quote(path.posix.join(dir, name))}`, req);
  if (!r.ok) throw new HttpError(500, r.output.trim() || 'upload failed');
  return { ok: true };
}

async function sshRemove(id, req) {
  const dev = needSsh(id);
  const { path: p } = await readJson(req);
  const target = checkPath(p);
  if (target.split('/').filter(Boolean).length < 2) throw new HttpError(400, 'refusing to delete a top-level folder');
  const r = await sshExec(dev, `rm -rf ${quote(target)}`);
  if (!r.ok) throw new HttpError(500, r.err.trim() || 'delete failed');
  return { ok: true };
}

async function sshMkdir(id, req) {
  const dev = needSsh(id);
  const { path: p } = await readJson(req);
  const r = await sshExec(dev, `mkdir -p ${quote(checkPath(p))}`);
  if (!r.ok) throw new HttpError(500, r.err.trim() || 'mkdir failed');
  return { ok: true };
}

// The interactive shell for the device terminal (server/terminal.js).
async function terminalCommand(id) {
  const dev = sshDevice(id);
  if (dev) return sshArgv(dev, null, true);
  return [ADB, '-s', await transport(id), 'shell'];
}

// ---------- uvc devices (screen over USB video) ----------
const uvcDevice = (id) => config().find((c) => c.kind === 'uvc' && c.id === id);

// The /dev/video* node whose name matches, preferring the one that streams (the other is metadata).
function videoNode(dev) {
  let nodes = [];
  try { nodes = fs.readdirSync('/sys/class/video4linux'); } catch {}
  const matches = nodes.filter((n) => {
    try { return fs.readFileSync(`/sys/class/video4linux/${n}/name`, 'utf8').trim() === dev.video; } catch { return false; }
  }).sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
  return matches.length ? `/dev/${matches[0]}` : null;
}

// The screen over USB video; with "companion": true, also input, apps and files over Wi-Fi
// through vitacompanion (server/vita.js).
async function uvcListEntry(dev) {
  const node = videoNode(dev);
  let readable = false;
  if (node) { try { fs.accessSync(node, fs.constants.R_OK); readable = true; } catch {} }
  const wifi = dev.companion ? await vita.address(dev).catch(() => null) : null;
  const screen = Boolean(node && readable);
  return {
    id: dev.id, kind: 'uvc', name: dev.name || dev.id, image: dev.image || null, model: dev.model || '',
    online: screen || Boolean(wifi), via: screen ? 'usb' : wifi ? 'wifi' : null, node, address: wifi,
    error: node && !readable ? `no permission for ${node} (the dashboard's user needs the video group)` : undefined,
    features: [...(screen ? ['screen'] : []), ...(wifi ? ['controls', 'apps', 'files'] : [])],
    companion: Boolean(dev.companion),
  };
}

function needUvc(id) {
  const dev = uvcDevice(id);
  if (!dev) throw new HttpError(404, 'no such device');
  const node = videoNode(dev);
  if (!node) throw new HttpError(409, 'device is not connected (is its USB video plugin running?)');
  return { dev, node };
}

const uvcInput = (dev, node) => ['-f', 'v4l2', '-input_format', dev.format || 'nv12', '-video_size', dev.size || '960x544', '-i', node];

async function uvcStatus(id) {
  const dev = uvcDevice(id);
  if (!dev) throw new HttpError(404, 'no such device');
  const node = videoNode(dev);
  const wifi = dev.companion ? await vita.address(dev).catch(() => null) : null;
  if (!node && !wifi) throw new HttpError(409, 'device is not connected');
  return { id, kind: 'uvc', node, address: wifi, size: dev.size || '960x544', format: dev.format || 'nv12', model: dev.model || '' };
}

async function uvcScreenshot(id, res) {
  const { dev, node } = needUvc(id);
  const ff = spawn(FFMPEG, ['-loglevel', 'error', ...uvcInput(dev, node), '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1'], { env: childEnv() });
  const chunks = [];
  let err = '';
  ff.stdout.on('data', (c) => chunks.push(c));
  ff.stderr.on('data', (c) => { err += c; });
  await new Promise((resolve) => ff.on('close', resolve));
  const jpeg = Buffer.concat(chunks);
  if (!jpeg.length) throw new HttpError(500, err.trim().split('\n').pop() || 'capture failed (is another viewer using it?)');
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store' });
  res.end(jpeg);
}

// A video device has one reader at a time: a second viewer gets an error until the first leaves.
async function uvcStream(id, req, res) {
  const { dev, node } = needUvc(id);
  const ff = spawn(FFMPEG, ['-loglevel', 'error', ...uvcInput(dev, node), '-vf', 'format=yuvj420p', '-r', '24', '-q:v', '5', '-f', 'mpjpeg', 'pipe:1'], { env: childEnv() });
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=ffmpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  ff.stdout.pipe(res);
  ff.stderr.on('data', (d) => console.error(`uvc stream: ${String(d).trim()}`));
  req.on('close', () => ff.kill());
}

const noUvc = async () => { throw new HttpError(501, 'this device only shares its screen'); };
const companion = (id) => {
  const dev = uvcDevice(id);
  if (!dev?.companion) throw new HttpError(501, 'this device only shares its screen');
  return dev;
};

// ---------- playstation (discovery on the LAN) ----------
const psDevice = (id) => config().find((c) => c.kind === 'playstation' && c.id === id);

async function psListEntry(dev) {
  const found = await playstation.probe(dev);
  return {
    id: dev.id, kind: 'playstation', name: dev.name || dev.id, image: dev.image || null, model: dev.model || '',
    online: Boolean(found), via: found ? 'wifi' : null, address: found?.address || dev.address || null,
    awake: found ? found.state === 'on' : undefined, paired: Boolean(playstation.credential(dev)),
    // A paired console that's on gets a Screen tab with a controller (a Remote Play session).
    features: playstation.credential(dev) ? ['wake', ...(found?.state === 'on' && dev.rpKey ? ['screen', 'controls'] : [])] : [],
  };
}

async function psStatus(id) {
  const dev = psDevice(id);
  if (!dev) throw new HttpError(404, 'no such device');
  const found = await playstation.probe(dev);
  if (!found) throw new HttpError(409, 'not answering (off, or not on the network)');
  return { id, kind: 'playstation', model: dev.model || found.type, awake: found.state === 'on', paired: Boolean(playstation.credential(dev)), remotePlay: playstation.sessionState(id), ...found };
}

async function psAction(id, name) {
  const dev = psDevice(id);
  const fn = { wake: playstation.wake, rest: playstation.standby }[name];
  if (!fn) throw new HttpError(501, 'only wake and rest are supported');
  try { return await fn(dev); } catch (e) { throw new HttpError(409, e.message); }
}

// Remote Play pairing: { pin, accountId } or { pin, redirectUrl } (the page PSN sign-in ends on).
// Saves the console's RegistKey and RP-Key in devices.json, which turns on Wake.
async function psPair(id, req) {
  const dev = psDevice(id);
  if (!dev) throw new HttpError(404, 'no such device');
  const { pin, accountId: given, redirectUrl } = await readJson(req);
  let accountId = String(given || '').trim();
  let onlineId = '';
  try {
    if (!accountId && redirectUrl) ({ accountId, onlineId } = await playstation.psnAccount(String(redirectUrl).trim()));
    if (!accountId) throw new Error('give the PSN account id, or sign in to PSN');
    const info = await playstation.register(dev, { accountId, pin: String(pin || '').replace(/\D/g, '') });
    const all = config();
    const entry = all.find((c) => c.kind === 'playstation' && c.id === id);
    Object.assign(entry, {
      registKey: info['PS4-RegistKey'], rpKey: info['RP-Key'], accountId,
      ...(onlineId && { psnOnlineId: onlineId }), pairedAt: new Date().toISOString(),
    });
    if (info['PS4-Mac'] && !entry.hostId) entry.hostId = info['PS4-Mac'];
    const tmp = `${CONFIG}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, CONFIG);
    return { ok: true, nickname: info['PS4-Nickname'] || '', onlineId };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(409, e.message);
  }
}

// Remote Play: the controller and the screen (server/playstation.js runs the session).
const psCall = (fn) => async (id, ...rest) => {
  const dev = psDevice(id);
  if (!dev) throw new HttpError(404, 'no such device');
  try { return await fn(dev, ...rest); } catch (e) { throw e instanceof HttpError ? e : new HttpError(409, e.message); }
};
const psButton = psCall(playstation.button);
const psStick = psCall(playstation.stick);
const psStream = psCall((dev, req, res) => playstation.stream(dev, req, res));
const psScreenshot = psCall(async (dev, res) => {
  const jpeg = await playstation.screenshot(dev);
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store' });
  res.end(jpeg);
});

const noPs = async () => { throw new HttpError(501, 'this device only reports its status'); };

// ---------- dispatch by kind (devices.json), adb by default ----------
const by = (sshFn, adbFn, uvcFn = noUvc, psFn = noPs) => (id, ...rest) => (sshDevice(id) ? sshFn(id, ...rest) : uvcDevice(id) ? uvcFn(id, ...rest) : psDevice(id) ? psFn(id, ...rest) : adbFn(id, ...rest));
const byReq = (sshFn, adbFn) => (req, id, ...rest) => (sshDevice(id) ? sshFn(req, id, ...rest) : uvcDevice(id) ? noUvc() : psDevice(id) ? noPs() : adbFn(req, id, ...rest));
// Apple TV screen: mkd-screen (MKD Device Agent) renders the display into a JPEG, or a stream of them.
async function sshScreenshot(id, res) {
  const dev = needSsh(id);
  const [cmd, ...args] = sshArgv(dev, '/usr/bin/mkd-screen -w 1280 -q 0.8');
  const child = spawn(cmd, args, { env: childEnv() });
  const chunks = [];
  child.stdout.on('data', (c) => chunks.push(c));
  await new Promise((resolve) => child.on('close', resolve));
  const jpeg = Buffer.concat(chunks);
  if (!jpeg.length) throw new HttpError(501, 'no screen capture: install the MKD Device Agent package on the device');
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store' });
  res.end(jpeg);
}

// About two frames a second: the A5 re-renders the whole 1080p display for each one, so every
// capture costs the Apple TV a lot of its single core. One mkd-screen per device, shared by all
// viewers; it stops a few seconds after the last one leaves.
// Browsers don't always close a removed <img>'s MJPEG request (Chrome keeps them open), which
// used to leave one capture running per tab switch. So a new stream from the same browser
// (address + user agent) ends that browser's older ones for the device.
const BOUNDARY = Buffer.from('--ffmpeg\r\n');
const captures = new Map();  // device id -> { child, viewers: Map<res, who>, buf, last, stopTimer }

function viewerKey(req) {
  const addr = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  return `${addr}|${req.headers['user-agent'] || ''}`;
}

function startCapture(id, dev) {
  const [cmd, ...args] = sshArgv(dev, '/usr/bin/mkd-screen -w 960 -q 0.6 -r 4');
  const cap = { child: spawn(cmd, args, { env: childEnv() }), viewers: new Map(), buf: Buffer.alloc(0), last: null, stopTimer: null };
  // Hand out whole parts only, so a viewer that joins mid-stream starts on a frame boundary.
  cap.child.stdout.on('data', (chunk) => {
    cap.buf = Buffer.concat([cap.buf, chunk]);
    for (;;) {
      const start = cap.buf.indexOf(BOUNDARY);
      const next = start < 0 ? -1 : cap.buf.indexOf(BOUNDARY, start + BOUNDARY.length);
      if (next < 0) break;
      const part = cap.buf.subarray(start, next);
      cap.buf = cap.buf.subarray(next);
      cap.last = Buffer.from(part);
      for (const res of cap.viewers.keys()) {
        if (res.writableLength > 4 * 1024 * 1024) continue;  // a viewer that isn't reading: skip frames
        res.write(part);
      }
    }
  });
  cap.child.on('error', () => {});
  // Closing ssh makes mkd-screen's next write fail (SIGPIPE) on the Apple TV, which ends it.
  cap.child.on('close', () => {
    if (captures.get(id) === cap) captures.delete(id);
    clearTimeout(cap.stopTimer);
    for (const res of cap.viewers.keys()) res.end();
    cap.viewers.clear();
  });
  captures.set(id, cap);
  return cap;
}

async function sshStream(id, req, res) {
  const dev = needSsh(id);
  const who = viewerKey(req);
  let cap = captures.get(id);
  if (!cap) cap = startCapture(id, dev);
  clearTimeout(cap.stopTimer);
  for (const [old, oldWho] of cap.viewers) if (oldWho === who) { cap.viewers.delete(old); old.end(); }
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=ffmpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  if (cap.last) res.write(cap.last);  // the latest frame at once
  cap.viewers.set(res, who);
  res.on('close', () => {
    cap.viewers.delete(res);
    if (!cap.viewers.size && captures.get(id) === cap) {
      clearTimeout(cap.stopTimer);
      cap.stopTimer = setTimeout(() => { if (!cap.viewers.size) cap.child.kill(); }, 5000);
    }
  });
}

// Saved devices straight from devices.json: what the Devices page shows at once.
function saved() {
  return config().filter((c) => c.id || c.serial).map((c) => ({
    id: c.id || c.serial, kind: c.kind || 'adb', name: c.name || c.id || c.serial, image: c.image || null,
    model: c.model || '', web: c.web || null,
  }));
}

// A device with its own web dashboard (the camera) counts as online while that answers.
async function withWeb(entry) {
  const c = config().find((x) => (x.id || x.serial) === entry.id);
  if (!c?.web) return entry;
  const up = await require('./camera').reachable();
  return { ...entry, web: c.web, webUp: up, online: entry.online || up, via: entry.online ? entry.via : up ? 'web' : null };
}

// One device's live summary (each card on the Devices page loads its own).
async function summary(id) {
  if (sshDevice(id)) return sshListEntry(sshDevice(id));
  if (uvcDevice(id)) return uvcListEntry(uvcDevice(id));  // async
  if (psDevice(id)) return psListEntry(psDevice(id));
  const found = (await list()).find((d) => d.id === id);
  if (!found) throw new HttpError(404, 'no such device');
  return withWeb(found);
}

async function listAll() {
  const [adbDevices, sshDevices] = await Promise.all([
    list().catch(() => []),
    Promise.all(config().filter((c) => c.kind === 'ssh').map(sshListEntry)),
  ]);
  const [uvcDevices, psDevices] = await Promise.all([
    Promise.all(config().filter((c) => c.kind === 'uvc').map(uvcListEntry)),
    Promise.all(config().filter((c) => c.kind === 'playstation').map(psListEntry)),
  ]);
  return (await Promise.all([...adbDevices, ...sshDevices, ...uvcDevices, ...psDevices].map(withWeb))).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

module.exports = {
  ssh: { needSsh, sshExec, sshPipeIn, quote },  // for server/pocketserver.js
  list: listAll,
  saved,
  summary,
  remote: async (id, button) => (sshDevice(id) ? sshRemote(id, button) : uvcDevice(id) ? vita.button(companion(id), button) : psDevice(id) ? psButton(id, button) : Promise.reject(new HttpError(501, 'no remote for this device'))),
  touch: async (id, req) => { const { x, y } = await readJson(req); return vita.tap(companion(id), Number(x), Number(y)); },
  stick: async (id, req) => { const { stick: which, x, y, ms } = await readJson(req); return psDevice(id) ? psStick(id, which, x, y, ms) : vita.stick(companion(id), which, x, y, ms); },
  appIcon: async (id, titleId, res) => vita.icon(companion(id), titleId, res),
  transport,
  terminalCommand,
  psPair,
  psnLoginUrl: playstation.psnLoginUrl,
  status: by(sshStatus, status, uvcStatus, psStatus),
  shell: by(sshShell, shell),
  action: by(sshAction, action, (id, name) => vita.action(companion(id), name), psAction),
  apps: by(sshApps, apps, (id) => vita.apps(companion(id))),
  appAction: by(sshAppAction, appAction, (id, pkg, name) => vita.appAction(companion(id), pkg, name)),
  install: (req, id, name) => (uvcDevice(id) ? vita.install(companion(id), req, name) : byReq(sshInstall, install)(req, id, name)),
  files: by(sshFiles, files, (id, dir) => vita.files(companion(id), dir)),
  download: by(sshDownload, download, (id, file, res) => vita.download(companion(id), file, res)),
  upload: (req, id, dir, name) => (uvcDevice(id) ? vita.upload(companion(id), req, dir, name) : byReq(sshUpload, upload)(req, id, dir, name)),
  remove: by(sshRemove, remove, async (id, req) => vita.remove(companion(id), (await readJson(req)).path)),
  mkdir: by(sshMkdir, mkdir, async (id, req) => vita.mkdir(companion(id), (await readJson(req)).path)),
  screenshot: by(sshScreenshot, screenshot, uvcScreenshot, psScreenshot),
  stream: by(sshStream, stream, uvcStream, psStream),
};
