// The local network: find what's on it (a ping sweep plus the kernel's ARP table) and work
// out what each device is from its MAC vendor, names (reverse DNS, mDNS, NetBIOS) and a handful
// of telling ports. Then actions on one device: ping, port scans, ssh, web pages, Wake-on-LAN.
//
// Only addresses inside this machine's own LAN subnets are ever touched, and every command gets
// its arguments as a list (no shell).
const dgram = require('node:dgram');
const dns = require('node:dns').promises;
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { HttpError, readJson, run } = require('./http');
const state = require('./state');

const NMAP = process.env.NMAP || 'nmap';
const MAC_PREFIXES = process.env.NMAP_MAC_PREFIXES || '/usr/share/nmap/nmap-mac-prefixes';
const DEVICES_CONFIG = process.env.DEVICES_CONFIG || path.join(__dirname, '..', 'devices.json');
const STATE_FILE = 'lan.json';
// Interfaces that are not the LAN: containers, VPNs, bridges.
const SKIP_INTERFACE = /^(lo|docker|br-|veth|tailscale|virbr|vmnet|wg|tun|tap|zt|lxc|cni|flannel)/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const USER = /^[a-z_][\w.-]{0,31}$/i;

// Ports that say what a device is, checked on every device during a scan.
const PROBE_PORTS = {
  21: 'FTP', 22: 'SSH', 23: 'Telnet', 53: 'DNS', 80: 'HTTP', 139: 'NetBIOS', 443: 'HTTPS', 445: 'SMB',
  515: 'LPD printer', 548: 'AFP', 554: 'RTSP (camera)', 631: 'IPP printer', 1400: 'Sonos', 1883: 'MQTT',
  3389: 'Remote Desktop', 5000: 'UPnP / web', 5555: 'ADB', 5900: 'VNC', 7000: 'AirPlay', 8008: 'Google Cast',
  8009: 'Google Cast', 8080: 'HTTP (8080)', 8096: 'Jellyfin', 8123: 'Home Assistant', 8443: 'HTTPS (8443)',
  9100: 'Printer (raw)', 9295: 'PS Remote Play', 32400: 'Plex', 62078: 'iPhone / iPad sync',
};
// Ports that usually serve a web page, in the order they're worth showing.
const WEB_PORTS = [80, 443, 8080, 8443, 8000, 8008, 8096, 8123, 3000, 5000, 9000, 81, 8888, 32400];
const TLS_PORTS = new Set([443, 8443]);

// ---------- addresses ----------

const toInt = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const fromInt = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');
const maskOf = (bits) => (bits ? (0xffffffff << (32 - bits)) >>> 0 : 0);
const netOf = (ip, bits) => (toInt(ip) & maskOf(bits)) >>> 0;

// This machine's LAN subnets (wired and Wi-Fi on the same /24 count once). Never more than a /22:
// a big corporate subnet shouldn't turn into a sweep of 65 000 addresses.
function networks() {
  const found = [];
  for (const [iface, addresses] of Object.entries(os.networkInterfaces())) {
    if (SKIP_INTERFACE.test(iface)) continue;
    for (const a of addresses || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const bits = Math.max(Number(a.cidr.split('/')[1]) || 24, 22);
      const base = netOf(a.address, bits);
      const same = found.find((n) => n.base === base && n.bits === bits);
      if (same) {
        same.interfaces.push(iface);
        same.addresses.push(a.address);
        continue;
      }
      found.push({
        cidr: `${fromInt(base)}/${bits}`, base, bits, broadcast: fromInt((base | ~maskOf(bits)) >>> 0),
        interfaces: [iface], addresses: [a.address], mac: a.mac,
      });
    }
  }
  return found;
}

function onLan(ip) {
  return IPV4.test(ip) && networks().some((n) => netOf(ip, n.bits) === n.base);
}

// 10/8, 172.16/12 and 192.168/16: for addresses on another server's LAN, which this machine
// can't check against its own subnets.
function isPrivateIp(ip) {
  if (!IPV4.test(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function lanTarget(ip) {
  if (!onLan(ip)) throw new HttpError(400, 'not an address on this machine’s local network');
  return ip;
}

async function gateway() {
  const result = await run('ip', ['-4', 'route', 'show', 'default'], { timeout: 5000 });
  return result.stdout.match(/via (\S+)/)?.[1] || null;
}

// ---------- names this dashboard already knows ----------

// devices.json entries with a LAN address, ssh aliases (~/.ssh/config) that point at one, and
// tailnet peers that talk to this machine straight over the LAN.
async function knownNames() {
  const names = new Map();
  try {
    for (const c of JSON.parse(fs.readFileSync(DEVICES_CONFIG, 'utf8'))) {
      const ip = String(c.address || '').split(':')[0];
      if (IPV4.test(ip)) names.set(ip, { name: c.name, image: c.image || null, source: 'Devices' });
    }
  } catch {}
  for (const [ip, alias] of sshAliases()) {
    if (!names.has(ip)) names.set(ip, { name: alias, source: 'ssh config', sshAlias: alias });
    else names.get(ip).sshAlias = alias;
  }
  const result = await run(process.env.TAILSCALE || 'tailscale', ['status', '--json'], { timeout: 8000 });
  if (result.ok) {
    try {
      for (const peer of Object.values(JSON.parse(result.stdout).Peer || {})) {
        const ip = (peer.CurAddr || '').split(':')[0];
        const name = (peer.DNSName || '').split('.')[0] || peer.HostName;
        if (IPV4.test(ip) && name && !names.has(ip)) names.set(ip, { name, source: 'Tailscale', tailscale: peer.TailscaleIPs?.[0] || '' });
      }
    } catch {}
  }
  return names;
}

// ssh aliases (~/.ssh/config "Host") whose HostName is a LAN address: ip -> alias. They carry
// the right user and key, so ssh to such a device goes through the alias.
function sshAliases() {
  const aliases = new Map();
  try {
    let hosts = [];
    for (const line of fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8').split('\n')) {
      const [key, ...rest] = line.trim().split(/\s+/);
      if (/^host$/i.test(key)) hosts = rest.filter((h) => !/[*?]/.test(h));
      else if (/^hostname$/i.test(key) && IPV4.test(rest[0]) && hosts.length && !aliases.has(rest[0])) aliases.set(rest[0], hosts[0]);
    }
  } catch {}
  return aliases;
}

// ---------- MAC vendors (nmap's list) ----------

let vendors = null;
function vendor(mac) {
  if (!mac) return '';
  if (!vendors) {
    vendors = new Map();
    try {
      for (const line of fs.readFileSync(MAC_PREFIXES, 'utf8').split('\n')) {
        const space = line.indexOf(' ');
        if (space > 0 && line[0] !== '#') vendors.set(line.slice(0, space).toUpperCase(), line.slice(space + 1).trim());
      }
    } catch {}
  }
  const hex = mac.replace(/[^0-9a-f]/gi, '').toUpperCase();
  return vendors.get(hex.slice(0, 9)) || vendors.get(hex.slice(0, 7)) || vendors.get(hex.slice(0, 6)) || '';
}

// Phones and newer laptops make up a MAC per network ("private address"): bit 2 of the first byte.
const randomMac = (mac) => Boolean(mac) && (parseInt(mac.slice(0, 2), 16) & 2) === 2;

// ---------- small network probes ----------

const withTimeout = (promise, ms, fallback) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(fallback), ms))]);

// 'open', 'closed' (refused: the device is there, nothing listens) or 'filtered' (no answer).
function tcpProbe(ip, port, ms = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.setTimeout(ms, () => done('filtered'));
    socket.once('connect', () => done('open'));
    socket.once('error', (err) => done(err.code === 'ECONNREFUSED' ? 'closed' : 'filtered'));
  });
}

// The first line a server sends on connect (ssh: "SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3").
function banner(ip, port, ms = 2500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    let data = '';
    const done = () => { socket.destroy(); resolve(data.split(/\r?\n/)[0].trim()); };
    socket.setTimeout(ms, done);
    socket.on('data', (chunk) => { data += chunk; if (data.includes('\n')) done(); });
    socket.once('error', done);
    socket.once('end', done);
  });
}

async function reverseDns(ip) {
  const names = await withTimeout(dns.reverse(ip).catch(() => []), 1500, []);
  return names[0] || '';
}

// --- DNS packets, for mDNS ---

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.').map((label) => {
    const bytes = Buffer.from(label);
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function dnsQuery(id, name, type) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header, encodeName(name), tail]);
}

function readName(buf, offset, depth = 0) {
  const labels = [];
  let pos = offset;
  let end = null;
  while (pos < buf.length && depth < 20) {
    const len = buf[pos];
    if (len === 0) { pos += 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (end === null) end = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1];
      depth += 1;
      continue;
    }
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next: end ?? pos };
}

// Every record of a DNS answer: PTR/SRV/TXT/A decoded, the rest skipped.
function dnsRecords(buf) {
  const records = [];
  try {
    const counts = [buf.readUInt16BE(4), buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)];
    let pos = 12;
    for (let i = 0; i < counts[0]; i += 1) pos = readName(buf, pos).next + 4;
    const total = counts[1] + counts[2] + counts[3];
    for (let i = 0; i < total && pos < buf.length; i += 1) {
      const { name, next } = readName(buf, pos);
      const type = buf.readUInt16BE(next);
      const length = buf.readUInt16BE(next + 8);
      const start = next + 10;
      let data = null;
      if (type === 12) data = readName(buf, start).name;
      else if (type === 33) data = { port: buf.readUInt16BE(start + 4), target: readName(buf, start + 6).name };
      else if (type === 1) data = [...buf.subarray(start, start + 4)].join('.');
      else if (type === 16) {
        data = [];
        for (let p = start; p < start + length;) {
          const len = buf[p];
          data.push(buf.toString('utf8', p + 1, p + 1 + len));
          p += 1 + len;
        }
      }
      records.push({ name, type, data });
      pos = start + length;
    }
  } catch {}
  return records;
}

// Service types whose instance names are what people call the device ("Living Room TV").
const NAMED_SERVICES = ['_googlecast._tcp', '_airplay._tcp', '_companion-link._tcp', '_hap._tcp', '_raop._tcp',
  '_spotify-connect._tcp', '_ipp._tcp', '_printer._tcp', '_smb._tcp', '_sonos._tcp', '_amzn-wplay._tcp', '_androidtvremote2._tcp'];

// Asks the device itself over mDNS ("legacy unicast" to its port 5353, so it answers just us):
// its own name, the services it advertises, what it calls itself in them and, if it says, its model.
function mdns(ip, ms = 1800) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const records = [];
    const asked = new Set();
    let id = 10;
    const ask = (name, type) => {
      if (asked.has(`${name}/${type}`)) return;
      asked.add(`${name}/${type}`);
      socket.send(dnsQuery(id++, name, type), 5353, ip, () => {});
    };
    const reversed = `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
    const hostOf = () => records.find((r) => r.type === 12 && r.name === reversed)?.data
      || records.find((r) => r.type === 1 && r.data === ip)?.name || '';
    const typesOf = () => [...new Set([
      ...records.filter((r) => r.type === 12 && r.name === '_services._dns-sd._udp.local').map((r) => r.data.replace(/\.local$/, '')),
      ...records.filter((r) => r.type === 12 && /^_[\w-]+\._(tcp|udp)\.local$/.test(r.name) && r.data.endsWith(r.name)).map((r) => r.name.replace(/\.local$/, '')),
    ])];
    const finish = () => {
      try { socket.close(); } catch {}
      const txt = (key) => {
        for (const r of records) {
          const entry = r.type === 16 && r.data.find((t) => t.toLowerCase().startsWith(`${key.toLowerCase()}=`));
          if (entry) return entry.slice(key.length + 1);
        }
        return '';
      };
      // Instance names by service type, in NAMED_SERVICES order.
      const instances = [];
      for (const type of NAMED_SERVICES) {
        for (const r of records) {
          if (r.type === 12 && r.name === `${type}.local` && r.data.endsWith(`.${type}.local`)) {
            const name = r.data.slice(0, -`.${type}.local`.length).replace(/^[0-9A-F]{12}@/, '');
            if (name && !instances.includes(name)) instances.push(name);
          }
        }
      }
      resolve({
        host: hostOf().replace(/\.local$/, ''),
        services: typesOf(),
        friendly: txt('fn') || instances[0] || '',
        model: txt('model') || txt('md') || txt('am') || txt('usb_MDL') || txt('ty') || txt('product'),
      });
    };
    socket.on('error', finish);
    socket.on('message', (msg) => {
      records.push(...dnsRecords(msg));
      // Once we know its name: Apple devices describe themselves in _device-info.
      const host = hostOf();
      if (host) ask(`${host.replace(/\.local$/, '')}._device-info._tcp.local`, 16);
      for (const type of typesOf()) if (NAMED_SERVICES.includes(type)) ask(`${type}.local`, 12);
      // Google Cast puts the friendly name (fn=) in the instance's TXT record.
      for (const r of records) if (r.type === 12 && r.name === '_googlecast._tcp.local') ask(r.data, 16);
    });
    socket.bind(0, () => {
      ask(reversed, 12);
      ask('_services._dns-sd._udp.local', 12);
      // Some devices list only one of their services per answer, so ask for the telling ones directly too.
      for (const type of NAMED_SERVICES) ask(`${type}.local`, 12);
      // A second round for devices that drop queries arriving in a burst.
      setTimeout(() => {
        for (const type of NAMED_SERVICES) socket.send(dnsQuery(id++, `${type}.local`, 12), 5353, ip, () => {});
      }, 700);
      setTimeout(finish, ms);
    });
  });
}

// The NetBIOS name of a Windows PC or Samba server (UDP 137, node status request).
function netbios(ip, ms = 1200) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = (name = '') => { try { socket.close(); } catch {} resolve(name); };
    const query = Buffer.alloc(50);
    query.writeUInt16BE(0x4d4b, 0);
    query.writeUInt16BE(1, 4);
    query[12] = 0x20;
    // "*" padded with NULs, in NetBIOS' half-byte encoding.
    const raw = Buffer.alloc(16);
    raw[0] = 0x2a;
    for (let i = 0; i < 16; i += 1) {
      query[13 + i * 2] = 0x41 + (raw[i] >> 4);
      query[14 + i * 2] = 0x41 + (raw[i] & 0x0f);
    }
    query.writeUInt16BE(0x21, 46);
    query.writeUInt16BE(1, 48);
    socket.on('error', () => finish());
    socket.on('message', (msg) => {
      try {
        const count = msg[56];
        for (let i = 0; i < count; i += 1) {
          const at = 57 + i * 18;
          const name = msg.toString('latin1', at, at + 15).trim();
          const suffix = msg[at + 15];
          const group = msg.readUInt16BE(at + 16) & 0x8000;
          if (suffix === 0 && !group && name) return finish(name);
        }
      } catch {}
      finish();
    });
    socket.send(query, 137, ip, () => {});
    setTimeout(() => finish(), ms);
  });
}

// A web page's status, title and server, without following redirects.
function webPage(ip, port, ms = 3000) {
  const tls = TLS_PORTS.has(port);
  const url = `${tls ? 'https' : 'http'}://${ip}${(tls && port === 443) || (!tls && port === 80) ? '' : `:${port}`}/`;
  return new Promise((resolve) => {
    const req = (tls ? https : http).get(url, { timeout: ms, rejectUnauthorized: false, headers: { 'User-Agent': 'mkd-dashboard' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 65536) res.destroy();
      });
      const done = () => {
        const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim() || '';
        resolve({ port, url, status: res.statusCode, title, server: res.headers.server || '', location: res.headers.location || '' });
      };
      res.on('end', done);
      res.on('close', done);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ port, url, error: err.message }));
  });
}

// ---------- what is it? ----------

// "Vestel Elektronik San ve Tic. A.S." -> "Vestel Elektronik": the maker's first words, without
// legal and generic suffixes.
const VENDOR_NOISE = /^(co\.?,?|corp\.?|corporation|inc\.?|ltd\.?|limited|llc|gmbh|ag|s\.?a\.?|a\.?s\.?|b\.?v\.?|pte\.?|plc|technology|technologies|electronics?|electronic|communications?|international|holdings?|group|company|singapore|san|ve|tic\.?|&|and)$/i;
function shortVendor(vendor) {
  const words = vendor.replace(/[(),]/g, ' ').split(/\s+/).filter((w) => w && !VENDOR_NOISE.test(w));
  return words.slice(0, 2).join(' ') || vendor;
}

const has = (d, ...ports) => ports.some((p) => (d.seenPorts || d.ports).includes(p));
const service = (d, ...names) => names.some((n) => d.services.includes(n));

function classify(d) {
  const v = d.vendor;
  const m = d.model;
  const names = `${d.knownName} ${d.friendly} ${d.mdnsName} ${d.dnsName} ${d.netbios}`.toLowerCase();
  if (d.self) return ['server', 'This machine'];
  if (d.gateway) return ['router', 'Router'];
  // Apple TVs give a model ("AppleTV11,1") or only a board id ("J255AP"). iPads use J… board ids
  // too, so a board id counts only after the names had their say. HomePods are "AudioAccessory".
  if (/AppleTV/i.test(m) || names.includes('apple-tv') || names.includes('appletv') || names.includes('apple tv')) return ['tv', 'Apple TV'];
  if (/AudioAccessory/i.test(m) || names.includes('homepod')) return ['speaker', 'HomePod'];
  if (/\b(ps[345]|playstation)\b/.test(names)) return ['console', 'PlayStation'];
  if (/iPhone/i.test(m) || names.includes('iphone')) return ['phone', 'iPhone'];
  if (/iPad/i.test(m) || names.includes('ipad')) return ['tablet', 'iPad'];
  if (/Mac|MacBook|iMac/i.test(m) || names.includes('macbook') || names.includes('imac')) return ['computer', 'Mac'];
  // An Apple TV is an AirPlay receiver; an iPad (also a J… board, also port 62078) isn't.
  if (/^J\d+[a-z]*AP$/i.test(m) && (has(d, 7000) || service(d, '_airplay._tcp'))) return ['tv', 'Apple TV'];
  if (has(d, 62078)) return ['phone', 'iPhone or iPad'];
  if (has(d, 9295) || /Sony Interactive/i.test(v)) return ['console', 'PlayStation'];
  if (/Nintendo/i.test(v)) return ['console', 'Nintendo console'];
  if (/Microsoft/i.test(v) && !has(d, 3389, 445)) return ['console', 'Xbox or Microsoft device'];
  if (/Nest (Mini|Audio|Hub)|Google Home/i.test(m)) return ['speaker', m];
  if (has(d, 8008, 8009) || service(d, '_googlecast._tcp')) return ['tv', /Chromecast|TV/i.test(m) ? m : 'Chromecast / Google TV'];
  if (/Roku/i.test(v)) return ['tv', 'Roku'];
  if (/Samsung|LG Electronics|TCL|Hisense|Vizio|Philips/i.test(v) && has(d, 8001, 8002, 3000, 1925, 7000)) return ['tv', 'Smart TV'];
  if (has(d, 9100, 631, 515) || service(d, '_ipp._tcp', '_printer._tcp', '_pdl-datastream._tcp')) return ['printer', 'Printer'];
  if (has(d, 1400) || /Sonos/i.test(v)) return ['speaker', 'Sonos speaker'];
  if (/Hikvision|Dahua|Reolink|Axis|Amcrest|Wyze|Hanwha|Foscam/i.test(v) || (has(d, 554) && !has(d, 22, 445))) return ['camera', 'Camera'];
  if (/(^|\s)(RT|GT|TUF|ZenWiFi|RP)-[A-Z0-9]|\b(archer|deco|orbi|unifi|eero)\b/i.test(`${d.knownName} ${d.friendly} ${d.mdnsName} ${d.dnsName}`)
    || (/Ubiquiti/i.test(v) && has(d, 22, 80, 443))) return ['router', 'Router / access point'];
  if (/Raspberry Pi/i.test(v)) return ['server', 'Raspberry Pi'];
  if (/Synology|QNAP|Western Digital|Buffalo|Asustor/i.test(v)) return ['nas', 'NAS'];
  if (has(d, 3389) || (d.netbios && has(d, 445) && !/Samba|Linux/i.test(d.sshBanner))) return ['computer', 'Windows PC'];
  if (service(d, '_airplay._tcp', '_raop._tcp') && /Apple/i.test(v)) return ['speaker', 'AirPlay device'];
  if (has(d, 5555)) return ['phone', 'Android (ADB open)'];
  if (service(d, '_hap._tcp')) return ['iot', 'HomeKit accessory'];
  if (/Espressif|Tuya|Shelly|Signify|Philips Lighting|IKEA|Sonoff|ITEAD|Amazon|Google|Nest|Ecobee|Wiz|LIFX|Xiaomi|Meross|TP-LINK|Tp-link/i.test(v) && !has(d, 22)) {
    return ['iot', /Amazon/i.test(v) ? 'Amazon device (Echo, Fire TV…)' : /Google|Nest/i.test(v) ? 'Google / Nest device' : 'Smart home device'];
  }
  if (has(d, 22) && /Ubuntu|Debian|Raspbian|Linux|Fedora|Arch/i.test(d.sshBanner)) return ['server', 'Linux machine'];
  if (has(d, 22)) return ['server', 'SSH server'];
  if (has(d, 445, 548) || service(d, '_smb._tcp', '_afpovertcp._tcp')) return ['computer', 'Computer (file sharing)'];
  if (/Apple/i.test(v)) return ['phone', 'Apple device'];
  if (has(d, 80, 443, 8080)) return ['iot', 'Device with a web interface'];
  if (randomMac(d.mac)) return ['phone', 'Phone, tablet or laptop (private MAC)'];
  if (v) return ['unknown', `${shortVendor(v)} device`];
  return ['unknown', 'Unknown device'];
}

// The friendliest name we have, never just the vendor.
function autoName(d, known) {
  // Not "_gateway" (systemd's made-up name) or a UUID (Google devices' mDNS host names).
  const clean = (name) => (name.startsWith('_') || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name) ? '' : name.replace(/\.(local|lan|home|localdomain|home\.arpa)$/i, ''));
  return known?.name || d.friendly || clean(d.mdnsName) || d.netbios || clean(d.dnsName) || '';
}

// Devices answer mDNS and keep ports open only some of the time (a sleeping phone, a speaker
// that missed the query), so what an earlier scan learned stays unless a newer scan says otherwise.
// `ports` is what's open now; `seenPorts` everything ever seen open, which classify() uses.
const STICKY = ['friendly', 'mdnsName', 'model', 'netbios', 'dnsName', 'sshBanner'];
function merge(before, fresh) {
  const d = { ...fresh };
  if (before && (before.mac || '') === (fresh.mac || '')) {
    for (const field of STICKY) d[field] = fresh[field] || before[field] || '';
    d.services = [...new Set([...(fresh.services || []), ...(before.services || [])])];
    d.seenPorts = [...new Set([...fresh.ports, ...(before.seenPorts || before.ports || [])])].sort((a, b) => a - b);
  } else {
    d.seenPorts = fresh.ports;
  }
  [d.kind, d.kindLabel] = classify(d);
  return d;
}

async function identify(ip, mac, extra = {}) {
  const portList = Object.keys(PROBE_PORTS).map(Number);
  const [states, dnsName, info, nb] = await Promise.all([
    Promise.all(portList.map((p) => tcpProbe(ip, p))),
    reverseDns(ip),
    mdns(ip),
    netbios(ip),
  ]);
  const ports = portList.filter((p, i) => states[i] === 'open');
  const d = {
    ip, mac: mac || '', vendor: vendor(mac), randomMac: randomMac(mac),
    dnsName, mdnsName: info.host, friendly: info.friendly, netbios: nb, services: info.services, model: info.model,
    ports, answers: states.some((s) => s !== 'filtered'),
    sshBanner: ports.includes(22) ? await banner(ip, 22) : '',
    ...extra,
  };
  [d.kind, d.kindLabel] = classify(d);
  return d;
}

// ---------- scanning ----------

const saved = state.load(STATE_FILE, { devices: {}, lastScan: null });
const scan = { running: false, phase: '', done: 0, total: 0, startedAt: null, error: '' };
const save = () => state.save(STATE_FILE, saved);
const keyOf = (d) => (d.mac ? d.mac.replace(/:/g, '').toLowerCase() : d.ip);

// The kernel's neighbour (ARP) table: ip -> { mac, state }.
function neighbours() {
  return run('ip', ['-4', 'neigh', 'show'], { timeout: 5000 }).then((result) => {
    const table = new Map();
    for (const line of result.stdout.split('\n')) {
      const match = line.match(/^(\S+) dev (\S+) lladdr ([0-9a-f:]{17})(?: router)? (\w+)/i);
      if (match) table.set(match[1], { mac: match[3].toLowerCase(), state: match[4].toUpperCase() });
    }
    return table;
  });
}

// Entries stay STALE long after a device left (they're only cleared when the table fills up). The
// sweep sends to every address, which makes the kernel re-check stale ones ~5 s later: wait for
// that, then trust only entries it confirmed (REACHABLE) or that never expire.
async function confirmedNeighbours() {
  let table = new Map();
  for (let waited = 0; waited <= 8000; waited += 500) {
    table = await neighbours();
    const pending = [...table].some(([ip, n]) => onLan(ip) && ['DELAY', 'PROBE', 'INCOMPLETE'].includes(n.state));
    if (!pending && waited >= 1500) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return new Map([...table]
    .filter(([, n]) => ['REACHABLE', 'PERMANENT', 'NOARP'].includes(n.state))
    .map(([ip, n]) => [ip, n.mac]));
}

// Runs at most `limit` at once.
async function pool(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

async function runScan() {
  const nets = networks();
  if (!nets.length) throw new Error('this machine has no LAN address');
  scan.phase = 'Looking for devices';
  // Unprivileged nmap pings with TCP connects; trying each address also makes the kernel ARP for
  // it, so devices that ignore those connects still show up in the neighbour table afterwards.
  const sweep = await run(NMAP, ['-sn', '-n', '-T4', '--max-retries', '1', '-oG', '-', ...nets.map((n) => n.cidr)], { timeout: 120000 });
  if (!sweep.ok && sweep.code === 'ENOENT') throw new Error('nmap isn’t installed on this machine');
  const up = new Set([...sweep.stdout.matchAll(/^Host: (\S+) .*Status: Up/gm)].map((m) => m[1]));
  scan.phase = 'Waiting for devices to answer';
  const arp = await confirmedNeighbours();
  // nmap saw these answer; their MAC is in the table even if the kernel hasn't re-confirmed it yet.
  const all = await neighbours();
  for (const ip of up) if (!arp.has(ip) && all.get(ip)) arp.set(ip, all.get(ip).mac);
  const own = new Map(nets.flatMap((n) => n.addresses.map((a) => [a, n.mac])));
  const hosts = new Map();
  for (const ip of [...up, ...arp.keys()]) if (onLan(ip)) hosts.set(ip, arp.get(ip) || '');
  for (const [ip, mac] of own) hosts.set(ip, mac);

  const [gw, known] = await Promise.all([gateway(), knownNames()]);
  scan.phase = 'Identifying devices';
  scan.total = hosts.size;
  scan.done = 0;
  const now = new Date().toISOString();
  const seen = new Set();
  await pool([...hosts], 16, async ([ip, mac]) => {
    const knownEntry = known.get(ip);
    const d = await identify(ip, mac, { self: own.has(ip), gateway: ip === gw, knownName: knownEntry?.name || '' });
    const key = keyOf(d);
    // One device seen on both interfaces of this machine, or an IP that moved: keep one entry per MAC.
    if (seen.has(key)) { scan.done += 1; return; }
    seen.add(key);
    for (const [k, old] of Object.entries(saved.devices)) if (k !== key && old.ip === ip && !old.mac) delete saved.devices[k];
    const before = saved.devices[key] || {};
    const merged = merge(saved.devices[key], d);
    saved.devices[key] = {
      ...before, ...merged,
      name: autoName(merged, knownEntry),
      known: knownEntry || null,
      firstSeen: before.firstSeen || now,
      lastSeen: now,
    };
    scan.done += 1;
  });
  for (const d of Object.values(saved.devices)) d.online = seen.has(keyOf(d));
  saved.lastScan = now;
  save();
}

function startScan() {
  if (!scan.running) {
    Object.assign(scan, { running: true, phase: 'Starting', done: 0, total: 0, startedAt: new Date().toISOString(), error: '' });
    runScan()
      .catch((err) => { scan.error = err.message; })
      .finally(() => { scan.running = false; scan.phase = ''; });
  }
  return overview();
}

async function overview() {
  return {
    networks: networks().map(({ cidr, interfaces, addresses }) => ({ cidr, interfaces, addresses })),
    gateway: await gateway(),
    scan: { ...scan },
    lastScan: saved.lastScan,
    user: os.userInfo().username,
    devices: Object.entries(saved.devices).map(([key, d]) => ({ key, ...d })),
  };
}

// ---------- actions on one device ----------

function deviceByKey(key) {
  const d = saved.devices[key];
  if (!d) throw new HttpError(404, 'no such device');
  return d;
}

async function ping(ip) {
  const result = await run('ping', ['-c', '5', '-i', '0.3', '-W', '1', ip], { timeout: 15000 });
  const output = result.stdout || result.stderr;
  const loss = output.match(/([\d.]+)% packet loss/)?.[1];
  const rtt = output.match(/= ([\d.]+)\/([\d.]+)\/([\d.]+)/);
  const summary = loss === undefined ? 'No answer'
    : Number(loss) === 100 ? 'No answer to ping (it may block ICMP)'
      : `${100 - Number(loss)}% answered${rtt ? `, ${rtt[2]} ms on average (${rtt[1]}–${rtt[3]} ms)` : ''}`;
  return { ok: loss !== undefined && Number(loss) < 100, title: 'Ping', summary, output };
}

// nmap's greppable output: "Ports: 22/open/tcp//ssh//OpenSSH 9.2p1/, 80/open/tcp//http//nginx/"
function parsePorts(text) {
  const field = text.match(/Ports: ([^\t\n]*)/)?.[1] || '';
  return field.split(/,\s*/).filter(Boolean).map((entry) => {
    const [port, status, proto, , name, , version] = entry.split('/');
    return { port: Number(port), status, proto, service: name || PROBE_PORTS[port] || '', version: (version || '').trim() };
  }).filter((p) => p.status === 'open');
}

async function portScan(ip, full) {
  const args = ['-sT', '-sV', '--version-light', '-Pn', '-n', '-T4', '--max-retries', '1', '-oG', '-'];
  args.push(...(full ? ['-p-', '--min-rate', '2000'] : ['--top-ports', '1000']));
  const result = await run(NMAP, [...args, ip], { timeout: full ? 300000 : 150000 });
  if (!result.ok && !result.stdout) return { ok: false, title: 'Port scan', summary: result.stderr || 'nmap failed', output: result.stderr };
  const ports = parsePorts(result.stdout);
  const what = full ? 'all 65 535 ports' : 'the 1 000 most common ports';
  return {
    ok: true,
    title: full ? 'Full port scan' : 'Port scan',
    summary: ports.length ? `${ports.length} open port${ports.length === 1 ? '' : 's'} (checked ${what})` : `No open ports among ${what}`,
    ports,
  };
}

async function sshCheck(ip, body) {
  const alias = body.user ? null : sshAliases().get(ip);
  const user = body.user || os.userInfo().username;
  if (!USER.test(user)) throw new HttpError(400, 'invalid user name');
  const target = alias || `${user}@${ip}`;
  const who = alias ? `your ssh alias “${alias}”` : user;
  if ((await tcpProbe(ip, 22, 2000)) !== 'open') {
    return { ok: false, title: 'SSH', summary: 'Nothing answers on port 22: no SSH server here (or a firewall blocks it).' };
  }
  const serverBanner = await banner(ip, 22);
  // BatchMode: only keys, never a password prompt. No known_hosts entry is written for a probe.
  const result = await run('ssh', [
    '-v', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null', '-o', 'GlobalKnownHostsFile=/dev/null', target, 'uname -srm 2>/dev/null || ver',
  ], { timeout: 15000 });
  const methods = [...result.stderr.matchAll(/Authentications that can continue: (\S+)/g)].pop()?.[1] || '';
  let summary;
  if (result.ok) summary = `Logged in ${alias ? 'through' : 'as'} ${who} with this server’s key.${result.stdout ? ` It runs ${result.stdout.split('\n')[0]}.` : ''}`;
  else if (methods) summary = `The SSH server is there, but this server’s key isn’t accepted for ${who}. It allows: ${methods.split(',').join(', ')}.`;
  else summary = `Could not log in ${alias ? 'through' : 'as'} ${who}: ${result.stderr.split('\n').filter((l) => !l.startsWith('debug')).pop() || 'connection failed'}`;
  return {
    ok: result.ok, title: 'SSH', summary, user: alias ? '' : user, alias: alias || '', keyLogin: result.ok,
    passwordAllowed: /password|keyboard-interactive/.test(methods),
    output: [serverBanner && `Server: ${serverBanner}`, methods && `Login methods: ${methods}`].filter(Boolean).join('\n'),
  };
}

async function web(ip) {
  const states = await Promise.all(WEB_PORTS.map((p) => tcpProbe(ip, p, 1200)));
  const open = WEB_PORTS.filter((p, i) => states[i] === 'open');
  const pages = await Promise.all(open.map((p) => webPage(ip, p)));
  return {
    ok: pages.some((p) => !p.error),
    title: 'Web pages',
    summary: open.length ? `${open.length} web port${open.length === 1 ? '' : 's'} open` : 'No web server on the usual ports',
    pages,
  };
}

// The magic packet: 6 × 0xFF, then the MAC 16 times, broadcast on every LAN.
async function wake(d) {
  if (!d.mac || d.randomMac) throw new HttpError(400, d.mac ? 'this device uses a private (random) MAC, so it can’t be woken' : 'no MAC address known for this device');
  const mac = Buffer.from(d.mac.replace(/:/g, ''), 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(mac)]);
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, resolve));
  socket.setBroadcast(true);
  const targets = [...networks().map((n) => n.broadcast), '255.255.255.255'];
  for (const target of targets) {
    for (const port of [9, 7]) await new Promise((resolve) => socket.send(packet, port, target, resolve));
  }
  socket.close();
  return { ok: true, title: 'Wake-on-LAN', summary: `Sent the magic packet for ${d.mac} to ${targets.join(', ')}. If Wake-on-LAN is on in the device’s settings, it should start in a few seconds; scan again to check.` };
}

async function reidentify(key, d) {
  const [gw, known] = await Promise.all([gateway(), knownNames()]);
  const own = networks().some((n) => n.addresses.includes(d.ip));
  const fresh = merge(d, await identify(d.ip, d.mac, { self: own, gateway: d.ip === gw, knownName: known.get(d.ip)?.name || '' }));
  const alive = fresh.answers || (await run('ping', ['-c', '1', '-W', '1', d.ip], { timeout: 4000 })).ok;
  Object.assign(d, fresh, { name: autoName(fresh, known.get(d.ip)), known: known.get(d.ip) || null, online: alive });
  if (alive) d.lastSeen = new Date().toISOString();
  save();
  return { ok: true, title: 'Identify', summary: `${d.kindLabel}${d.name ? ` · ${d.name}` : ''}${alive ? '' : ' (not answering right now)'}`, device: { key, ...d } };
}

async function action(key, name, req) {
  const d = deviceByKey(key);
  const ip = lanTarget(d.ip);
  switch (name) {
    case 'ping': return ping(ip);
    case 'ports': return portScan(ip, false);
    case 'fullports': return portScan(ip, true);
    case 'ssh': return sshCheck(ip, await readJson(req));
    case 'web': return web(ip);
    case 'wake': return wake(d);
    case 'identify': return reidentify(key, d);
    default: throw new HttpError(404, 'unknown action');
  }
}

// ---------- a device's web interface, passed through ----------

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);
const withoutHop = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP_HEADERS.has(k.toLowerCase())));

// One HTTP request to a device on the LAN, its answer streamed back. `adjust(status, headers)` may
// change the answer's headers first. Old device web servers send sloppy headers: parse leniently.
function forward(req, res, { ip, port, tls, path: target, headers }, adjust = (status, h) => h) {
  const out = withoutHop(headers);
  out.host = port === (tls ? 443 : 80) ? ip : `${ip}:${port}`;
  const upstream = (tls ? https : http).request({
    host: ip, port, method: req.method, path: target, headers: out, agent: false, insecureHTTPParser: true, rejectUnauthorized: false,
  }, (answer) => {
    upstream.setTimeout(0);
    res.writeHead(answer.statusCode, adjust(answer.statusCode, withoutHop(answer.headers)));
    answer.pipe(res);
  });
  // Until the device starts answering; a live stream may then go quiet for a while.
  upstream.setTimeout(20000, () => upstream.destroy(new Error('no answer')));
  upstream.on('error', (err) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`The device at ${ip}:${port} didn’t answer (${err.code || err.message}).`);
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

// On an agent: the main dashboard's request for a device on this machine's LAN. The agent token
// travels in Authorization, so the device's own one comes as X-Lan-Authorization.
function webProxy(req, res, ip, port, target) {
  const number = Number(port);
  if (!onLan(ip) || !(number >= 1 && number <= 65535)) throw new HttpError(400, 'not a device on this machine’s local network');
  const headers = { ...req.headers };
  delete headers.authorization;
  delete headers['x-mkd'];
  if (headers['x-lan-authorization']) headers.authorization = headers['x-lan-authorization'];
  const tls = headers['x-lan-tls'] === '1';
  delete headers['x-lan-authorization'];
  delete headers['x-lan-tls'];
  forward(req, res, { ip, port: number, tls, path: target || '/', headers });
}

async function label(key, req) {
  const d = deviceByKey(key);
  const { label: text = '' } = await readJson(req);
  d.label = String(text).trim().slice(0, 60);
  save();
  return { key, ...d };
}

function forget(key) {
  deviceByKey(key);
  delete saved.devices[key];
  save();
  return { ok: true };
}

module.exports = { overview, startScan, action, label, forget, lanTarget, onLan, isPrivateIp, sshAliases, forward, withoutHop, webProxy, USER };
