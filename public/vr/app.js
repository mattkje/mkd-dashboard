// MKD Control Room: the dashboard as a room you stand in (WebXR, made for the Quest browser).
// Server racks on the right (pick one), its apps as orbs on the left, its charts on the wall.
import * as THREE from 'three';
import { Panel, C, text, para, fillRR, rrect, button, fmtTime } from './ui.js';

// Dashboard dark theme.
Object.assign(C, {
  coral: '#7aa2ea', coralLight: '#9ab8f0', coralDark: '#5a82ca',
  bg: '#161513', surface: '#1d1c1a', surface2: '#24231f', surface3: '#2c2a27',
  line: 'rgba(236,235,230,0.08)', text: '#ecebe6', text2: 'rgba(236,235,230,0.62)', text3: 'rgba(236,235,230,0.38)',
  good: '#5cbf7c', warn: '#e0a83e', bad: '#e26a5f',
});
const ACCENT = new THREE.Color(C.coral);
const GOOD = new THREE.Color(C.good);
const BAD = new THREE.Color(C.bad);
const OFF = new THREE.Color('#5a5852');

// ---------- API (same origin, session cookie) ----------
async function get(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (res.status === 401) { window.dispatchEvent(new Event('mkd-signed-out')); throw new Error('not logged in'); }
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Mkd': '1' }, body: JSON.stringify(body || {}) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status}`);
  return json;
}
const api = (server, path) => (server ? `/api/servers/${server}${path}` : path);

// ---------- state ----------
const state = {
  servers: [],
  server: '',
  system: {},          // server id -> /api/system
  history: {},         // server id -> /api/history/system
  power: null,
  alerts: [],
  config: null,        // selected server's apps.json groups
  status: {},          // app id -> probe result
  appHistory: {},      // app name -> uptime info
  selectedApp: null,
  confirm: null,
  busy: '',
  message: '',
};

// ---------- renderer ----------
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
renderer.xr.setFoveation(1);
document.getElementById('stage').appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color('#0b0a09');
scene.fog = new THREE.Fog('#0b0a09', 8, 26);
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 200);
camera.position.set(0, 1.6, 0);
scene.add(camera);
const anchor = new THREE.Group();
scene.add(anchor);
let headHeight = 1.6;

// ---------- the room ----------
const room = new THREE.Group();
anchor.add(room);
{
  const floor = new THREE.Mesh(new THREE.CircleGeometry(9, 64), new THREE.ShaderMaterial({
    uniforms: { accent: { value: ACCENT.clone() }, alarm: { value: 0 }, time: { value: 0 } },
    vertexShader: `varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position,1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `uniform vec3 accent; uniform float alarm, time; varying vec3 vW;
      void main(){
        vec2 g = abs(fract(vW.xz * 1.0) - 0.5); float l = smoothstep(0.47, 0.5, max(g.x, g.y));
        float r = length(vW.xz); float ring = smoothstep(0.03, 0.0, abs(fract(r * 0.5 - time * 0.15) - 0.5) - 0.47);
        vec3 col = mix(accent, vec3(0.89, 0.42, 0.37), alarm);
        vec3 c = vec3(0.045, 0.042, 0.04) + col * (l * 0.22 + ring * 0.12) * exp(-r * 0.18);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  }));
  floor.rotation.x = -Math.PI / 2;
  floor.name = 'floor';
  room.add(floor);
  const wallTex = (() => {
    const cv = document.createElement('canvas'); cv.width = 1024; cv.height = 256;
    const x = cv.getContext('2d');
    x.fillStyle = '#121110'; x.fillRect(0, 0, 1024, 256);
    x.strokeStyle = 'rgba(236,235,230,0.05)'; x.lineWidth = 2;
    for (let i = 0; i < 1024; i += 64) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i, 256); x.stroke(); }
    x.beginPath(); x.moveTo(0, 128); x.lineTo(1024, 128); x.stroke();
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; t.repeat.set(4, 1); return t;
  })();
  const wall = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, 5, 64, 1, true), new THREE.MeshBasicMaterial({ map: wallTex, side: THREE.BackSide }));
  wall.position.y = 2.5;
  room.add(wall);
  const strip = new THREE.Mesh(new THREE.TorusGeometry(8.9, 0.03, 6, 128), new THREE.MeshBasicMaterial({ color: C.coral }));
  strip.rotation.x = Math.PI / 2; strip.position.y = 0.05; strip.name = 'strip';
  room.add(strip);
  const ceilingRing = new THREE.Mesh(new THREE.TorusGeometry(3, 0.04, 6, 96), new THREE.MeshBasicMaterial({ color: '#ecebe6' }));
  ceilingRing.rotation.x = Math.PI / 2; ceilingRing.position.y = 4.2;
  room.add(ceilingRing);
  room.add(new THREE.HemisphereLight('#d8d4cc', '#1a1816', 2.2));
}

// Health halo over the room: one ring per server, green when everything answers.
const halo = new THREE.Mesh(new THREE.TorusGeometry(1.2, 0.05, 8, 96), new THREE.MeshBasicMaterial({ color: GOOD }));
halo.rotation.x = Math.PI / 2;
halo.position.y = 3.4;
room.add(halo);
const alarmLight = new THREE.PointLight(BAD, 0, 14, 1.5);
alarmLight.position.set(0, 3.2, 0);
room.add(alarmLight);

// ---------- wall display ----------
const wallPanel = new Panel({ width: 4.6, height: 2.5, px: 2300, name: 'wall' });
wallPanel.mesh.position.set(0, 1.85, -4.2);
room.add(wallPanel.mesh);

// Alert ticker above it.
const ticker = new Panel({ width: 4.6, height: 0.28, px: 2300, name: 'ticker' });
ticker.mesh.position.set(0, 3.32, -4.2);
room.add(ticker.mesh);

// ---------- racks (servers) ----------
const racks = new THREE.Group();
room.add(racks);
let rackObjs = [];

function rackFace(server) {
  const p = new Panel({ width: 0.62, height: 1.7, px: 420, name: `rack-${server.id}` });
  p.draw = (ctx) => {
    const { w, h } = p;
    const sys = state.system[server.id];
    const selected = state.server === server.id;
    fillRR(ctx, 0, 0, w, h, 18, '#141312');
    rrect(ctx, 2, 2, w - 4, h - 4, 18); ctx.strokeStyle = selected ? C.coral : 'rgba(236,235,230,0.12)'; ctx.lineWidth = selected ? 8 : 3; ctx.stroke();
    p.region('rack', 0, 0, w, h, () => selectServer(server.id));
    const up = server.up !== false;
    ctx.beginPath(); ctx.arc(40, 52, 13, 0, Math.PI * 2); ctx.fillStyle = up ? C.good : C.bad; ctx.fill();
    text(ctx, server.name, 64, 62, { size: 30, weight: 700, max: w - 80 });
    text(ctx, server.self ? 'this machine' : up ? 'agent' : 'not answering', 30, 104, { size: 22, color: C.text2 });
    if (!sys) return;
    const bars = [['CPU', sys.cpu], ['Memory', sys.memory.used / sys.memory.total], ...sys.disks.slice(0, 3).map((d) => [d.mount, d.used / d.total])];
    let y = 160;
    for (const [label, v] of bars) {
      text(ctx, label, 30, y, { size: 21, color: C.text2, max: 220 });
      text(ctx, `${Math.round(v * 100)}%`, w - 30, y, { size: 21, weight: 700, align: 'right' });
      fillRR(ctx, 30, y + 12, w - 60, 14, 7, 'rgba(255,255,255,0.08)');
      fillRR(ctx, 30, y + 12, Math.max(14, (w - 60) * v), 14, 7, v > 0.9 ? C.bad : v > 0.75 ? C.warn : C.coral);
      y += 74;
    }
    const temp = sys.temperatures?.length ? Math.max(...sys.temperatures.map((t) => t.celsius)) : null;
    if (temp) text(ctx, `${Math.round(temp)} °C`, 30, y + 10, { size: 26, weight: 700, color: temp > 80 ? C.bad : C.text });
    text(ctx, `up ${fmtUptime(sys.uptime)}`, w - 30, y + 10, { size: 22, color: C.text2, align: 'right' });
  };
  return p;
}

function buildRacks() {
  for (const r of rackObjs) { racks.remove(r.group); r.face.mesh.geometry.dispose(); r.face.texture.dispose(); }
  rackObjs = state.servers.map((server, i) => {
    const group = new THREE.Group();
    const a = -0.55 - i * 0.42;
    group.position.set(Math.sin(-a) * 3.4, 0, -Math.cos(a) * 3.4);
    group.lookAt(0, 0, 0);
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.8, 2.1, 0.9), new THREE.MeshLambertMaterial({ color: '#1d1c1a' }));
    body.position.y = 1.05;
    group.add(body);
    const face = rackFace(server);
    face.mesh.position.set(0, 1.12, 0.452);
    group.add(face.mesh);
    // Activity LEDs along the side: they blink faster the busier the CPU is.
    const leds = new THREE.InstancedMesh(new THREE.BoxGeometry(0.03, 0.015, 0.01), new THREE.MeshBasicMaterial({ color: '#ffffff' }), 24);
    const d = new THREE.Object3D();
    for (let k = 0; k < 24; k++) { d.position.set(-0.36 + (k % 2) * 0.05, 0.2 + Math.floor(k / 2) * 0.15, 0.452); d.updateMatrix(); leds.setMatrixAt(k, d.matrix); leds.setColorAt(k, GOOD); }
    group.add(leds);
    racks.add(group);
    return { server, group, face, leds, phase: Math.random() * 10 };
  });
}

// ---------- app orbs ----------
const orbs = new THREE.Group();
room.add(orbs);
let orbObjs = [];
const orbGeo = new THREE.SphereGeometry(0.13, 24, 16);
const pedestalGeo = new THREE.CylinderGeometry(0.08, 0.12, 1, 12);

function labelSprite(textStr, sub) {
  const cv = document.createElement('canvas'); cv.width = 512; cv.height = 128;
  const ctx = cv.getContext('2d');
  text(ctx, textStr, 256, 58, { size: 44, weight: 700, align: 'center', max: 500 });
  if (sub) text(ctx, sub, 256, 104, { size: 28, color: C.text2, align: 'center', max: 500 });
  const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthWrite: false }));
  s.scale.set(0.6, 0.15, 1);
  return s;
}

function buildOrbs() {
  for (const o of orbObjs) { orbs.remove(o.group); o.label.material.map.dispose(); o.label.material.dispose(); o.mat.dispose(); }
  orbObjs = [];
  const groups = state.config?.groups || [];
  const apps = groups.flatMap((g, gi) => (g.apps || []).map((app) => ({ app, group: g.name, gi })));
  // Arc on the left, rows by group.
  const perRow = 6;
  let row = 0; let col = 0; let lastGroup = -1;
  for (const { app, group, gi } of apps) {
    if (gi !== lastGroup && col) { row++; col = 0; }
    if (col >= perRow) { row++; col = 0; }
    lastGroup = gi;
    const a = 0.45 + col * 0.21;
    const r = 2.4 + row * 0.75;
    const g = new THREE.Group();
    g.position.set(-Math.sin(a) * r, 0, -Math.cos(a) * r);
    const h = 0.75 + row * 0.18;
    const mat = new THREE.MeshBasicMaterial({ color: OFF.clone() });
    const orb = new THREE.Mesh(orbGeo, mat);
    orb.position.y = h + 0.18;
    orb.userData.app = app;
    const glowMat = new THREE.SpriteMaterial({ map: glowTex, color: OFF.clone(), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.8 });
    const glow = new THREE.Sprite(glowMat);
    glow.scale.setScalar(0.7);
    glow.position.copy(orb.position);
    const ped = new THREE.Mesh(pedestalGeo, new THREE.MeshLambertMaterial({ color: '#24231f' }));
    ped.scale.y = h; ped.position.y = h / 2;
    const label = labelSprite(app.name, group);
    label.position.y = h + 0.48;
    g.add(ped, orb, glow, label);
    orbs.add(g);
    orbObjs.push({ app, group: g, orb, glow, mat, glowMat, label, phase: Math.random() * 6 });
    col++;
  }
}

const glowTex = (() => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 128;
  const x = cv.getContext('2d');
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,0.9)'); g.addColorStop(0.3, 'rgba(255,255,255,0.3)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(cv);
})();

function appState(app) {
  const s = state.status[app.id];
  if (!s) return 'unknown';
  if (s.up) return 'up';
  if (s.off) return 'off';
  return 'down';
}

// ---------- app detail panel ----------
const detail = new Panel({ width: 1.1, height: 0.72, px: 1100, name: 'detail' });
detail.mesh.visible = false;
room.add(detail.mesh);

function openApp(app) {
  state.selectedApp = app;
  state.confirm = null;
  state.message = '';
  const o = orbObjs.find((x) => x.app.id === app.id);
  const p = o.group.position.clone();
  const dir = p.clone().setY(0).normalize();
  detail.mesh.position.copy(dir.multiplyScalar(Math.max(1.4, p.length() - 0.9))).setY(headHeight - 0.1);
  detail.mesh.lookAt(0, headHeight - 0.1, 0);
  detail.mesh.visible = true;
  detail.invalidate();
}

detail.draw = (ctx) => {
  const { w, h } = detail;
  const app = state.selectedApp;
  if (!app) return;
  fillRR(ctx, 0, 0, w, h, 32, 'rgba(22,21,19,0.95)');
  rrect(ctx, 1, 1, w - 2, h - 2, 32); ctx.strokeStyle = C.line; ctx.lineWidth = 2; ctx.stroke();
  const s = state.status[app.id] || {};
  const st = appState(app);
  const color = st === 'up' ? C.good : st === 'down' ? C.bad : C.text3;
  ctx.beginPath(); ctx.arc(56, 68, 16, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
  text(ctx, app.name, 90, 82, { size: 46, weight: 800, max: w - 220 });
  button(detail, 'close', w - 100, 34, 64, 64, '', () => { detail.mesh.visible = false; state.selectedApp = null; }, { icon: 'close' });
  text(ctx, app.description || '', 50, 140, { size: 26, color: C.text2, max: w - 100 });
  const facts = [
    ['Status', st === 'up' ? `Up${s.code ? ` · HTTP ${s.code}` : ''}${s.ms != null ? ` · ${s.ms} ms` : ''}` : st === 'off' ? 'Stopped' : st === 'down' ? `Down${s.error ? ` · ${s.error}` : ''}` : 'Checking…'],
    app.port ? ['Port', String(app.port)] : null,
    s.service ? ['Service', `${s.service.unit} · ${s.service.active}${s.service.sub ? ` (${s.service.sub})` : ''} · ${s.service.enabled || ''}`] : null,
    s.container ? ['Container', `${app.container} · ${s.container.state || s.container.status || ''}`] : null,
  ].filter(Boolean);
  let y = 205;
  for (const [k, v] of facts) {
    text(ctx, k, 50, y, { size: 24, color: C.text3 });
    text(ctx, v, 230, y, { size: 24, weight: 600, max: w - 280 });
    y += 44;
  }
  // 24-hour uptime bar.
  const hist = state.appHistory[app.name];
  if (hist?.buckets) {
    const bw = (w - 100) / hist.buckets.length;
    hist.buckets.forEach((b, i) => fillRR(ctx, 50 + i * bw, y, Math.max(2, bw - 3), 34, 4, b == null ? 'rgba(255,255,255,0.08)' : b > 0.99 ? C.good : b > 0.5 ? C.warn : C.bad));
    text(ctx, `24 h uptime ${hist.uptime != null ? `${(hist.uptime * 100).toFixed(1)}%` : ''}`, 50, y + 66, { size: 21, color: C.text2 });
  }
  const by = h - 100;
  if (state.busy) {
    text(ctx, state.busy, 50, by + 40, { size: 26, weight: 600, color: C.coralLight });
  } else if (state.confirm) {
    text(ctx, `${state.confirm[0].toUpperCase()}${state.confirm.slice(1)} ${app.name}?`, 50, by + 40, { size: 26, weight: 600 });
    button(detail, 'yes', w - 400, by, 170, 64, 'Yes', () => runAction(app, state.confirm), { primary: true });
    button(detail, 'no', w - 214, by, 170, 64, 'Cancel', () => { state.confirm = null; detail.invalidate(); });
  } else if (s.service) {
    const active = s.service.active === 'active';
    const acts = active ? ['restart', 'stop'] : ['start'];
    let x = 50;
    for (const a of acts) { button(detail, `act-${a}`, x, by, 200, 64, a[0].toUpperCase() + a.slice(1), () => { state.confirm = a; detail.invalidate(); }, { primary: a !== 'stop' }); x += 216; }
    if (state.message) text(ctx, state.message, x + 10, by + 40, { size: 22, color: C.text2, max: w - x - 60 });
  } else if (state.message) text(ctx, state.message, 50, by + 40, { size: 22, color: C.text2 });
};

async function runAction(app, action) {
  state.confirm = null;
  state.busy = { restart: 'Restarting…', stop: 'Stopping…', start: 'Starting…' }[action] || 'Working…';
  detail.invalidate();
  try {
    await post(api(state.server, `/api/apps/${app.id}/${action}`));
    state.message = `${action} done`;
  } catch (err) {
    state.message = `Failed: ${err.message}`;
  }
  state.busy = '';
  await refreshStatus();
  detail.invalidate();
}

// ---------- wall display drawing ----------
function fmtUptime(s) {
  if (!s) return '';
  const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600);
  return d ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`;
}
const fmtBytes = (b) => (b > 1e12 ? `${(b / 1e12).toFixed(1)} TB` : b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

function chart(ctx, x, y, w, h, samples, key, color, label, now) {
  fillRR(ctx, x, y, w, h, 24, 'rgba(255,255,255,0.03)');
  text(ctx, label, x + 30, y + 52, { size: 32, weight: 700 });
  const last = samples.at(-1);
  const val = last ? (typeof key === 'function' ? key(last) : last[key]) : null;
  if (val != null) text(ctx, `${Math.round(val * 100)}%`, x + w - 30, y + 56, { size: 48, weight: 800, align: 'right', color });
  const cx = x + 30; const cy = y + 90; const cw = w - 60; const ch = h - 130;
  for (let i = 0; i <= 4; i++) { ctx.fillStyle = 'rgba(255,255,255,0.05)'; ctx.fillRect(cx, cy + (ch * i) / 4, cw, 2); }
  if (samples.length < 2) return;
  const t0 = now - 24 * 3600e3;
  ctx.beginPath();
  samples.forEach((s, i) => {
    const v = typeof key === 'function' ? key(s) : s[key];
    const px = cx + ((s.t - t0) / (24 * 3600e3)) * cw;
    const py = cy + ch - Math.max(0, Math.min(1, v)) * ch;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.strokeStyle = color; ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.stroke();
  ctx.lineTo(cx + cw, cy + ch); ctx.lineTo(cx + ((samples[0].t - t0) / (24 * 3600e3)) * cw, cy + ch); ctx.closePath();
  const g = ctx.createLinearGradient(0, cy, 0, cy + ch);
  g.addColorStop(0, `${color}55`); g.addColorStop(1, `${color}00`);
  ctx.fillStyle = g; ctx.fill();
  text(ctx, '24 h ago', cx, y + h - 14, { size: 20, color: C.text3 });
  text(ctx, 'now', cx + cw, y + h - 14, { size: 20, color: C.text3, align: 'right' });
}

wallPanel.draw = (ctx) => {
  const { w, h } = wallPanel;
  fillRR(ctx, 0, 0, w, h, 40, 'rgba(22,21,19,0.96)');
  rrect(ctx, 2, 2, w - 4, h - 4, 40); ctx.strokeStyle = 'rgba(122,162,234,0.35)'; ctx.lineWidth = 4; ctx.stroke();
  const server = state.servers.find((s) => s.id === state.server);
  const sys = state.system[state.server];
  text(ctx, server?.name || 'MKD', 70, 110, { size: 72, weight: 800 });
  if (sys) text(ctx, `${sys.os} · ${sys.cpus} × ${sys.cpuModel} · up ${fmtUptime(sys.uptime)}${sys.rebootRequired ? ' · reboot required' : ''}`, 70, 165, { size: 30, color: C.text2, max: w - 900 });
  // App summary chips.
  const apps = (state.config?.groups || []).flatMap((g) => g.apps || []);
  const counts = { up: 0, down: 0, off: 0 };
  for (const a of apps) { const s = appState(a); if (counts[s] != null) counts[s]++; }
  let x = w - 70;
  for (const [k, label, color] of [['down', 'down', C.bad], ['off', 'stopped', C.text3], ['up', 'up', C.good]]) {
    const str = `${counts[k]} ${label}`;
    ctx.font = '700 34px system-ui';
    const bw = ctx.measureText(str).width + 80;
    x -= bw;
    fillRR(ctx, x, 70, bw, 70, 35, counts[k] && k === 'down' ? 'rgba(226,106,95,0.2)' : 'rgba(255,255,255,0.05)');
    ctx.beginPath(); ctx.arc(x + 34, 105, 10, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
    text(ctx, str, x + 54, 117, { size: 34, weight: 700 });
    x -= 18;
  }
  const hist = state.history[state.server]?.samples || [];
  const now = Date.now();
  const cw = (w - 140 - 40) / 2;
  chart(ctx, 70, 220, cw, 520, hist, 'cpu', '#7aa2ea', 'CPU', now);
  chart(ctx, 70 + cw + 40, 220, cw, 520, hist, 'mem', '#b48ae0', 'Memory', now);
  // Disks and temperatures.
  let y = 800;
  fillRR(ctx, 70, y, cw, 400, 24, 'rgba(255,255,255,0.03)');
  text(ctx, 'Disks', 100, y + 54, { size: 32, weight: 700 });
  (sys?.disks || []).slice(0, 4).forEach((d, i) => {
    const yy = y + 110 + i * 72;
    const v = d.used / d.total;
    text(ctx, d.mount, 100, yy, { size: 26, color: C.text2, max: 360 });
    text(ctx, `${fmtBytes(d.used)} / ${fmtBytes(d.total)}`, 70 + cw - 30, yy, { size: 26, weight: 600, align: 'right' });
    fillRR(ctx, 100, yy + 14, cw - 60, 18, 9, 'rgba(255,255,255,0.08)');
    fillRR(ctx, 100, yy + 14, Math.max(18, (cw - 60) * v), 18, 9, v > 0.9 ? C.bad : v > 0.75 ? C.warn : C.coral);
  });
  const px = 70 + cw + 40;
  fillRR(ctx, px, y, cw, 400, 24, 'rgba(255,255,255,0.03)');
  if (state.server === '' && state.power) {
    const p = state.power;
    text(ctx, 'Power', px + 30, y + 54, { size: 32, weight: 700 });
    text(ctx, p.watts != null ? `${Math.round(p.watts)} W` : '–', px + 30, y + 170, { size: 96, weight: 800, color: C.warn });
    const lines = [
      p.price?.now != null ? `Price now ${p.price.now.toFixed(2)} NOK/kWh` : null,
      p.days?.[0] ? `Today ${p.days[0].kwh.toFixed(2)} kWh · ${p.days[0].nok.toFixed(2)} NOK` : null,
      p.dayAverage != null ? `24 h average ${Math.round(p.dayAverage)} W` : null,
    ].filter(Boolean);
    lines.forEach((l, i) => text(ctx, l, px + 30, y + 250 + i * 46, { size: 28, color: C.text2 }));
  } else {
    text(ctx, 'Temperatures', px + 30, y + 54, { size: 32, weight: 700 });
    (sys?.temperatures || []).sort((a, b) => b.celsius - a.celsius).slice(0, 5).forEach((t, i) => {
      text(ctx, t.name, px + 30, y + 120 + i * 56, { size: 26, color: C.text2, max: cw - 220 });
      text(ctx, `${Math.round(t.celsius)} °C`, px + cw - 30, y + 120 + i * 56, { size: 28, weight: 700, align: 'right', color: t.celsius > 80 ? C.bad : C.text });
    });
    if (sys) text(ctx, `Load ${sys.load.map((l) => l.toFixed(2)).join('  ')}`, px + 30, y + 380, { size: 26, color: C.text3 });
  }
};

let tickerOffset = 0;
ticker.draw = (ctx) => {
  const { w, h } = ticker;
  fillRR(ctx, 0, 0, w, h, h / 2, 'rgba(22,21,19,0.9)');
  const list = state.alerts.slice(0, 6);
  ctx.save(); rrect(ctx, 0, 0, w, h, h / 2); ctx.clip();
  if (!list.length) { text(ctx, 'No recent alerts', w / 2, h / 2 + 12, { size: 34, color: C.text3, align: 'center' }); ctx.restore(); return; }
  const parts = list.map((a) => `${new Date(a.t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}  ${a.title}${a.message ? ` — ${a.message}` : ''}`);
  const str = parts.join('      •      ');
  ctx.font = '600 34px system-ui';
  const tw = ctx.measureText(str).width + 200;
  const x = w - (tickerOffset % (tw + w));
  const level = list[0].level;
  text(ctx, str, x, h / 2 + 12, { size: 34, weight: 600, color: level === 'error' || level === 'critical' ? C.bad : C.text });
  ctx.restore();
};

// ---------- data refresh ----------
async function refreshServers() {
  try {
    state.servers = await get('/api/servers');
    if (!state.servers.find((s) => s.id === state.server)) state.server = '';
    if (rackObjs.length !== state.servers.length) buildRacks();
  } catch {}
}
async function refreshSystems() {
  await Promise.all(state.servers.map(async (s) => {
    if (s.up === false) return;
    try { state.system[s.id] = await get(api(s.id, '/api/system')); } catch {}
  }));
  rackObjs.forEach((r) => r.face.invalidate());
  wallPanel.invalidate();
}
async function refreshStatus() {
  try {
    const [config, status] = await Promise.all([
      state.config ? Promise.resolve(state.config) : get(api(state.server, '/api/config')),
      get(api(state.server, '/api/status')),
    ]);
    const rebuild = !state.config;
    state.config = config;
    state.status = status;
    if (rebuild) buildOrbs();
  } catch {}
  wallPanel.invalidate();
  detail.invalidate();
}
async function refreshSlow() {
  try { state.history[state.server] = await get(api(state.server, '/api/history/system')); } catch {}
  try { state.appHistory = await get(api(state.server, '/api/history/apps')); } catch {}
  try { state.alerts = (await get('/api/alerts')).recent || []; } catch {}
  try { state.power = await get('/api/power'); } catch { state.power = null; }
  wallPanel.invalidate();
  ticker.invalidate();
}
async function selectServer(id) {
  if (state.server === id) return;
  state.server = id;
  state.config = null;
  state.status = {};
  state.selectedApp = null;
  detail.mesh.visible = false;
  buildOrbs();
  rackObjs.forEach((r) => r.face.invalidate());
  await Promise.all([refreshStatus(), refreshSlow()]);
}

// ---------- input (same scheme as Coral) ----------
const raycaster = new THREE.Raycaster();
const pointers = [];
let activePointer = 0;
const interactives = () => [wallPanel.mesh, detail.mesh, ...rackObjs.map((r) => r.face.mesh), ...orbObjs.map((o) => o.orb)].filter((m) => m.visible);

function intersect() {
  const hits = raycaster.intersectObjects(interactives(), false);
  if (!hits.length) return null;
  const h = hits[0];
  if (h.object.userData.app) return { app: h.object.userData.app, point: h.point, distance: h.distance };
  const panel = h.object.userData.panel;
  return { panel, point: h.point, distance: h.distance, info: panel.hit(h.uv) };
}
function click(hit) {
  if (!hit) return;
  if (hit.app) return openApp(hit.app);
  hit.info?.region?.onClick?.(hit.info.x, hit.info.y);
  hit.panel.invalidate();
}
for (let i = 0; i < 2; i++) {
  const controller = renderer.xr.getController(i);
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]), new THREE.LineBasicMaterial({ color: C.coral, transparent: true, opacity: 0.8 }));
  line.scale.z = 5;
  controller.add(line);
  scene.add(controller);
  const p = { controller, line, hit: null, connected: false, index: i };
  controller.addEventListener('connected', () => { p.connected = true; });
  controller.addEventListener('disconnected', () => { p.connected = false; });
  controller.addEventListener('select', () => { activePointer = i; click(p.hit); });
  pointers.push(p);
}
const mouse = { ndc: new THREE.Vector2(), hit: null, down: null, yaw: 0, pitch: 0, inside: false };
renderer.domElement.addEventListener('pointermove', (e) => {
  mouse.inside = true;
  mouse.ndc.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
  if (mouse.down) {
    const dx = e.clientX - mouse.down.x; const dy = e.clientY - mouse.down.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) mouse.down.dragged = true;
    if (mouse.down.dragged) { mouse.yaw = mouse.down.yaw - dx * 0.004; mouse.pitch = Math.max(-1.2, Math.min(1.2, mouse.down.pitch - dy * 0.004)); }
  }
});
renderer.domElement.addEventListener('pointerdown', (e) => { mouse.down = { x: e.clientX, y: e.clientY, yaw: mouse.yaw, pitch: mouse.pitch }; });
renderer.domElement.addEventListener('pointerup', () => { if (mouse.down && !mouse.down.dragged) click(mouse.hit); mouse.down = null; });

let hoveredOrb = null;
function updateHover() {
  let hit = null;
  if (renderer.xr.isPresenting) {
    for (const p of pointers) {
      p.line.visible = p.connected;
      if (!p.connected) continue;
      raycaster.setFromXRController(p.controller);
      p.hit = intersect();
      p.line.scale.z = p.hit ? p.hit.distance : 5;
      p.line.material.opacity = p.index === activePointer ? 0.9 : 0.35;
      if (p.index === activePointer || !hit) hit = p.hit || hit;
    }
  } else {
    raycaster.setFromCamera(mouse.ndc, camera);
    mouse.hit = mouse.inside ? intersect() : null;
    hit = mouse.hit;
    renderer.domElement.style.cursor = hit?.app || hit?.info?.region?.onClick ? 'pointer' : 'default';
  }
  hoveredOrb = hit?.app?.id || null;
  for (const panel of [wallPanel, detail, ...rackObjs.map((r) => r.face)]) panel.setHover(hit?.panel === panel ? hit.info?.region?.id ?? null : null);
}

// B / Y closes the detail panel.
const pads = new Map();
function updatePads() {
  const session = renderer.xr.getSession();
  if (!session) return;
  for (const src of session.inputSources) {
    const b = !!src.gamepad?.buttons[5]?.pressed;
    if (b && !pads.get(src)) { detail.mesh.visible = false; state.selectedApp = null; }
    pads.set(src, b);
  }
}

// ---------- loop ----------
const tmpV = new THREE.Vector3(); const tmpQ = new THREE.Quaternion(); const tmpE = new THREE.Euler();
let needRecenter = false;
renderer.xr.addEventListener('sessionstart', () => { needRecenter = true; });
renderer.xr.addEventListener('sessionend', () => { anchor.position.set(0, 0, 0); anchor.rotation.set(0, 0, 0); headHeight = 1.6; window.dispatchEvent(new Event('mkd-xr-end')); });

const clock = new THREE.Clock();
let t = 0;
let lastLed = 0;
renderer.setAnimationLoop((now) => {
  const dt = Math.min(0.1, clock.getDelta());
  t += dt;
  if (needRecenter && renderer.xr.isPresenting) {
    const cam = renderer.xr.getCamera();
    cam.getWorldPosition(tmpV);
    if (tmpV.lengthSq() > 0) {
      cam.getWorldQuaternion(tmpQ); tmpE.setFromQuaternion(tmpQ, 'YXZ');
      headHeight = Math.max(0.8, tmpV.y);
      anchor.position.set(tmpV.x, 0, tmpV.z);
      anchor.rotation.set(0, tmpE.y, 0);
      needRecenter = false;
    }
  }
  if (!renderer.xr.isPresenting) { camera.position.set(0, headHeight, 0); camera.rotation.set(mouse.pitch, mouse.yaw, 0, 'YXZ'); }
  // Orbs: colour by state, pulse, hover lift; down ones flicker.
  let downs = 0;
  for (const o of orbObjs) {
    const st = appState(o.app);
    const col = st === 'up' ? GOOD : st === 'down' ? BAD : OFF;
    if (st === 'down') downs++;
    const pulse = st === 'down' ? 0.5 + 0.5 * Math.sin(t * 8 + o.phase) : 0.8 + 0.2 * Math.sin(t * 1.5 + o.phase);
    o.mat.color.copy(col).multiplyScalar(0.6 + pulse * 0.4);
    o.glowMat.color.copy(col);
    o.glowMat.opacity = 0.35 + pulse * 0.45;
    const target = hoveredOrb === o.app.id || state.selectedApp?.id === o.app.id ? 1.35 : 1;
    o.orb.scale.setScalar(THREE.MathUtils.lerp(o.orb.scale.x, target, dt * 10));
    o.orb.position.y += Math.sin(t * 1.2 + o.phase) * 0.0006;
  }
  const alarm = downs > 0 ? 1 : 0;
  const floor = room.getObjectByName('floor');
  floor.material.uniforms.time.value = t;
  floor.material.uniforms.alarm.value += (alarm - floor.material.uniforms.alarm.value) * dt * 2;
  halo.material.color.copy(downs ? BAD : GOOD);
  halo.rotation.z = t * 0.2;
  halo.scale.setScalar(1 + (downs ? Math.sin(t * 6) * 0.05 : 0));
  alarmLight.intensity = downs ? 3 + Math.sin(t * 6) * 2 : 0;
  // Rack LEDs: blink rate follows CPU load.
  if (now - lastLed > 120) {
    lastLed = now;
    for (const r of rackObjs) {
      const cpu = state.system[r.server.id]?.cpu ?? 0;
      const dead = r.server.up === false;
      for (let k = 0; k < 24; k++) {
        const on = !dead && Math.random() < 0.25 + cpu * 0.7;
        r.leds.setColorAt(k, dead ? (k % 2 && Math.sin(t * 4) > 0 ? BAD : OFF) : on ? (k % 5 === 0 ? ACCENT : GOOD) : OFF);
      }
      r.leds.instanceColor.needsUpdate = true;
    }
  }
  tickerOffset += dt * 160;
  ticker.invalidate();
  updatePads();
  updateHover();
  for (const p of [wallPanel, ticker, detail, ...rackObjs.map((r) => r.face)]) p.update();
  renderer.render(scene, camera);
});
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

export async function start() {
  await refreshServers();
  buildRacks();
  await Promise.all([refreshSystems(), refreshStatus(), refreshSlow()]);
  setInterval(refreshServers, 30000);
  setInterval(refreshSystems, 5000);
  setInterval(refreshStatus, 10000);
  setInterval(refreshSlow, 60000);
}
export async function enterVR() {
  const session = await navigator.xr.requestSession('immersive-vr', { requiredFeatures: ['local-floor'], optionalFeatures: ['hand-tracking'] });
  await renderer.xr.setSession(session);
}
window.mkdRoom = { state, selectServer, openApp: (id) => { const o = orbObjs.find((x) => x.app.id === id); if (o) openApp(o.app); } };
