// The tailnet as this machine sees it: `tailscale status --json`, no API key needed.
// Devices other people shared with you are listed separately (they have no MagicDNS name here).
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./http');

const PICTURES = path.join(__dirname, '..', 'public', 'devices');

const TAILSCALE = process.env.TAILSCALE || 'tailscale';
const CACHE_MS = 10000;
const NEVER = '0001-01-01T00:00:00Z';

let cached = null;

const time = (value) => (value && value !== NEVER ? value : null);

function machine(node, self) {
  const dnsName = (node.DNSName || '').replace(/\.$/, '');
  const name = dnsName.split('.')[0] || node.HostName || '?';
  return {
    id: node.ID,
    // Tailscale's admin page names machines by their MagicDNS name, not the OS host name
    // (iPhones all call themselves "localhost").
    name,
    // A picture named after the machine, like the server switcher's (public/devices/<name>.png).
    picture: /^[\w.-]+$/.test(name) && fs.existsSync(path.join(PICTURES, `${name}.png`)) ? `/devices/${name}.png` : null,
    hostName: node.HostName || '',
    dnsName,
    os: node.OS || '',
    addresses: node.TailscaleIPs || [],
    online: self ? true : Boolean(node.Online),
    lastSeen: self ? null : time(node.LastSeen),
    keyExpiry: time(node.KeyExpiry),
    expired: Boolean(node.Expired),
    // A direct connection has a current endpoint; otherwise traffic goes through a DERP relay.
    connection: self ? 'self' : node.CurAddr ? 'direct' : node.Online && node.Relay ? 'relay' : null,
    relay: node.Relay || '',
    exitNode: Boolean(node.ExitNode),
    exitNodeOption: Boolean(node.ExitNodeOption),
    created: time(node.Created),
    self: Boolean(self),
    shared: !self && !dnsName,
  };
}

async function status() {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const result = await run(TAILSCALE, ['status', '--json'], { timeout: 10000 });
  if (!result.ok) {
    const missing = result.code === 'ENOENT';
    return { available: false, error: missing ? 'Tailscale isn’t installed on this machine.' : result.stderr || 'tailscale status failed' };
  }
  const data = JSON.parse(result.stdout);
  const machines = [
    machine(data.Self, true),
    ...Object.values(data.Peer || {}).map((peer) => machine(peer, false)),
  ];
  const value = {
    available: true,
    state: data.BackendState,
    tailnet: data.CurrentTailnet?.Name || '',
    dnsSuffix: data.MagicDNSSuffix || '',
    version: (data.Version || '').split('-')[0],
    health: data.Health || [],
    machines,
  };
  cached = { at: Date.now(), value };
  return value;
}

module.exports = { status };
