// A LAN device's web interface through this dashboard, so it opens wherever the dashboard does
// (its Tailscale URL, away from home), for devices on this machine's LAN or an agent's.
//
// Device pages expect to sit at the root of their own site ("/js/app.js", "/api.cgi"), so they get
// a listener of their own (LAN_WEB_PORT, on loopback; publish it with
// `tailscale serve --bg --https=<LAN_WEB_PUBLIC_PORT> http://127.0.0.1:<LAN_WEB_PORT>`).
// A cookie there says which device it shows; one device per browser at a time.
//
// The device's page never runs on the dashboard's own origin: there its scripts could call the API.
// Behind the dashboard login (the session cookie is per host, so it comes along on this port too);
// the dashboard's cookies and Tailscale's identity headers are never passed to the device.
const crypto = require('node:crypto');
const http = require('node:http');
const auth = require('./auth');
const lan = require('./lan');
const servers = require('./servers');
const { HttpError, readJson } = require('./http');

const PORT = Number(process.env.LAN_WEB_PORT) || 8098;
const PUBLIC_PORT = Number(process.env.LAN_WEB_PUBLIC_PORT) || 10002;
const COOKIE = 'mkd_lanweb';
const TICKET_MS = 60 * 1000;
const TARGET_MS = 12 * 60 * 60 * 1000;

// One-time links from the Network page, and what each browser's cookie points at.
const tickets = new Map();
const targets = new Map();
const newId = () => crypto.randomBytes(18).toString('base64url');

function prune() {
  const now = Date.now();
  for (const [id, t] of tickets) if (t.expires < now) tickets.delete(id);
  for (const [id, t] of targets) if (t.expires < now) targets.delete(id);
}

// POST /api/lanweb/open {server, ip, port, tls}: a link that opens that device on the proxy port.
async function open(req) {
  const body = await readJson(req);
  const server = String(body.server || '');
  const ip = String(body.ip || '');
  const port = Number(body.port);
  if (!(Number.isInteger(port) && port >= 1 && port <= 65535)) throw new HttpError(400, 'invalid port');
  if (server) {
    const entry = servers.find(server);
    if (!entry.lan) throw new HttpError(400, 'that server has no LAN scanner');
    if (!lan.isPrivateIp(ip)) throw new HttpError(400, 'not a private address');
  } else if (!lan.onLan(ip)) {
    throw new HttpError(400, 'not an address on this machine’s local network');
  }
  prune();
  const ticket = newId();
  tickets.set(ticket, { target: { server, ip, port, tls: Boolean(body.tls) }, expires: Date.now() + TICKET_MS });
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/:\d+$/, '');
  // Through Tailscale (or any HTTPS front) the published port; reached directly, the listener itself.
  const local = /^(localhost|127\.0\.0\.1)$/.test(host) && req.headers['x-forwarded-proto'] !== 'https';
  const base = local ? `http://${host}:${PORT}` : `https://${host}:${PUBLIC_PORT}`;
  return { url: `${base}/__mkd_open/${ticket}` };
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((part) => {
    const at = part.indexOf('=');
    return at < 0 ? [part.trim(), ''] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
  }));
}

const deviceOrigin = (t) => `${t.tls ? 'https' : 'http'}://${t.ip}${t.port === (t.tls ? 443 : 80) ? '' : `:${t.port}`}`;

function requestHeaders(req, target) {
  const headers = { ...req.headers };
  // The dashboard's own cookies stay here.
  if (headers.cookie) {
    const kept = headers.cookie.split(';').map((c) => c.trim()).filter((c) => c && !/^mkd_/i.test(c));
    if (kept.length) headers.cookie = kept.join('; ');
    else delete headers.cookie;
  }
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-forwarded-') || name.startsWith('tailscale-') || name === 'x-mkd') delete headers[name];
  }
  // Some devices refuse requests whose Origin or Referer isn't their own address.
  const origin = deviceOrigin(target);
  if (headers.origin) headers.origin = origin;
  if (headers.referer) headers.referer = headers.referer.replace(/^https?:\/\/[^/]+/, origin);
  return headers;
}

// Redirects to the device's own address stay on the proxy; its cookies lose their Domain, and it
// can't set the dashboard's.
function adjustResponse(target) {
  const own = new RegExp(`^https?://${target.ip.replace(/\./g, '\\.')}(:\\d+)?(?=/|$)`, 'i');
  return (status, headers) => {
    if (headers.location) headers.location = headers.location.replace(own, '') || '/';
    if (headers['set-cookie']) {
      headers['set-cookie'] = [].concat(headers['set-cookie'])
        .filter((c) => !/^\s*mkd_/i.test(c))
        .map((c) => c.replace(/;\s*domain=[^;]*/gi, ''));
    }
    delete headers['strict-transport-security'];
    // Cached answers belong to the device that gave them; the cookie says which one that is.
    headers.vary = headers.vary ? `${headers.vary}, Cookie` : 'Cookie';
    return headers;
  };
}

// A device on another server's LAN: through that server's agent (server/lan.js webProxy).
function viaAgent(req, res, target, path, headers, adjust) {
  const entry = servers.find(target.server);
  const out = lan.withoutHop(headers);
  if (out.authorization) out['x-lan-authorization'] = out.authorization;
  delete out.authorization;
  if (target.tls) out['x-lan-tls'] = '1';
  const upstream = servers.request(entry, req.method, `/api/lan/web/${target.ip}/${target.port}${path}`, out);
  upstream.setTimeout(30000, () => upstream.destroy(new Error('no answer')));
  upstream.on('response', (answer) => {
    upstream.setTimeout(0);
    res.writeHead(answer.statusCode, adjust(answer.statusCode, lan.withoutHop(answer.headers)));
    answer.pipe(res);
  });
  upstream.on('error', (err) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`${entry.name || entry.id} couldn’t reach the device (${err.code || err.message}).`);
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

function page(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Device web interface</title>
<body style="font:15px system-ui;margin:15vh auto;max-width:34em;padding:0 20px;color:#333">
<h2 style="font-weight:600">Device web interface</h2><p>${text}</p></body>`);
}

function handle(req, res) {
  if (!auth.isAuthed(req)) return page(res, 401, 'Sign in to the dashboard first, then open the device again from its Network page.');
  const opening = req.url.match(/^\/__mkd_open\/([\w-]+)$/);
  if (opening) {
    const ticket = tickets.get(opening[1]);
    tickets.delete(opening[1]);
    if (!ticket || ticket.expires < Date.now()) return page(res, 410, 'This link has expired. Open the device again from the dashboard’s Network page.');
    prune();
    const id = newId();
    targets.set(id, { ...ticket.target, expires: Date.now() + TARGET_MS });
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    // Every device shares this one origin: the last one's cached files, local storage and service
    // workers mustn't carry over (or let its scripts read what the next device stores). Not
    // "cookies": the dashboard login is a cookie of this host too.
    res.writeHead(302, {
      location: '/', 'set-cookie': `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax${secure}`,
      'cache-control': 'no-store', 'clear-site-data': '"cache", "storage"',
    });
    return res.end();
  }
  // A service worker would outlive the device it came from and answer for the next one.
  if (req.headers['service-worker'] === 'script') return page(res, 404, 'Service workers aren’t available through the dashboard.');
  const target = targets.get(cookies(req)[COOKIE]);
  if (!target || target.expires < Date.now()) return page(res, 400, 'No device chosen. Open one from the dashboard’s Network page.');
  const headers = requestHeaders(req, target);
  const adjust = adjustResponse(target);
  if (target.server) return viaAgent(req, res, target, req.url, headers, adjust);
  return lan.forward(req, res, { ip: target.ip, port: target.port, tls: target.tls, path: req.url, headers }, adjust);
}

function start() {
  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      if (!res.headersSent) page(res, err.status || 500, err.message);
      else res.destroy();
    }
  });
  // No WebSockets through here (yet).
  server.on('upgrade', (req, socket) => socket.destroy());
  server.on('error', (err) => console.error(`LAN web proxy on 127.0.0.1:${PORT}: ${err.message}`));
  server.listen(PORT, '127.0.0.1', () => console.log(`LAN web proxy on http://127.0.0.1:${PORT}`));
}

module.exports = { open, start };
