// PS Vita over Wi-Fi through vitacompanion (https://github.com/devnoname120/vitacompanion):
// FTP on port 1337 for files, and a command port (1338) for input, launching/quitting apps,
// promoting (installing) extracted apps, reboot and screen on/off. Used by server/devices.js for
// devices with "companion": true; the screen itself comes over USB video (uvc).
//
// The Vita's address is "address" in devices.json, or found by looking for port 1338 on the LAN.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { HttpError, childEnv, runMerged } = require('./http');

const FTP_PORT = 1337;
const CMD_PORT = 1338;
const CURL = process.env.CURL || 'curl';

// ---------- finding the Vita ----------
const found = new Map();  // device id -> { address, at }
let scanning = null;

function portOpen(host, port, timeout = 400) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.on('connect', () => done(true));
    s.on('timeout', () => done(false));
    s.on('error', () => done(false));
  });
}

// Every address on this machine's /24 LANs (skips Docker bridges and Tailscale).
function lanHosts() {
  const hosts = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|tailscale|lo)/.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || !/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(a.address)) continue;
      const prefix = a.address.split('.').slice(0, 3).join('.');
      for (let i = 1; i < 255; i++) if (`${prefix}.${i}` !== a.address) hosts.push(`${prefix}.${i}`);
    }
  }
  return [...new Set(hosts)];
}

async function scan() {
  const hosts = lanHosts();
  const hits = [];
  // 64 at a time keeps it to a few seconds for a /24 without flooding anything.
  for (let i = 0; i < hosts.length; i += 64) {
    const batch = hosts.slice(i, i + 64);
    const open = await Promise.all(batch.map((h) => portOpen(h, CMD_PORT)));
    batch.forEach((h, k) => { if (open[k]) hits.push(h); });
  }
  for (const h of hits) {
    const reply = await command(h, 'version').catch(() => '');
    if (/companion|vita/i.test(reply)) return h;
  }
  return hits[0] || null;
}

// The Vita's address, or null when it can't be reached right now.
async function address(dev) {
  if (dev.address) return (await portOpen(dev.address, CMD_PORT, 1500)) ? dev.address : null;
  const known = found.get(dev.id);
  if (known && (await portOpen(known.address, CMD_PORT, 1500))) return known.address;
  if (known && Date.now() - known.at < 60000) return null;  // don't rescan more than once a minute
  scanning ||= scan().finally(() => { scanning = null; });
  const hit = await scanning;
  found.set(dev.id, { address: hit, at: Date.now() });
  return hit;
}

async function need(dev) {
  const ip = await address(dev);
  if (!ip) throw new HttpError(409, 'the Vita is not reachable over Wi-Fi (is vitacompanion installed and the Vita awake?)');
  return ip;
}

// ---------- command port ----------
function command(host, cmd, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: CMD_PORT });
    let out = '';
    const timer = setTimeout(() => { s.destroy(); resolve(out); }, timeout);
    s.on('connect', () => s.write(`${cmd}\n`));
    s.on('data', (d) => {
      out += d;
      // One command, one answer: stop once a full line arrived and nothing more follows quickly.
      clearTimeout(timer);
      setTimeout(() => s.end(), 300);
    });
    s.on('close', () => { clearTimeout(timer); resolve(out); });
    s.on('error', (e) => { clearTimeout(timer); reject(new HttpError(502, `vitacompanion: ${e.message}`)); });
  });
}

const BUTTONS = new Set(['select', 'start', 'up', 'right', 'down', 'left', 'l', 'r', 'triangle', 'circle', 'cross', 'square', 'ps']);

async function button(dev, name) {
  if (!BUTTONS.has(name)) throw new HttpError(400, 'unknown button');
  const ip = await need(dev);
  await command(ip, `press ${name}; wait 90ms; release ${name}`);
  return { ok: true };
}

// A stick nudge: x, y in -1..1, held for a moment then centred.
async function stick(dev, which, x, y, ms = 250) {
  if (!['left-stick', 'right-stick'].includes(which)) throw new HttpError(400, 'unknown stick');
  const v = (n) => Math.max(0, Math.min(255, Math.round(128 + Number(n) * 127)));
  const ip = await need(dev);
  await command(ip, `press ${which} ${v(x)} ${v(y)}; wait ${Math.min(2000, Math.max(30, ms))}ms; release ${which}`);
  return { ok: true };
}

// A tap on the front touchscreen; x, y in 0..1 of the screen (touch space is 1920x1088).
async function tap(dev, x, y) {
  const ip = await need(dev);
  const tx = Math.round(Math.max(0, Math.min(1, x)) * 1919);
  const ty = Math.round(Math.max(0, Math.min(1, y)) * 1087);
  await command(ip, `press front-touch 0 ${tx} ${ty}; wait 80ms; release front-touch 0`);
  return { ok: true };
}

const ACTIONS = { reboot: 'reboot', 'screen-on': 'screen on', 'screen-off': 'screen off', 'quit-all': 'quit all' };

async function action(dev, name) {
  if (!ACTIONS[name]) throw new HttpError(400, 'unknown action');
  const ip = await need(dev);
  const out = await command(ip, ACTIONS[name], name === 'reboot' ? 3000 : 8000);
  return { ok: true, output: out.trim() };
}

// ---------- FTP (through curl) ----------
const ftpUrl = (ip, p) => `ftp://${ip}:${FTP_PORT}/${p.startsWith('/') ? p : `/${p}`}`;
// Title IDs: PCSE00082, VHBB00001, and homebrew ones like VITASHELL.
const TITLE_ID = /^[A-Z0-9]{9}$/;

// Paths are shown as /ux0:/data/...; vitacompanion takes them with a leading slash too.
function vitaPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0') || p.includes('..')) throw new HttpError(400, 'invalid path');
  return p.replace(/\/+/g, '/');
}

// vitacompanion's FTP server hangs when it gets many connections close together (all its
// client slots stay busy and new connections never get a greeting), so the dashboard talks to it
// one connection at a time and fetches batches over a single connection.
let ftpQueue = Promise.resolve();
function serial(fn) {
  const p = ftpQueue.then(fn, fn);
  ftpQueue = p.catch(() => {});
  return p;
}

const curl = (args, opts) => serial(() => curlNow(args, opts));
function curlNow(args, { input, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(CURL, ['-sS', '--ftp-method', 'nocwd', '--connect-timeout', '5', ...args], { env: childEnv() });
    const out = [];
    let err = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => { err += c; });
    if (input) input.pipe(child.stdin); else child.stdin.end();
    child.stdin.on('error', () => {});
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out: Buffer.concat(out), err: err.trim() }); });
  });
}

// MLSD listing ("type=dir;size=…;modify=…; name"), falling back to a Unix-style LIST.
function parseListing(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const mlsd = line.match(/^([^ ]*;) (.+)$/);
    if (mlsd && /type=/i.test(mlsd[1])) {
      const facts = Object.fromEntries(mlsd[1].split(';').filter(Boolean).map((f) => f.split('=')).map(([k, v]) => [k.toLowerCase(), v]));
      if (facts.type === 'cdir' || facts.type === 'pdir') continue;
      const m = facts.modify?.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/);
      entries.push({
        name: mlsd[2], dir: facts.type === 'dir', size: Number(facts.size) || 0,
        modified: m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : null,
      });
      continue;
    }
    const unix = line.match(/^([dl-])[rwx-]{9}\s+\S+\s+\S+\s+\S+\s+(\d+)\s+(\w{3}\s+\d+\s+[\d:]+)\s+(.+)$/);
    if (unix) entries.push({ name: unix[4], dir: unix[1] === 'd', size: Number(unix[2]), modified: Date.parse(`${unix[3]} ${new Date().getFullYear()}`) || null });
  }
  return entries.filter((e) => e.name !== '.' && e.name !== '..')
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

async function files(dev, dir) {
  const ip = await need(dev);
  dir = vitaPath(dir || '/ux0:/');
  if (!dir.endsWith('/')) dir += '/';
  let r = await curl(['-X', 'MLSD', ftpUrl(ip, dir)]);
  if (!r.ok || !r.out.length) r = await curl([ftpUrl(ip, dir)]);
  if (!r.ok) throw new HttpError(404, r.err || 'listing failed');
  return { path: dir.replace(/\/$/, '') || '/', entries: parseListing(r.out.toString('utf8')) };
}

async function download(dev, file, res) {
  const ip = await need(dev);
  file = vitaPath(file);
  await serial(() => new Promise((resolve) => {
    const child = spawn(CURL, ['-sS', '--ftp-method', 'nocwd', '--connect-timeout', '5', ftpUrl(ip, file)], { env: childEnv() });
    child.on('close', resolve);
    sendDownload(child, file, res);
  }));
}

function sendDownload(child, file, res) {
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(file))}`,
    'X-Content-Type-Options': 'nosniff',
  });
  child.stdout.pipe(res);
  res.on('close', () => child.kill());
}

// MKD for every parent folder first ("*" makes curl ignore ones that exist): curl can't create
// folders itself in the no-CWD mode the Vita's paths need.
function makeDirs(p) {
  const parts = p.split('/').filter(Boolean).slice(0, -1);
  return parts.slice(1).flatMap((_, i) => ['-Q', `*MKD /${parts.slice(0, i + 2).join('/')}`]);
}

async function upload(dev, req, dir, name) {
  const ip = await need(dev);
  if (!name || name.includes('/')) throw new HttpError(400, 'invalid name');
  const target = `${vitaPath(dir).replace(/\/$/, '')}/${name}`;
  const r = await curl([...makeDirs(target), '-T', '-', ftpUrl(ip, target)], { input: req, timeout: 30 * 60000 });
  if (!r.ok) throw new HttpError(500, r.err || 'upload failed');
  return { ok: true };
}

async function removePath(ip, p, dir) {
  if (dir) {
    const r = await curl(['-X', 'MLSD', ftpUrl(ip, `${p}/`)]);
    for (const e of parseListing(r.out.toString('utf8'))) await removePath(ip, `${p}/${e.name}`, e.dir);
  }
  const r = await curl(['-Q', `${dir ? 'RMD' : 'DELE'} ${p}`, ftpUrl(ip, '/')]);
  if (!r.ok) throw new HttpError(500, r.err || 'delete failed');
}

async function remove(dev, p) {
  const ip = await need(dev);
  p = vitaPath(p).replace(/\/$/, '');
  if (p.split('/').filter(Boolean).length < 2) throw new HttpError(400, 'refusing to delete a whole storage device');
  const parent = await files(dev, path.posix.dirname(p));
  const entry = parent.entries.find((e) => e.name === path.posix.basename(p));
  await removePath(ip, p, Boolean(entry?.dir));
  return { ok: true };
}

async function mkdir(dev, p) {
  const ip = await need(dev);
  const r = await curl(['-Q', `MKD ${vitaPath(p)}`, ftpUrl(ip, '/')]);
  if (!r.ok) throw new HttpError(500, r.err || 'mkdir failed');
  return { ok: true };
}

// ---------- apps ----------
// Title and version from an app's sce_sys/param.sfo (PSF format).
function parseSfo(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46535000) return {};
  const keyTable = buf.readUInt32LE(8);
  const dataTable = buf.readUInt32LE(12);
  const count = buf.readUInt32LE(16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const e = 20 + i * 16;
    const keyOff = buf.readUInt16LE(e);
    const fmt = buf.readUInt16LE(e + 2);
    const len = buf.readUInt32LE(e + 4);
    const dataOff = buf.readUInt32LE(e + 12);
    const key = buf.toString('utf8', keyTable + keyOff, buf.indexOf(0, keyTable + keyOff));
    const at = dataTable + dataOff;
    out[key] = fmt === 0x0404 ? buf.readUInt32LE(at) : buf.toString('utf8', at, at + len).replace(/\0+$/, '');
  }
  return out;
}

const sfoCache = new Map();
async function apps(dev) {
  const ip = await need(dev);
  const list = await files(dev, '/ux0:/app/');
  const ids = list.entries.filter((e) => e.dir && TITLE_ID.test(e.name)).map((e) => e.name);
  await fetchAppFiles(ip, ids.filter((id) => !sfoCache.has(id)));
  const out = [];
  for (const id of ids) {
    const sfo = sfoCache.get(id) || {};
    out.push({
      package: id, name: sfo.STITLE || sfo.TITLE || id, version: sfo.APP_VER || '', kind: 'vita',
      system: false, section: sfo.CATEGORY === 'gd' ? 'Game' : 'App',
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// param.sfo and icon0.png of each new app over one FTP connection (curl reuses it for every URL
// on the same host), so the apps grid doesn't open a connection per app.
async function fetchAppFiles(ip, ids) {
  if (!ids.length) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mkd-vita-apps-'));
  fs.mkdirSync(ICONS, { recursive: true });
  try {
    const args = ids.flatMap((id) => [
      '-o', path.join(tmp, `${id}.sfo`), ftpUrl(ip, `/ux0:/app/${id}/sce_sys/param.sfo`),
      ...(fs.existsSync(path.join(ICONS, `${id}.png`)) ? [] : ['-o', path.join(ICONS, `${id}.png`), ftpUrl(ip, `/ux0:/app/${id}/sce_sys/icon0.png`)]),
    ]);
    await curl(args, { timeout: 20000 + ids.length * 2000 });
    for (const id of ids) {
      let buf = null;
      try { buf = fs.readFileSync(path.join(tmp, `${id}.sfo`)); } catch {}
      sfoCache.set(id, buf ? parseSfo(buf) : {});
      const iconFile = path.join(ICONS, `${id}.png`);
      try { if (!fs.statSync(iconFile).size) fs.unlinkSync(iconFile); } catch {}
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// An app's icon (icon0.png), cached on disk so the apps grid loads fast the next time.
const ICONS = path.join(os.tmpdir(), 'mkd-vita-icons');
async function icon(dev, titleId, res) {
  if (!TITLE_ID.test(titleId)) throw new HttpError(400, 'invalid title id');
  const file = path.join(ICONS, `${titleId}.png`);
  if (!fs.existsSync(file)) {
    const ip = await need(dev);
    const r = await curl([ftpUrl(ip, `/ux0:/app/${titleId}/sce_sys/icon0.png`)], { timeout: 15000 });
    if (!r.ok || !r.out.length) throw new HttpError(404, 'no icon');
    fs.mkdirSync(ICONS, { recursive: true });
    fs.writeFileSync(file, r.out);
  }
  const data = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length, 'Cache-Control': 'max-age=86400' });
  res.end(data);
}

async function appAction(dev, titleId, name) {
  if (!TITLE_ID.test(titleId)) throw new HttpError(400, 'invalid title id');
  const ip = await need(dev);
  if (name === 'launch' || name === 'quit') {
    const out = await command(ip, `${name} ${titleId}`);
    if (/error|fail|not found/i.test(out)) throw new HttpError(500, out.trim());
    return { ok: true, output: out.trim() };
  }
  throw new HttpError(400, 'not supported on the Vita');
}

// Installs a .vpk: extracted here, uploaded to ux0:data/mkd-install/<name>, then promoted.
async function install(dev, req, name) {
  if (!/\.vpk$/i.test(name || '')) throw new HttpError(400, 'only .vpk packages');
  const ip = await need(dev);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mkd-vpk-'));
  try {
    const vpk = path.join(work, 'app.vpk');
    await new Promise((resolve, reject) => { const out = fs.createWriteStream(vpk); req.pipe(out); out.on('finish', resolve); out.on('error', reject); req.on('error', reject); });
    const dir = path.join(work, 'app');
    const unzip = await runMerged('python3', ['-I', '-m', 'zipfile', '-e', vpk, dir], { timeout: 10 * 60000 });
    if (!unzip.ok) throw new HttpError(400, 'not a valid .vpk (zip)');
    const stem = path.basename(name, path.extname(name)).replace(/[^\w.-]/g, '_').slice(0, 40);
    const remote = `/ux0:/data/mkd-install/${stem}`;
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const file of walk(dir)) {
      const rel = path.relative(dir, file).split(path.sep).join('/');
      const r = await curl([...makeDirs(`${remote}/${rel}`), '-T', file, ftpUrl(ip, `${remote}/${rel}`)], { timeout: 30 * 60000 });
      if (!r.ok) throw new HttpError(500, `upload of ${rel} failed: ${r.err}`);
    }
    const out = await command(ip, `promote ux0:data/mkd-install/${stem}`, 120000);
    if (/error|fail/i.test(out)) throw new HttpError(500, out.trim());
    return { ok: true, output: out.trim() };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { address, button, stick, tap, action, files, download, upload, remove, mkdir, apps, icon, appAction, install, parseListing, parseSfo };
