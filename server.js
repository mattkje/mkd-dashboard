// Home lab control panel. Serves the Vue frontend that `npm run build` writes to dist/,
// and an API that is entirely behind the admin password login.
const os = require('node:os');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Local settings from .env (any variable from the README's Environment table), before any
// module reads process.env.
// Variables that are already set win.
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch {}

const auth = require('./server/auth');
const apps = require('./server/apps');
const system = require('./server/system');
const docker = require('./server/docker');
const files = require('./server/files');
const terminal = require('./server/terminal');
const monitor = require('./server/monitor');
const alerts = require('./server/alerts');
const jobs = require('./server/jobs');
const updates = require('./server/updates');
const power = require('./server/power');
const agent = require('./server/agent');
const servers = require('./server/servers');
const camera = require('./server/camera');
const caddy = require('./server/caddy');
const devices = require('./server/devices');
const pocketserver = require('./server/pocketserver');
const deploy = require('./server/deploy');
const tailscale = require('./server/tailscale');
const lan = require('./server/lan');
const lanweb = require('./server/lanweb');
const cecil = require('./server/cecil');
const { HttpError, sendJson } = require('./server/http');

const PORT = Number(process.env.PORT) || 8090;
// Published on the tailnet through `tailscale serve`, so only loopback by default.
const HOST = process.env.HOST || '127.0.0.1';
// Built frontend; STATIC_DIR points elsewhere for testing a build without touching dist/.
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || path.join(__dirname, 'dist'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

const lines = (url) => Math.min(Math.max(Number(url.searchParams.get('lines')) || 200, 10), 5000);
const follow = (url) => url.searchParams.get('follow') === '1';
const param = (url, name) => url.searchParams.get(name);

// [method, path pattern, handler(req, res, params, url)]. A handler returns the JSON body,
// or nothing when it wrote the response itself. First match wins.
const routes = [
  ['GET', /^\/api\/config$/, (req, res, params, url) => apps.loadConfig({ raw: param(url, 'raw') === '1' })],
  ['POST', /^\/api\/config$/, (req) => apps.saveConfig(req)],
  ['GET', /^\/api\/status$/, () => apps.statusAll()],
  ['GET', /^\/api\/apps\/([\w-]+)\/logs$/, (req, res, [id], url) => (
    follow(url) ? apps.followServiceLogs(id, lines(url), res) : apps.serviceLogs(id, lines(url))
  )],
  ['POST', /^\/api\/apps\/([\w-]+)\/(\w+)$/, (req, res, [id, action]) => apps.serviceAction(id, action)],

  ['GET', /^\/api\/history\/system$/, () => monitor.systemHistory()],
  ['GET', /^\/api\/history\/apps$/, () => monitor.appHistory()],
  ['GET', /^\/api\/alerts$/, () => alerts.recent()],
  ['POST', /^\/api\/alerts\/test$/, () => alerts.test()],

  ['GET', /^\/api\/system$/, () => system.stats()],
  ['POST', /^\/api\/system\/power\/([\w-]+)$/, (req, res, [action]) => system.control(action)],
  ['POST', /^\/api\/system\/units\/([\w@.:-]+)\/(retry|reset)$/, (req, res, [unit, action]) => system.unitAction(unit, action)],
  ['GET', /^\/api\/system\/processes$/, (req, res, params, url) => system.processes(param(url, 'sort'))],
  ['POST', /^\/api\/system\/processes\/(\d+)\/kill$/, (req, res, [pid]) => system.killProcess(pid)],
  ['GET', /^\/api\/system\/journal$/, (req, res, params, url) => (
    follow(url) ? system.followJournal(lines(url), res) : system.journal(lines(url))
  )],
  ['GET', /^\/api\/power$/, () => power.status()],
  // This machine first (id ''), then the agents, with whether they answered the last check.
  ['GET', /^\/api\/servers$/, () => [
    { id: '', name: os.hostname(), self: true, up: true },
    ...servers.list().map((s) => ({ ...s, up: monitor.serverUp(s.id) })),
  ]],
  ['GET', /^\/api\/updates$/, () => updates.list()],
  ['POST', /^\/api\/updates\/check$/, () => updates.check()],
  ['POST', /^\/api\/updates\/refresh$/, () => updates.refresh()],
  ['POST', /^\/api\/updates\/([\w-]+)$/, (req, res, [source]) => updates.update(source)],
  ['GET', /^\/api\/job$/, (req, res, params, url) => jobs.state(Number(param(url, 'offset')) || 0)],

  ['GET', /^\/api\/docker$/, () => docker.containers()],
  ['GET', /^\/api\/docker\/stats$/, () => docker.stats()],
  ['POST', /^\/api\/docker\/projects\/([\w.-]+)\/(\w+)$/, (req, res, [project, action]) => docker.stackAction(project, action)],
  ['POST', /^\/api\/docker\/([\w.-]+)\/update$/, (req, res, [id], url) => docker.update(id, param(url, 'project') === '1')],
  ['POST', /^\/api\/docker\/([\w.-]+)\/(\w+)$/, (req, res, [id, action]) => docker.action(id, action)],
  ['GET', /^\/api\/docker\/([\w.-]+)\/logs$/, (req, res, [id], url) => (
    follow(url) ? docker.followLogs(id, lines(url), res) : docker.logs(id, lines(url))
  )],

  ['GET', /^\/api\/files$/, (req, res, params, url) => files.list(param(url, 'path'))],
  ['GET', /^\/api\/files\/search$/, (req, res, params, url) => files.search(param(url, 'path'), param(url, 'q'))],
  ['GET', /^\/api\/files\/read$/, (req, res, params, url) => files.read(param(url, 'path'))],
  ['GET', /^\/api\/files\/download$/, (req, res, params, url) => files.download(param(url, 'path'), req, res, url.searchParams.has('inline'))],
  ['GET', /^\/api\/files\/zip$/, (req, res, params, url) => files.downloadZip(url.searchParams.getAll('path'), res)],
  ['POST', /^\/api\/files\/write$/, (req) => files.write(req)],
  ['POST', /^\/api\/files\/mkdir$/, (req) => files.mkdir(req)],
  ['POST', /^\/api\/files\/rename$/, (req) => files.rename(req)],
  ['POST', /^\/api\/files\/move$/, (req) => files.move(req)],
  ['POST', /^\/api\/files\/delete$/, (req) => files.remove(req)],
  ['POST', /^\/api\/files\/upload$/, (req, res, params, url) => files.upload(
    req, param(url, 'path'), param(url, 'name'), param(url, 'overwrite') === '1',
  )],

  ['GET', /^\/api\/tailscale$/, () => tailscale.status()],
  // The local network: scan for devices, then act on one (see server/lan.js).
  ['GET', /^\/api\/lan$/, () => lan.overview()],
  ['POST', /^\/api\/lan\/scan$/, () => lan.startScan()],
  ['POST', /^\/api\/lan\/devices\/([\w.-]+)\/label$/, (req, res, [key]) => lan.label(key, req)],
  ['POST', /^\/api\/lan\/devices\/([\w.-]+)\/forget$/, (req, res, [key]) => lan.forget(key)],
  ['POST', /^\/api\/lan\/devices\/([\w.-]+)\/(\w+)$/, (req, res, [key, name]) => lan.action(key, name, req)],
  // A device's web interface on the proxy port (server/lanweb.js); answered by this dashboard only.
  ['POST', /^\/api\/lanweb\/open$/, (req) => lanweb.open(req)],
  ['GET', /^\/api\/cecil$/, () => cecil.health()],
  ['GET', /^\/api\/caddy$/, () => caddy.read()],

  // Device manager: adb devices on this machine (see server/devices.js).
  ['GET', /^\/api\/devices$/, () => devices.list()],
  ['GET', /^\/api\/devices\/saved$/, () => devices.saved()],
  ['GET', /^\/api\/devices\/([\w.-]+)\/summary$/, (req, res, [id]) => devices.summary(id)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/remote\/(\w+)$/, (req, res, [id, button]) => devices.remote(id, button)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/touch$/, (req, res, [id]) => devices.touch(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/stick$/, (req, res, [id]) => devices.stick(id, req)],
  ['GET', /^\/api\/devices\/([\w.-]+)\/apps\/([A-Z0-9]{9})\/icon$/, (req, res, [id, titleId]) => devices.appIcon(id, titleId, res)],
  ['GET', /^\/api\/devices\/psn-login$/, () => ({ url: devices.psnLoginUrl() })],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pair$/, (req, res, [id]) => devices.psPair(id, req)],
  ['GET', /^\/api\/devices\/([\w.-]+)\/status$/, (req, res, [id]) => devices.status(id)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/shell$/, (req, res, [id]) => devices.shell(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/action\/([\w-]+)$/, (req, res, [id, name]) => devices.action(id, name)],
  ['GET', /^\/api\/devices\/([\w.-]+)\/apps$/, (req, res, [id], url) => devices.apps(id, param(url, 'all') === '1')],
  ['POST', /^\/api\/devices\/([\w.-]+)\/apps\/([\w.]+)\/(\w+)$/, (req, res, [id, pkg, name]) => devices.appAction(id, pkg, name)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/install$/, (req, res, [id], url) => devices.install(req, id, param(url, 'name'))],
  ['GET', /^\/api\/devices\/([\w.-]+)\/files$/, (req, res, [id], url) => devices.files(id, param(url, 'path'))],
  ['GET', /^\/api\/devices\/([\w.-]+)\/files\/download$/, (req, res, [id], url) => devices.download(id, param(url, 'path'), res)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/files\/upload$/, (req, res, [id], url) => devices.upload(req, id, param(url, 'path'), param(url, 'name'))],
  ['POST', /^\/api\/devices\/([\w.-]+)\/files\/delete$/, (req, res, [id]) => devices.remove(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/files\/mkdir$/, (req, res, [id]) => devices.mkdir(id, req)],
  ['GET', /^\/api\/devices\/([\w.-]+)\/screen$/, (req, res, [id], url) => devices.screenshot(id, res, param(url, 'eye'))],
  ['GET', /^\/api\/devices\/([\w.-]+)\/stream$/, (req, res, [id], url) => devices.stream(id, req, res, param(url, 'eye'))],
  // PocketServer, the iPhone's web server (server/pocketserver.js).
  ['GET', /^\/api\/devices\/([\w.-]+)\/pocketserver$/, (req, res, [id]) => pocketserver.status(id)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/settings$/, (req, res, [id]) => pocketserver.saveSettings(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/restart$/, (req, res, [id]) => pocketserver.restart(id)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/home$/, (req, res, [id]) => pocketserver.setHome(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/deploy\/begin$/, (req, res, [id]) => pocketserver.deployBegin(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/deploy\/file$/, (req, res, [id], url) => pocketserver.deployFile(
    req, id, param(url, 'site'), param(url, 'path'), param(url, 'unzip') === '1',
  )],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/deploy\/commit$/, (req, res, [id]) => pocketserver.deployCommit(id, req)],
  ['POST', /^\/api\/devices\/([\w.-]+)\/pocketserver\/sites\/([\w.-]+)\/delete$/, (req, res, [id, site]) => pocketserver.removeSite(id, site)],
  ['POST', /^\/api\/caddy$/, (req) => caddy.save(req)],

  // What this machine has installed (deploy.json "target" entries); used by the main dashboard.
  ['GET', /^\/api\/deploy$/, () => deploy.targetsState()],
  ['POST', /^\/api\/deploy\/([\w-]+)\/install$/, (req, res, [id], url) => deploy.install(req, res, id, param(url, 'version'))],
  ['POST', /^\/api\/deploy\/([\w-]+)\/rollback$/, (req, res, [id]) => deploy.rollback(req, res, id)],

  ...terminalRoutes(''),
  // On an agent only: a device on its LAN for the main dashboard's web proxy. Never on a dashboard
  // that browsers use: a device's page on the dashboard's own origin could call its API.
  ...(agent.enabled ? ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((method) => [
    method, /^\/api\/lan\/web\/([\d.]+)\/(\d+)(\/.*)?$/, (req, res, [ip, port, rest], url) => lan.webProxy(req, res, ip, port, (rest || '/') + url.search),
  ]) : []),
];

// The terminal of this machine, or of another one through ssh (see server/terminal.js).
function terminalRoutes(server) {
  return [
    ['GET', /^\/api\/terminal\/sessions$/, () => terminal.sessions(server)],
    ['POST', /^\/api\/terminal\/sessions\/([\w.-]+)\/kill$/, (req, res, [name]) => terminal.killSession(name, server)],
    ['POST', /^\/api\/terminal\/sessions\/([\w.-]+)\/rename$/, (req, res, [name]) => terminal.renameSession(name, req, server)],
    ['GET', /^\/api\/terminal\/sessions\/([\w.-]+)\/capture$/, (req, res, [name]) => terminal.captureSession(name, server)],
  ];
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  // An agent answers only its main dashboard, with a token instead of a login.
  if (agent.enabled) {
    agent.authorize(req, pathname);
    return runRoute(req, res, url);
  }
  if (pathname === '/api/session') return sendJson(res, 200, { enabled: auth.enabled, authed: auth.isAuthed(req) });

  // Custom header blocks cross-site form posts (CSRF) on top of the SameSite cookie.
  if (req.method === 'POST' && req.headers['x-mkd'] !== '1') throw new HttpError(403, 'missing header');

  if (pathname === '/api/login' && req.method === 'POST') {
    const { cookie } = await auth.login(req);
    return sendJson(res, 200, { authed: true }, { 'Set-Cookie': cookie });
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    const { cookie } = auth.logout(req);
    return sendJson(res, 200, { authed: false }, { 'Set-Cookie': cookie });
  }

  if (!auth.isAuthed(req)) throw new HttpError(401, 'not logged in');
  // Pages of another machine: passed on to its agent (see server/servers.js).
  const remote = pathname.match(/^\/api\/servers\/([a-z0-9-]+)(\/api\/.*)$/);
  if (remote) {
    const [, server, rest] = remote;
    // Device pages only through the proxy port, never on this origin (see server/lanweb.js).
    if (rest.startsWith('/api/lan/web/')) throw new HttpError(404, 'not found');
    // Answered here: the terminal runs over ssh from this machine, and deploys are built here.
    if (rest.startsWith('/api/terminal/')) return runRoute(req, res, new URL(rest + url.search, 'http://x'), terminalRoutes(server));
    if (rest === '/api/deploy' || rest.startsWith('/api/deploy/')) {
      const body = await deploy.handleRemote(req, server, rest, url);
      return sendJson(res, 200, body);
    }
    return servers.proxy(req, res, server, rest + url.search);
  }
  return runRoute(req, res, url);
}

async function runRoute(req, res, url, table = routes) {
  const { pathname } = url;
  for (const [method, pattern, handler] of table) {
    const match = pathname.match(pattern);
    if (!match) continue;
    if (req.method !== method) continue;
    const body = await handler(req, res, match.slice(1), url);
    if (body !== undefined) sendJson(res, 200, body);
    return;
  }
  throw new HttpError(404, 'not found');
}

// Files from dist/; any other path gets index.html so the frontend's routes work on reload.
function serveStatic(req, res, url) {
  const urlPath = decodeURIComponent(url.pathname);
  let file = path.normalize(path.join(STATIC_DIR, urlPath));
  if (file !== STATIC_DIR && !file.startsWith(STATIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  // A folder with its own index.html (e.g. a design experiment in public/) is served as is;
  // any other path without an extension is a route of the app.
  const ownIndex = path.join(file, 'index.html');
  if (urlPath !== '/' && !path.extname(urlPath) && fs.existsSync(ownIndex)) file = ownIndex;
  else if (urlPath === '/' || !path.extname(urlPath)) file = path.join(STATIC_DIR, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(file);
    // Vite puts a content hash in asset names, so they never change.
    const cache = urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    // The camera's own dashboard, reverse-proxied so it's reachable anywhere this one is
    // (and over HTTPS, so its mic works). Behind the login, like everything else.
    if (!agent.enabled && camera.enabled && (url.pathname === '/cam-ui' || url.pathname.startsWith('/cam-ui/'))) {
      if (!auth.isAuthed(req)) { res.writeHead(401); return res.end('not logged in'); }
      if (url.pathname === '/cam-ui') { res.writeHead(302, { Location: '/cam-ui/' }); return res.end(); }
      return camera.proxy(req, res, url.pathname.slice('/cam-ui'.length) + (url.search || ''));
    }
    if (agent.enabled) {
      res.writeHead(404);
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    serveStatic(req, res, url);
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) return res.destroy();
    sendJson(res, err.status || 500, { error: err.message });
  }
});

server.on('upgrade', (req, socket, head) => {
  try {
    if (!agent.enabled && new URL(req.url, 'http://x').pathname === '/api/terminal') return terminal.handleUpgrade(req, socket, head);
  } catch (err) {
    console.error(err);
  }
  socket.destroy();
});

monitor.start();
system.startAutoRetry();
if (!agent.enabled) lanweb.start();

server.listen(PORT, HOST, () => {
  console.log(`${agent.enabled ? 'Agent' : 'Dashboard'} on http://${HOST}:${PORT}`);
  if (!agent.enabled && !auth.enabled) console.log('ADMIN_PASSWORD not set: login disabled, the portal cannot be used');
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) console.log('dist/ is missing: run npm run build');
  console.log(`Alerts: ${alerts.channels().join(', ') || 'none configured (set NTFY_URL or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)'}`);
});
