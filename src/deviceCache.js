import { reactive } from 'vue';
import { getJson } from './api.js';

// Devices the pages already know about, so the Devices list and a device's page show at once
// (saved devices from devices.json) while live details load per device.
export const devices = reactive({
  saved: null,      // [{ id, kind, name, image, model, web }]
  summary: {},      // id -> live summary (online, battery, features, ...)
  loading: {},      // id -> true while its summary loads
  extra: [],        // devices adb found that aren't saved
});

export async function loadSaved() {
  try {
    devices.saved = await getJson('/api/devices/saved');
  } catch {
    devices.saved ||= [];
  }
  return devices.saved;
}

export async function loadSummary(id) {
  devices.loading[id] = true;
  try {
    devices.summary[id] = await getJson(`/api/devices/${encodeURIComponent(id)}/summary`);
  } catch (err) {
    devices.summary[id] = { ...(devices.summary[id] || {}), id, online: false, error: err.message, failed: true };
  } finally {
    devices.loading[id] = false;
  }
  return devices.summary[id];
}

// Everything adb sees too, to pick up devices that aren't saved.
export async function loadUnsaved() {
  const all = await getJson('/api/devices').catch(() => null);
  if (!all) return;
  const known = new Set((devices.saved || []).map((d) => d.id));
  for (const d of all) devices.summary[d.id] = d;
  devices.extra = all.filter((d) => !known.has(d.id));
}

// A device as the pages show it: saved info overlaid with whatever live summary has arrived.
export function deviceView(id) {
  const base = (devices.saved || []).find((d) => d.id === id) || devices.extra.find((d) => d.id === id) || { id, name: id };
  return { ...base, ...(devices.summary[id] || {}) };
}
