<script setup>
import { onMounted, onUnmounted, ref } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

// A device's shell (`adb shell`, or ssh for an Apple TV) through the terminal WebSocket (server/terminal.js, ?device=),
// or with `query` any other one-off shell it offers (?ssh=<LAN address>&user=… from the Network page).
// Unlike the main terminal there's no tmux: the shell ends when you leave the page.
const props = defineProps({
  device: { type: String, default: '' },
  query: { type: Object, default: null },
  label: { type: String, default: 'adb shell' },
});

const host = ref(null);
const connected = ref(false);
const ended = ref(false);
const term = new Terminal({
  cursorBlink: true,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
  fontSize: 13,
  lineHeight: 1.1,
  scrollback: 5000,
  theme: {
    background: '#181717', foreground: '#f7f5f4', cursor: '#f7f5f4', cursorAccent: '#181717', selectionBackground: '#444342',
    black: '#2a2926', red: '#e26a5f', green: '#5cbf7c', yellow: '#e0a83e', blue: '#7aa2ea', magenta: '#c792ea', cyan: '#5fc4c4', white: '#d6d4cd',
    brightBlack: '#77736b', brightRed: '#f08a80', brightGreen: '#7fd69b', brightYellow: '#f0c46a', brightBlue: '#9dbcf2', brightMagenta: '#dcabf5', brightCyan: '#86dada', brightWhite: '#ffffff',
  },
});
const fit = new FitAddon();
term.loadAddon(fit);
let ws = null;
let observer;

function send(message) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function connect() {
  ended.value = false;
  term.reset();
  const params = new URLSearchParams({ ...(props.query || { device: props.device }), cols: term.cols, rows: term.rows });
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminal?${params}`);
  ws.onopen = () => { connected.value = true; term.focus(); };
  ws.onmessage = (e) => term.write(e.data);
  ws.onclose = () => { connected.value = false; ended.value = true; };
}

term.onData((data) => send({ type: 'input', data }));
term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));

onMounted(() => {
  term.open(host.value);
  fit.fit();
  observer = new ResizeObserver(() => requestAnimationFrame(() => fit.fit()));
  observer.observe(host.value);
  connect();
});

onUnmounted(() => {
  observer?.disconnect();
  ws?.close();
  term.dispose();
});
</script>

<template>
  <div class="device-term">
    <div class="bar">
      <span class="small"><span class="sdot" :class="connected ? 'up' : 'down'"></span> {{ label }}</span>
      <MkdButton size="sm" v-if="ended" @click="connect">Reconnect</MkdButton>
    </div>
    <div ref="host" class="screen" @click="term.focus()"></div>
  </div>
</template>

<style scoped>
.device-term { display: flex; flex-direction: column; gap: 8px; height: calc(100vh - var(--nav-space) - 260px); min-height: 360px; }
.bar { display: flex; align-items: center; justify-content: space-between; }
.bar .small { display: inline-flex; align-items: center; gap: 7px; color: var(--muted); }
.screen { flex: 1; min-height: 0; padding: 10px; border-radius: var(--r); background: #181717; overflow: hidden; }
</style>
