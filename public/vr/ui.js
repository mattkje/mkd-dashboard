// Copied from coral-vr (public/js/ui.js): canvas panels for WebXR.
// Flat UI drawn with Canvas 2D onto a texture, hit-tested through the UV of a ray hit.
// Each draw registers its clickable rectangles; hover and clicks look them up.
import * as THREE from 'three';

export const C = {
  coral: '#FF6B4A', coralLight: '#FF8A5C', coralDark: '#E2502F',
  bg: '#0D0B0A', surface: '#171311', surface2: '#211A17', surface3: '#2C2320',
  line: 'rgba(255,236,228,0.08)', text: '#F7F1EE', text2: 'rgba(247,237,232,0.62)', text3: 'rgba(247,237,232,0.38)',
  good: '#4ADE80', warn: '#FBBF24', bad: '#F87171',
};
export const FONT = "'Figtree', system-ui, sans-serif";

const images = new Map();
const imageListeners = new Set();
// Same-origin images (through /jf), so the canvas stays untainted and can be uploaded to WebGL.
export function image(url) {
  if (!url) return null;
  let entry = images.get(url);
  if (!entry) {
    const img = new Image();
    entry = { img, ok: false, failed: false };
    img.onload = () => { entry.ok = true; imageListeners.forEach((f) => f()); };
    img.onerror = () => { entry.failed = true; };
    img.src = url;
    images.set(url, entry);
    if (images.size > 400) images.delete(images.keys().next().value);
  }
  return entry.ok ? entry.img : null;
}

export class Panel {
  constructor({ width, height, px = 1024, name = 'panel' }) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = px;
    this.canvas.height = Math.round(px * height / width);
    this.ctx = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.texture.generateMipmaps = true;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthWrite: false }),
    );
    this.mesh.name = name;
    this.mesh.renderOrder = 10;
    this.mesh.userData.panel = this;
    this.regions = [];
    this.hover = null;
    this.dirty = true;
    this.draw = () => {};
    imageListeners.add(() => { this.dirty = true; });
  }

  get w() { return this.canvas.width; }
  get h() { return this.canvas.height; }

  invalidate() { this.dirty = true; }

  // Called once per frame; repaints only when something changed.
  update() {
    if (!this.dirty || !this.mesh.visible) return;
    this.dirty = false;
    this.regions = [];
    const { ctx } = this;
    ctx.clearRect(0, 0, this.w, this.h);
    this.draw(ctx, this);
    this.texture.needsUpdate = true;
  }

  // A clickable area. `id` keeps hover stable across repaints.
  region(id, x, y, w, h, onClick, extra = {}) {
    this.regions.push({ id, x, y, w, h, onClick, ...extra });
    return this.hover === id;
  }

  hit(uv) {
    const x = uv.x * this.w;
    const y = (1 - uv.y) * this.h;
    for (let i = this.regions.length - 1; i >= 0; i--) {
      const r = this.regions[i];
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return { region: r, x, y };
    }
    return null;
  }

  setHover(id) {
    if (this.hover !== id) { this.hover = id; this.dirty = true; }
  }
}

// ---------- drawing helpers ----------
export function rrect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function fillRR(ctx, x, y, w, h, r, fill) {
  rrect(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

export function text(ctx, str, x, y, { size = 24, weight = 500, color = C.text, align = 'left', baseline = 'alphabetic', max } = {}) {
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  str = String(str ?? '');
  if (max && ctx.measureText(str).width > max) {
    while (str.length > 1 && ctx.measureText(str + '…').width > max) str = str.slice(0, -1);
    str = str.trimEnd() + '…';
  }
  ctx.fillText(str, x, y);
  return ctx.measureText(str).width;
}

// Word-wrapped paragraph; returns the y after the last line.
export function para(ctx, str, x, y, w, { size = 22, weight = 400, color = C.text2, lineHeight = 1.4, maxLines = 99 } = {}) {
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const words = String(str || '').split(/\s+/);
  let line = '';
  let lines = 0;
  const lh = size * lineHeight;
  for (let i = 0; i < words.length; i++) {
    const test = line ? `${line} ${words[i]}` : words[i];
    if (ctx.measureText(test).width > w && line) {
      lines++;
      if (lines === maxLines) {
        let last = line;
        while (last && ctx.measureText(last + '…').width > w) last = last.slice(0, -1);
        ctx.fillText(last + '…', x, y);
        return y + lh;
      }
      ctx.fillText(line, x, y);
      y += lh;
      line = words[i];
    } else line = test;
  }
  if (line) { ctx.fillText(line, x, y); y += lh; }
  return y;
}

// Image scaled to cover the box, clipped to a rounded rectangle.
export function cover(ctx, img, x, y, w, h, r = 0, focusY = 0.5) {
  ctx.save();
  rrect(ctx, x, y, w, h, r);
  ctx.clip();
  if (img) {
    const s = Math.max(w / img.width, h / img.height);
    const iw = img.width * s;
    const ih = img.height * s;
    ctx.drawImage(img, x + (w - iw) / 2, y + (h - ih) * focusY, iw, ih);
  } else {
    ctx.fillStyle = C.surface3;
    ctx.fillRect(x, y, w, h);
  }
  ctx.restore();
}

export function button(panel, id, x, y, w, h, label, onClick, { primary = false, active = false, size = 24, icon, disabled = false } = {}) {
  const { ctx } = panel;
  const hov = !disabled && panel.region(id, x, y, w, h, disabled ? null : onClick);
  let fill = primary ? C.coral : active ? 'rgba(255,107,74,0.22)' : C.surface3;
  if (hov) fill = primary ? C.coralLight : active ? 'rgba(255,107,74,0.32)' : '#3A2E2A';
  fillRR(ctx, x, y, w, h, h / 2, fill);
  if (active && !primary) { rrect(ctx, x + 1, y + 1, w - 2, h - 2, h / 2); ctx.strokeStyle = C.coral; ctx.lineWidth = 2; ctx.stroke(); }
  const color = disabled ? C.text3 : primary ? '#fff' : active ? C.coralLight : C.text;
  if (icon && !label) {
    drawIcon(ctx, icon, x + w / 2, y + h / 2, h * 0.42, color);
  } else if (icon) {
    ctx.font = `600 ${size}px ${FONT}`;
    const tw = ctx.measureText(label).width;
    const total = tw + h * 0.5 + 10;
    const sx = x + (w - total) / 2;
    drawIcon(ctx, icon, sx + h * 0.25, y + h / 2, h * 0.36, color);
    text(ctx, label, sx + h * 0.5 + 10, y + h / 2 + 1, { size, weight: 600, color, baseline: 'middle' });
  } else {
    text(ctx, label, x + w / 2, y + h / 2 + 1, { size, weight: 600, color, align: 'center', baseline: 'middle', max: w - 20 });
  }
  return hov;
}

// Simple vector icons (no icon font needed in the canvas).
export function drawIcon(ctx, name, cx, cy, s, color) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, s * 0.16);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const tri = (dx = 0, sc = 1) => {
    ctx.beginPath();
    ctx.moveTo(dx - s * 0.45 * sc, -s * 0.6 * sc);
    ctx.lineTo(dx + s * 0.6 * sc, 0);
    ctx.lineTo(dx - s * 0.45 * sc, s * 0.6 * sc);
    ctx.closePath();
    ctx.fill();
  };
  switch (name) {
    case 'play': tri(s * 0.05); break;
    case 'pause':
      ctx.fillRect(-s * 0.5, -s * 0.6, s * 0.34, s * 1.2);
      ctx.fillRect(s * 0.16, -s * 0.6, s * 0.34, s * 1.2);
      break;
    case 'back10': case 'fwd30': {
      const dir = name === 'back10' ? -1 : 1;
      ctx.beginPath();
      ctx.arc(0, 0, s * 0.62, dir < 0 ? -Math.PI * 0.35 : Math.PI * 1.35, dir < 0 ? Math.PI * 1.25 : -Math.PI * 0.25, dir > 0);
      ctx.stroke();
      const ax = dir < 0 ? -s * 0.2 : s * 0.2;
      ctx.beginPath();
      ctx.moveTo(ax, -s * 0.85); ctx.lineTo(ax + dir * s * 0.32, -s * 0.6); ctx.lineTo(ax, -s * 0.35);
      ctx.stroke();
      ctx.font = `700 ${s * 0.55}px ${FONT}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(dir < 0 ? '10' : '30', 0, s * 0.08);
      break;
    }
    case 'left': case 'right': {
      const d = name === 'left' ? 1 : -1;
      ctx.beginPath();
      ctx.moveTo(s * 0.3 * d, -s * 0.6); ctx.lineTo(-s * 0.3 * d, 0); ctx.lineTo(s * 0.3 * d, s * 0.6);
      ctx.stroke();
      break;
    }
    case 'close':
      ctx.beginPath();
      ctx.moveTo(-s * 0.5, -s * 0.5); ctx.lineTo(s * 0.5, s * 0.5);
      ctx.moveTo(s * 0.5, -s * 0.5); ctx.lineTo(-s * 0.5, s * 0.5);
      ctx.stroke();
      break;
    case 'grid':
      for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) fillRR(ctx, x * s * 0.3 - s * 0.24, y * s * 0.3 - s * 0.24, s * 0.48, s * 0.48, s * 0.1, color);
      break;
    case 'sub':
      rrect(ctx, -s * 0.7, -s * 0.5, s * 1.4, s, s * 0.18); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-s * 0.4, s * 0.1); ctx.lineTo(s * 0.05, s * 0.1); ctx.moveTo(s * 0.2, s * 0.1); ctx.lineTo(s * 0.4, s * 0.1); ctx.stroke();
      break;
    case 'audio':
      ctx.beginPath();
      ctx.moveTo(-s * 0.6, -s * 0.2); ctx.lineTo(-s * 0.3, -s * 0.2); ctx.lineTo(s * 0.05, -s * 0.55); ctx.lineTo(s * 0.05, s * 0.55); ctx.lineTo(-s * 0.3, s * 0.2); ctx.lineTo(-s * 0.6, s * 0.2); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.arc(s * 0.1, 0, s * 0.35, -0.8, 0.8); ctx.stroke();
      ctx.beginPath(); ctx.arc(s * 0.1, 0, s * 0.62, -0.8, 0.8); ctx.stroke();
      break;
    case 'expand':
      ctx.beginPath();
      ctx.moveTo(-s * 0.6, -s * 0.2); ctx.lineTo(-s * 0.6, -s * 0.6); ctx.lineTo(-s * 0.2, -s * 0.6);
      ctx.moveTo(s * 0.6, s * 0.2); ctx.lineTo(s * 0.6, s * 0.6); ctx.lineTo(s * 0.2, s * 0.6);
      ctx.moveTo(s * 0.2, -s * 0.6); ctx.lineTo(s * 0.6, -s * 0.6); ctx.lineTo(s * 0.6, -s * 0.2);
      ctx.moveTo(-s * 0.2, s * 0.6); ctx.lineTo(-s * 0.6, s * 0.6); ctx.lineTo(-s * 0.6, s * 0.2);
      ctx.stroke();
      break;
    case 'globe':
      ctx.beginPath(); ctx.arc(0, 0, s * 0.6, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(0, 0, s * 0.25, s * 0.6, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-s * 0.6, 0); ctx.lineTo(s * 0.6, 0); ctx.stroke();
      break;
    case 'next':
      tri(-s * 0.15, 0.85);
      ctx.fillRect(s * 0.4, -s * 0.5, s * 0.18, s);
      break;
    case 'gear':
      ctx.beginPath(); ctx.arc(0, 0, s * 0.3, 0, Math.PI * 2); ctx.stroke();
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        ctx.beginPath(); ctx.moveTo(Math.cos(a) * s * 0.45, Math.sin(a) * s * 0.45); ctx.lineTo(Math.cos(a) * s * 0.65, Math.sin(a) * s * 0.65); ctx.stroke();
      }
      break;
    case 'home':
      ctx.beginPath();
      ctx.moveTo(-s * 0.6, -s * 0.05); ctx.lineTo(0, -s * 0.6); ctx.lineTo(s * 0.6, -s * 0.05);
      ctx.moveTo(-s * 0.42, -s * 0.2); ctx.lineTo(-s * 0.42, s * 0.55); ctx.lineTo(s * 0.42, s * 0.55); ctx.lineTo(s * 0.42, -s * 0.2);
      ctx.stroke();
      break;
    default:
      ctx.beginPath(); ctx.arc(0, 0, s * 0.3, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

// The Coral glyph as a Path2D (from the Coral app's logo, 24x24 viewBox).
export const GLYPH = new Path2D('M11.583 0.233947C11.4203 0.338115 11.2797 0.473398 11.1695 0.632029C11.0592 0.79066 10.9813 0.969514 10.9403 1.15832C10.8993 1.34713 10.8961 1.54217 10.9307 1.73225C10.9653 1.92233 11.0371 2.1037 11.142 2.26595C13.568 6.02395 14.141 8.85795 13.892 11.3409C12.888 16.0969 10.705 17.0619 8.798 17.0619C6.935 17.0619 7.434 13.9969 8.834 13.0999C9.67 12.5779 10.74 12.2389 11.562 12.2389C12.376 12.2389 13.036 11.5809 13.036 10.7689C13.036 9.95695 12.376 9.29895 11.562 9.29895C10.602 9.29895 9.661 9.50095 8.782 9.84395C8.962 8.99695 9.028 8.08195 8.796 7.10895C8.444 5.63195 7.429 4.21995 5.668 2.85195C5.3595 2.612 4.96844 2.50421 4.58057 2.5522C4.19271 2.60019 3.83971 2.80005 3.599 3.10795C3.099 3.74795 3.215 4.67195 3.858 5.17095C5.293 6.28495 5.766 7.10995 5.928 7.78895C6.09 8.46795 5.96 9.19595 5.635 10.1969C5.219 11.5459 4.735 12.7499 4.525 13.9049C4.42 14.4729 4.411 15.0919 4.385 15.5849C3.351 14.5789 2.947 13.2489 2.947 11.3059C2.947 10.4949 2.287 9.83595 1.473 9.83595C1.2797 9.83555 1.08823 9.87328 0.909534 9.94698C0.730839 10.0207 0.568433 10.1289 0.431613 10.2654C0.294793 10.402 0.186245 10.5642 0.112183 10.7427C0.0381215 10.9213 0 11.1127 0 11.3059C0 13.9599 0.776 16.4849 2.855 18.1689C4.738 19.9619 9.525 19.2989 9.525 22.1789C9.525 22.9909 10.715 23.3869 11.529 23.3869C12.363 23.3869 13.414 22.8289 13.414 22.1789C13.414 18.9119 16.857 16.9259 22.524 16.9349C22.7174 16.9357 22.909 16.8984 23.0879 16.825C23.2668 16.7516 23.4295 16.6436 23.5666 16.5072C23.7037 16.3709 23.8126 16.2088 23.887 16.0303C23.9613 15.8518 23.9997 15.6603 24 15.4669C24.0004 15.2737 23.9627 15.0822 23.889 14.9035C23.8153 14.7248 23.7071 14.5624 23.5705 14.4256C23.434 14.2887 23.2718 14.1802 23.0932 14.1061C22.9147 14.0321 22.7233 13.9939 22.53 13.9939C22.1433 13.9946 21.764 14.0063 21.392 14.0289C22.026 12.5389 22.307 10.8989 22.249 9.12595C22.2352 8.73591 22.0671 8.36731 21.7818 8.10107C21.4964 7.83483 21.1171 7.69272 20.727 7.70595C20.5338 7.71176 20.3436 7.75564 20.1673 7.83507C19.991 7.9145 19.8322 8.02792 19.6998 8.16883C19.5674 8.30974 19.4642 8.47538 19.3959 8.65627C19.3276 8.83715 19.2957 9.02972 19.302 9.22295C19.378 11.5429 19.292 13.6159 17.562 14.7079C17.072 15.0179 16.5 15.2879 15.958 15.2879C16.378 14.1429 16.696 12.9349 16.827 11.6329C16.91 10.8029 16.918 9.81495 16.824 9.04795C16.676 7.85995 16.499 6.51295 16.95 5.49795C17.355 4.62395 18.263 4.25795 19.595 4.25795C20.409 4.25795 21.068 3.59895 21.068 2.78795C21.068 1.97695 20.409 1.31795 19.595 1.31795C17.615 1.31795 16.114 2.35995 15.263 3.61795C14.7825 2.60113 14.2339 1.6179 13.621 0.674947C13.4092 0.346562 13.0756 0.115743 12.6936 0.0332339C12.3116 -0.0492752 11.9125 0.0232794 11.584 0.234947Z');

export function drawGlyph(ctx, x, y, size) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 24, size / 24);
  const g = ctx.createLinearGradient(0, 0, 0, 24);
  g.addColorStop(0, C.coralLight);
  g.addColorStop(1, '#FF5A3C');
  ctx.fillStyle = g;
  ctx.fill(GLYPH);
  ctx.restore();
}

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
