// PlayStation consoles on the LAN, found with the discovery probe Remote Play uses: a "SRCH"
// datagram to UDP 987 (PS4) that the console answers even in rest mode, with its state
// ("200 Ok" when on, "620 Server Standby" in rest mode), name, type and firmware.
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORTS = { PS4: 987, PS5: 9302 };
const PROTOCOL = { PS4: '00020020', PS5: '00030030' };

function parse(text) {
  const [first, ...lines] = text.split('\n');
  const fields = {};
  for (const l of lines) {
    const i = l.indexOf(':');
    if (i > 0) fields[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  const code = Number(first.split(' ')[1]);
  return { code, fields };
}

// "14020001" → "14.02"
const firmware = (v) => (/^\d{8}$/.test(v || '') ? `${Number(v.slice(0, 2))}.${v.slice(2, 4)}` : v || '');

// Asks one console (at its address, and by broadcast when it has a host id to match) and resolves with its reply, or null.
function probe(dev, timeout = 1500) {
  const type = dev.console === 'PS5' ? 'PS5' : 'PS4';
  const msg = Buffer.from(`SRCH * HTTP/1.1\ndevice-discovery-protocol-version:${PROTOCOL[type]}\n`);
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearInterval(again); clearTimeout(timer); sock.close(); resolve(v); };
    // The saved address first; with a host id, also the whole LAN in case DHCP moved it.
    const targets = [dev.address, (!dev.address || dev.hostId) && '255.255.255.255'].filter(Boolean);
    const send = () => targets.forEach((t) => sock.send(msg, PORTS[type], t, () => {}));
    sock.on('error', () => finish(null));
    sock.on('message', (buf, rinfo) => {
      const { code, fields } = parse(buf.toString());
      if (dev.hostId && fields['host-id'] && fields['host-id'] !== dev.hostId) return;
      finish({
        address: rinfo.address,
        state: code === 200 ? 'on' : code === 620 ? 'standby' : 'unknown',
        name: fields['host-name'] || '',
        type: fields['host-type'] || type,
        hostId: fields['host-id'] || '',
        firmware: firmware(fields['system-version']),
        runningApp: fields['running-app-name'] || '',
        runningAppId: fields['running-app-titleid'] || '',
      });
    });
    sock.bind(() => { sock.setBroadcast(true); send(); });
    // UDP may drop one: ask again a few times until the timeout.
    const again = setInterval(send, 400);
    const timer = setTimeout(() => finish(null), timeout);
  });
}

// The user credential WAKEUP needs: the "RegistKey" from Remote Play registration (hex, as
// chiaki and pyremoteplay save it) read as a number, or a decimal "credential" saved directly.
function credential(dev) {
  if (dev.credential) return String(dev.credential);
  if (dev.registKey) return BigInt(`0x${String(dev.registKey).replace(/\0+$/, '')}`).toString();
  return null;
}

// Wakes a console from rest mode (it must be registered for Remote Play with this credential).
// The console doesn't answer; the next probe shows it on after about 10–20 seconds.
async function wake(dev) {
  const cred = credential(dev);
  if (!cred) throw new Error('not paired for Remote Play yet (no registKey in devices.json)');
  const type = dev.console === 'PS5' ? 'PS5' : 'PS4';
  const msg = Buffer.from(`WAKEUP * HTTP/1.1\nclient-type:vr\nauth-type:R\nmodel:w\napp-type:r\nuser-credential:${cred}\ndevice-discovery-protocol-version:${PROTOCOL[type]}\n`);
  const sock = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => sock.bind((e) => (e ? reject(e) : resolve())));
  sock.setBroadcast(true);
  const targets = [dev.address, dev.hostId && '255.255.255.255'].filter(Boolean);
  try {
    for (let i = 0; i < 3; i += 1) {
      await Promise.all(targets.map((t) => new Promise((resolve, reject) => sock.send(msg, PORTS[type], t, (e) => (e ? reject(e) : resolve())))));
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally { sock.close(); }
  return { ok: true };
}

// ---------- Remote Play registration ("Add Device" on the console) ----------
// Ported from pyremoteplay (register.py, crypt.py). The PS4 shows an 8-digit PIN under Settings →
// Remote Play Connection Settings → Add Device; while that screen is open it answers "SRC2" on
// UDP 9295 with "RES2", then takes one HTTP-ish POST on TCP 9295 whose body is AES-CFB encrypted
// with a key derived from the PIN. The reply holds the RegistKey (needed for WAKEUP) and RP-Key.
const RP_PORT = 9295;
// The bytes of pyremoteplay's REG_KEY_0_PS4 / REG_KEY_1_PS4 tables that registration uses
// (every 32nd from offset 1 and offset 8), and the HMAC key the IV comes from.
const REG_KEY_0 = Buffer.from('cebcb640080776047b85e85bf3ec9463', 'hex');
const REG_KEY_1 = Buffer.from('5febfef891b04246a625a87a6bcc4958', 'hex');
const HMAC_KEY = Buffer.from('20d66f5904ea7c14e557ffc52e488ac8', 'hex');
const CLIENT_TYPE = 'dabfa2ec873de5839bee8d3f4c0239c4282c07c25c6077a2931afcf0adc0d34f';

// The AES key: the table bytes with the PIN (big-endian) XORed into the last four.
function pinKey(pin) {
  const key = Buffer.from(REG_KEY_0);
  for (let i = 0; i < 4; i += 1) key[12 + i] ^= (pin >>> (24 - i * 8)) & 0xff;
  return key;
}

// The nonce, scrambled, goes into the plain part of the payload so the console can find it.
function nonceKey(nonce) {
  const key = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) key[i] = ((nonce[i] ^ REG_KEY_1[i]) + 41 + i) & 0xff;
  return key;
}

// AES-128-CFB with IV = HMAC-SHA256(nonce ‖ counter as 8 bytes big-endian)[:16].
function cfb(decrypt, key, nonce, data, counter = 0n) {
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(counter);
  const iv = crypto.createHmac('sha256', HMAC_KEY).update(Buffer.concat([nonce, ctr])).digest().subarray(0, 16);
  const c = (decrypt ? crypto.createDecipheriv : crypto.createCipheriv)('aes-128-cfb', key, iv);
  return Buffer.concat([c.update(data), c.final()]);
}

// Is the console showing its Add Device screen? (SRC2 → RES2 on UDP 9295.)
function registInit(address, timeout = 3000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearInterval(again); clearTimeout(timer); sock.close(); resolve(v); };
    const send = () => sock.send(Buffer.from('SRC2'), RP_PORT, address, () => {});
    sock.on('error', () => finish(false));
    sock.on('message', (buf) => finish(buf.subarray(0, 4).toString() === 'RES2'));
    sock.bind(send);
    const again = setInterval(send, 500);
    const timer = setTimeout(() => finish(false), timeout);
  });
}

// One request, one reply; the console closes the connection when it has answered.
function registPost(address, request, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sock = net.connect({ host: address, port: RP_PORT, noDelay: true });
    sock.setTimeout(timeout, () => sock.destroy(new Error('the console did not answer the registration')));
    sock.on('connect', () => sock.write(request));
    sock.on('data', (d) => chunks.push(d));
    sock.on('error', reject);
    sock.on('close', () => resolve(Buffer.concat(chunks)));
  });
}

// accountId: the PSN account id as Remote Play wants it (base64 of the 8-byte little-endian
// number); pin: the 8 digits on the console. Resolves with the reply's fields
// (PS4-RegistKey, RP-Key, PS4-Nickname, PS4-Mac, AP-Ssid, ...).
async function register(dev, { accountId, pin }) {
  if (dev.console === 'PS5') throw new Error('only PS4 pairing is supported');
  if (!/^\d{8}$/.test(String(pin))) throw new Error('the PIN is the 8 digits shown on the console');
  if (Buffer.from(String(accountId), 'base64').length !== 8) throw new Error('the account id should be base64 of 8 bytes (e.g. "AbCdEfGhIjk=")');
  const found = await probe(dev);
  if (!found) throw new Error('the console is not answering on the network');
  if (found.state !== 'on') throw new Error('the console is in rest mode: turn it on and open Add Device');
  if (!(await registInit(found.address))) {
    throw new Error('the console is not waiting for a device: open Settings → Remote Play Connection Settings → Add Device');
  }
  const nonce = crypto.randomBytes(16);
  const key = pinKey(Number(pin));
  const nk = nonceKey(nonce);
  const plain = Buffer.alloc(480, 'A');
  nk.subarray(8).copy(plain, 199);
  nk.subarray(0, 8).copy(plain, 401);
  const secret = cfb(false, key, nonce, Buffer.from(`Client-Type: ${CLIENT_TYPE}\r\nNp-AccountId: ${accountId}\r\n`));
  const body = Buffer.concat([plain, secret]);
  const head = 'POST /sie/ps4/rp/sess/rgst HTTP/1.1\r\n HTTP/1.1\r\nHOST: 10.0.2.15\r\nUser-Agent: remoteplay Windows\r\n'
    + `Connection: close\r\nContent-Length: ${body.length}\r\nRP-Version: 10.0\r\n\r\n`;
  const reply = await registPost(found.address, Buffer.concat([Buffer.from(head), body]));
  const end = reply.indexOf('\r\n\r\n');
  const status = reply.subarray(0, reply.indexOf('\r\n')).toString();
  if (!/ 200 /.test(status)) {
    const reason = reply.subarray(0, end < 0 ? reply.length : end).toString().match(/RP-Application-Reason:\s*(\S+)/)?.[1];
    // 0x80108b09 / 0x80108b0a are how a wrong PIN or account shows up.
    throw new Error(`the console refused the registration (${status || 'no reply'}${reason ? `, reason ${reason}` : ''}): check the PIN and the account id`);
  }
  const fields = {};
  for (const line of cfb(true, key, nonce, reply.subarray(end + 4)).toString('latin1').split('\r\n')) {
    const i = line.indexOf(': ');
    if (i > 0) fields[line.slice(0, i)] = line.slice(i + 2);
  }
  if (!fields['PS4-RegistKey']) throw new Error('the console answered, but without a regist key');
  return fields;
}

// ---------- the PSN account id, from signing in the way the Remote Play app does ----------
// (The client id/secret and redirect are the official Remote Play app's, as chiaki and pyremoteplay use them.)
const PSN = {
  id: 'ba495a24-818c-472b-b12d-ff231c1b5745',
  secret: 'mvaiZkRsAsI1IBkY',
  redirect: 'https://remoteplay.dl.playstation.net/remoteplay/redirect',
  token: 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/token',
};
const psnLoginUrl = () => 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/authorize?service_entity=urn:service-entity:psn'
  + `&response_type=code&client_id=${PSN.id}&redirect_uri=${PSN.redirect}&scope=psn:clientapp&request_locale=en_US&ui=pr`
  + '&service_logo=ps&layout_type=popup&smcid=remoteplay&prompt=always&PlatformPrivacyWs1=minimal&no_captcha=true&';

// The page signing in ends on (…/remoteplay/redirect?code=…), pasted back by the user → { onlineId, accountId }.
async function psnAccount(redirectUrl) {
  let code;
  try { code = new URL(redirectUrl).searchParams.get('code'); } catch { /* not a URL */ }
  if (!code || !String(redirectUrl).startsWith(PSN.redirect)) throw new Error(`paste the whole address of the page you end on (it starts with ${PSN.redirect}?code=)`);
  const auth = `Basic ${Buffer.from(`${PSN.id}:${PSN.secret}`).toString('base64')}`;
  const headers = { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' };
  const tok = await fetch(PSN.token, { method: 'POST', headers, body: `grant_type=authorization_code&code=${encodeURIComponent(code)}&redirect_uri=${PSN.redirect}&`, signal: AbortSignal.timeout(8000) });
  if (!tok.ok) throw new Error(`PSN sign-in failed (${tok.status}); the code is single-use and expires quickly, so sign in again`);
  const { access_token: token } = await tok.json();
  const info = await fetch(`${PSN.token}/${token}`, { headers, signal: AbortSignal.timeout(8000) });
  if (!info.ok) throw new Error(`could not read the PSN account (${info.status})`);
  const { user_id: userId, online_id: onlineId } = await info.json();
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(userId));
  return { onlineId, accountId: buf.toString('base64') };
}

// ---------- Remote Play session: screen and controller (server/ps4remote.py) ----------
// One session per console, shared by every viewer, started on demand and ended a minute after
// the last viewer leaves and the last button press. pyremoteplay runs in a venv:
//   python3 -m venv --system-site-packages .state/ps4-venv
//   .state/ps4-venv/bin/pip install pyremoteplay av async_timeout 'pyee<9'
const PYTHON = process.env.PS4_PYTHON || path.join(__dirname, '..', '.state', 'ps4-venv', 'bin', 'python');
const HELPER = path.join(__dirname, 'ps4remote.py');
const IDLE_MS = 60_000;
const sessions = new Map();

function startSession(dev, address) {
  const child = spawn(PYTHON, [HELPER], { stdio: ['pipe', 'pipe', 'pipe'] });
  const s = { child, jpeg: null, viewers: new Set(), waiters: [], state: 'starting', error: '', lastUse: Date.now() };
  let resolveReady;
  s.ready = new Promise((resolve, reject) => { resolveReady = resolve; s.rejectReady = reject; });
  s.ready.catch(() => {});
  sessions.set(dev.id, s);
  child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify({ host: address, hostId: dev.hostId, accountId: dev.accountId, registKey: dev.registKey, rpKey: dev.rpKey })}\n`);
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) break;
      const kind = buf[0];
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      if (kind === 0x4a) {  // J
        s.jpeg = Buffer.from(payload);
        for (const res of s.viewers) res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${len}\r\n\r\n`), res.write(s.jpeg), res.write('\r\n');
        s.waiters.splice(0).forEach((w) => w(s.jpeg));
      } else {
        const msg = JSON.parse(payload);
        if (msg.state === 'ready') { s.state = 'ready'; resolveReady(); }
        if (msg.state === 'stopped') { s.state = 'stopped'; s.error = msg.error || ''; }
      }
    }
  });
  let errText = '';
  child.stderr.on('data', (d) => { errText = (errText + d).slice(-2000); console.error(String(d).trim()); });
  child.on('close', () => {
    if (sessions.get(dev.id) === s) sessions.delete(dev.id);
    clearInterval(s.idleTimer);
    const reason = s.error || errText.trim().split('\n').pop() || 'Remote Play ended';
    s.rejectReady(new Error(reason));
    for (const res of s.viewers) res.end();
    s.waiters.splice(0).forEach((w) => w(null));
  });
  child.on('error', (e) => s.rejectReady(new Error(`can't run the Remote Play helper (${e.message}); see server/playstation.js for the venv`)));
  s.idleTimer = setInterval(() => {
    if (!s.viewers.size && Date.now() - s.lastUse > IDLE_MS) stopSession(dev.id);
  }, 5000);
  // Starting takes a few seconds; give up after 30.
  setTimeout(() => { if (s.state === 'starting') { s.error = 'Remote Play did not start in 30 s'; child.kill(); } }, 30_000);
  return s;
}

function stopSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  s.child.stdin.write('{"stop":true}\n');
  setTimeout(() => s.child.kill(), 3000);
}

// The running session, or a new one (the console must be paired and on).
async function session(dev) {
  if (!credential(dev) || !dev.rpKey || !dev.accountId) throw new Error('not paired for Remote Play yet');
  let s = sessions.get(dev.id);
  if (!s || s.state === 'stopped') {
    const found = await probe(dev);
    if (!found) throw new Error('the console is not answering on the network');
    if (found.state !== 'on') throw new Error('the console is in rest mode: press Wake first');
    s = sessions.get(dev.id) || startSession(dev, found.address);
  }
  s.lastUse = Date.now();
  await s.ready;
  return s;
}

const send = (s, cmd) => { s.lastUse = Date.now(); s.child.stdin.write(`${JSON.stringify(cmd)}\n`); };

// Dashboard names (the PS Vita pad's) → pyremoteplay's DualShock buttons.
const BUTTONS = {
  up: 'UP', down: 'DOWN', left: 'LEFT', right: 'RIGHT', cross: 'CROSS', circle: 'CIRCLE', square: 'SQUARE', triangle: 'TRIANGLE',
  l: 'L1', r: 'R1', l1: 'L1', r1: 'R1', l2: 'L2', r2: 'R2', l3: 'L3', r3: 'R3',
  select: 'SHARE', share: 'SHARE', start: 'OPTIONS', options: 'OPTIONS', ps: 'PS', touchpad: 'TOUCHPAD',
};

async function button(dev, name) {
  const b = BUTTONS[name];
  if (!b) throw new Error(`unknown button ${name}`);
  send(await session(dev), { button: b });
  return { ok: true };
}

async function stick(dev, which, x, y, ms = 250) {
  const s = await session(dev);
  send(s, { stick: String(which).startsWith('right') ? 'right' : 'left', x: Math.max(-1, Math.min(1, Number(x) || 0)), y: Math.max(-1, Math.min(1, Number(y) || 0)), ms: Math.min(Number(ms) || 250, 2000) });
  return { ok: true };
}

// Rest mode, through a session (one is started if needed); it ends when the console sleeps.
async function standby(dev) {
  send(await session(dev), { standby: true });
  return { ok: true };
}

async function stream(dev, req, res) {
  const s = await session(dev);
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  if (s.jpeg) res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${s.jpeg.length}\r\n\r\n`), res.write(s.jpeg), res.write('\r\n');
  s.viewers.add(res);
  req.on('close', () => { s.viewers.delete(res); s.lastUse = Date.now(); });
}

async function screenshot(dev) {
  const s = await session(dev);
  const jpeg = s.jpeg || await new Promise((resolve) => { s.waiters.push(resolve); setTimeout(() => resolve(null), 10_000); });
  if (!jpeg) throw new Error('no picture from the console yet');
  return jpeg;
}

const sessionState = (id) => sessions.get(id)?.state || 'off';

module.exports = { probe, wake, credential, register, psnLoginUrl, psnAccount, button, stick, standby, stream, screenshot, sessionState };
