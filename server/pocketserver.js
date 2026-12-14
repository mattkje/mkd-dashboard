// PocketServer (io.github.mattkje.pocketserver), the web server tweak on the jailbroken iPhone:
// its settings, and websites deployed into its folder.
//
// pocketserverd serves /var/mobile/Media/WebServer and reads its settings (Enabled, Port, KeepAwake)
// from a preferences plist when it starts. Each site here is a folder in there, served at /<site>/;
// the "home page" is a root index.html that redirects to one of them (without one, PocketServer
// lists the folders). Deploys are staged next to the folder and swapped in at the end.
const http = require('node:http');
const { HttpError, readJson } = require('./http');

const ROOT = '/var/mobile/Media/WebServer';
const STAGING = '/var/mobile/Media/.pocketserver-staging';
const PREFS = '/var/mobile/Library/Preferences/io.github.mattkje.pocketserver.plist';
const DEFAULTS = { enabled: true, port: 8080, keepAwake: false };
// pocketserverd ignores SIGTERM; launchd's stop kills it and KeepAlive starts it again.
const LABEL = 'io.github.mattkje.pocketserver';
const HOME_MARK = '<!-- mkd-home:';

const ssh = () => require('./devices').ssh;  // required late: devices.js is the bigger module
const device = (id) => ssh().needSsh(id);

async function exec(dev, script, timeout = 30000) {
  const r = await ssh().sshExec(dev, script, timeout);
  if (!r.ok) throw new HttpError(500, (r.err || r.out).trim().split('\n').pop() || 'command failed on the phone');
  return r.out;
}

function siteName(name) {
  const s = String(name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s)) throw new HttpError(400, 'site names use letters, digits, ".", "_" and "-"');
  return s;
}

// ---------- settings plist (XML, or binary once the Settings app has written it) ----------
function parsePlist(buf) {
  if (!buf.length) return {};
  if (buf.subarray(0, 8).toString() === 'bplist00') return parseBinary(buf);
  const xml = buf.toString('utf8');
  const out = {};
  for (const m of xml.matchAll(/<key>([^<]+)<\/key>\s*(?:<(true|false)\s*\/>|<integer>(-?\d+)<\/integer>|<string>([^<]*)<\/string>)/g)) {
    out[m[1]] = m[2] ? m[2] === 'true' : m[3] != null ? Number(m[3]) : m[4];
  }
  return out;
}

// Just enough of bplist00 for a flat dictionary of booleans, integers and strings.
function parseBinary(buf) {
  const t = buf.length - 32;
  const offSize = buf[t + 6];
  const refSize = buf[t + 7];
  const top = Number(buf.readBigUInt64BE(t + 16));
  const table = Number(buf.readBigUInt64BE(t + 24));
  const uint = (at, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + buf[at + i]; return v; };
  const offset = (ref) => uint(table + ref * offSize, offSize);
  const object = (ref) => {
    const at = offset(ref);
    const type = buf[at] >> 4;
    const info = buf[at] & 15;
    const length = () => {
      if (info !== 15) return [info, at + 1];
      const n = 1 << (buf[at + 1] & 15);
      return [uint(at + 2, n), at + 2 + n];
    };
    if (type === 0) return info === 9 ? true : info === 8 ? false : null;
    if (type === 1) return uint(at + 1, 1 << info);
    if (type === 5) { const [n, s] = length(); return buf.toString('latin1', s, s + n); }
    if (type === 6) { const [n, s] = length(); return buf.subarray(s, s + n * 2).swap16().toString('utf16le'); }
    if (type === 13) {
      const [n, s] = length();
      const out = {};
      for (let i = 0; i < n; i++) out[object(uint(s + i * refSize, refSize))] = object(uint(s + (n + i) * refSize, refSize));
      return out;
    }
    return null;
  };
  try {
    const v = object(top);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function settingsFrom(prefs) {
  return {
    enabled: typeof prefs.Enabled === 'boolean' ? prefs.Enabled : DEFAULTS.enabled,
    port: Number.isInteger(prefs.Port) && prefs.Port >= 1024 && prefs.Port <= 65535 ? prefs.Port : DEFAULTS.port,
    keepAwake: typeof prefs.KeepAwake === 'boolean' ? prefs.KeepAwake : DEFAULTS.keepAwake,
  };
}

const xmlPlist = ({ enabled, port, keepAwake }) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Enabled</key>
\t<${enabled}/>
\t<key>KeepAwake</key>
\t<${keepAwake}/>
\t<key>Port</key>
\t<integer>${port}</integer>
</dict>
</plist>
`;

// Does the site answer from here? (The phone sleeps unless "stay awake" is on.)
function reachable(host, port) {
  return new Promise((resolve) => {
    if (!host) { resolve(false); return; }
    const req = http.get({ host, port, path: '/', timeout: 3000 }, (res) => { res.resume(); resolve(true); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

// ---------- status ----------
async function status(id) {
  const dev = device(id);
  const out = await exec(dev, `
echo @@prefs; [ -f ${PREFS} ] && base64 < ${PREFS} | tr -d '\\n'; echo
echo @@pid; ps ax -o pid=,command= | grep -E ' /usr/libexec/pocketserverd$' | tr -s ' ' | sed 's/^ //' | cut -d' ' -f1
echo @@ip; ipconfig getifaddr en0 2>/dev/null
echo @@home; [ -f ${ROOT}/index.html ] && head -c 4000 ${ROOT}/index.html | base64 | tr -d '\\n'; echo
echo @@sites; cd ${ROOT} 2>/dev/null && for f in *; do [ -d "$f" ] || continue
  echo "$(du -sk "$f" | cut -f1)|$(find "$f" -type f | wc -l | tr -d ' ')|$(stat -c %Y "$f")|$([ -f "$f/index.html" ] && echo 1 || echo 0)|$f"; done
echo @@loose; cd ${ROOT} 2>/dev/null && for f in *; do [ -f "$f" ] && echo "$f"; done
true`);
  const sec = {};
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('@@')) { cur = line.slice(2).trim(); sec[cur] = []; } else if (cur && line) sec[cur].push(line);
  }
  const settings = settingsFrom(parsePlist(Buffer.from(sec.prefs?.[0] || '', 'base64')));
  const ip = sec.ip?.[0]?.trim() || null;
  const homeHtml = Buffer.from(sec.home?.[0] || '', 'base64').toString('utf8');
  const homeSite = homeHtml.includes(HOME_MARK) ? homeHtml.split(HOME_MARK)[1].split(' ')[0] : null;
  const sites = (sec.sites || []).map((l) => {
    const [kb, files, mtime, index, ...name] = l.split('|');
    return { name: name.join('|'), size: Number(kb) * 1024, files: Number(files), modified: Number(mtime) * 1000, hasIndex: index === '1' };
  });
  const pid = Number(sec.pid?.[0]) || null;
  return {
    ...settings,
    running: Boolean(pid),
    pid,
    ip,
    url: ip ? `http://${ip}:${settings.port}/` : null,
    answering: settings.enabled && pid ? await reachable(ip, settings.port) : false,
    root: ROOT,
    // What "/" shows: a redirect to a site, some other index.html, or the list of folders.
    home: homeSite ? { kind: 'site', site: homeSite } : homeHtml ? { kind: 'custom' } : { kind: 'list' },
    sites,
    loose: (sec.loose || []).filter((f) => f !== 'index.html'),
  };
}

// ---------- settings ----------
// Written as XML; the daemon reads its plist when it starts, so it's restarted. cfprefsd is restarted too, or the Settings app would write its cached copy back.
async function saveSettings(id, req) {
  const dev = device(id);
  const body = await readJson(req);
  const cur = await status(id);
  const next = {
    enabled: typeof body.enabled === 'boolean' ? body.enabled : cur.enabled,
    keepAwake: typeof body.keepAwake === 'boolean' ? body.keepAwake : cur.keepAwake,
    port: body.port == null ? cur.port : Number(body.port),
  };
  if (!Number.isInteger(next.port) || next.port < 1024 || next.port > 65535) throw new HttpError(400, 'port must be 1024–65535');
  const b64 = Buffer.from(xmlPlist(next)).toString('base64');
  await exec(dev, `set -e
echo ${b64} | base64 -d > ${PREFS}.mkd
chown mobile:mobile ${PREFS}.mkd; chmod 600 ${PREFS}.mkd; mv ${PREFS}.mkd ${PREFS}
killall cfprefsd 2>/dev/null || true
launchctl stop ${LABEL}`);
  return { ok: true, ...next };
}

async function restart(id) {
  await exec(device(id), `launchctl stop ${LABEL}`);
  return { ok: true };
}

// ---------- deploying sites ----------
// begin → file (one per file, or one .zip with unzip=1) → commit, which swaps the staged copy in.
async function deployBegin(id, req) {
  const site = siteName((await readJson(req)).site);
  await exec(device(id), `rm -rf ${STAGING}/${site} && mkdir -p ${STAGING}/${site}`);
  return { ok: true, site };
}

function relPath(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!s || s.split('/').some((part) => !part || part === '.' || part === '..')) throw new HttpError(400, 'bad file path');
  return s;
}

async function deployFile(req, id, site, file, unzip) {
  const dev = device(id);
  const s = siteName(site);
  const { quote, sshPipeIn } = ssh();
  const dir = `${STAGING}/${s}`;
  const remote = unzip
    ? `test -d ${dir} || exit 3; t=$(mktemp /tmp/mkd-site.XXXXXX) && cat > "$t" && unzip -qo "$t" -d ${dir}; r=$?; rm -f "$t"; exit $r`
    : `test -d ${dir} || exit 3; f=${quote(`${dir}/${relPath(file)}`)}; mkdir -p "$(dirname "$f")" && cat > "$f"`;
  const r = await sshPipeIn(dev, remote, req);
  if (!r.ok) throw new HttpError(500, r.output.trim().split('\n').pop() || 'upload failed (start the deploy again)');
  return { ok: true };
}

async function deployCommit(id, req) {
  const site = siteName((await readJson(req)).site);
  const dir = `${STAGING}/${site}`;
  // A zip of a folder has everything one level down: lift it up when that's all there is.
  await exec(device(id), `set -e
test -d ${dir}
cd ${dir}
rm -rf __MACOSX .DS_Store
if [ ! -e index.html ] && [ "$(ls -A | wc -l | tr -d ' ')" = 1 ] && [ -d "$(ls -A)" ]; then
  d="$(ls -A)"; mv "$d" ../.mkd-lift-${site}; cd ..; rmdir ${dir}; mv .mkd-lift-${site} ${dir}
fi
mkdir -p ${ROOT}
chown -R mobile:mobile ${dir}; chmod -R u+rwX,go+rX ${dir}
rm -rf ${ROOT}/.mkd-old-${site}
[ -e ${ROOT}/${site} ] && mv ${ROOT}/${site} ${ROOT}/.mkd-old-${site}
mv ${dir} ${ROOT}/${site}
rm -rf ${ROOT}/.mkd-old-${site}
rmdir ${STAGING} 2>/dev/null || true`, 60000);
  return { ok: true, site };
}

async function removeSite(id, name) {
  const site = siteName(name);
  const dev = device(id);
  const cur = await status(id);
  await exec(dev, `rm -rf ${ROOT}/${site}`);
  // A home page that pointed at it would redirect nowhere.
  if (cur.home.kind === 'site' && cur.home.site === site) await exec(dev, `rm -f ${ROOT}/index.html`);
  return { ok: true };
}

// "/" redirects to a site, or (site: null) shows PocketServer's list of folders.
async function setHome(id, req) {
  const dev = device(id);
  const { site } = await readJson(req);
  if (site == null) {
    await exec(dev, `rm -f ${ROOT}/index.html`);
    return { ok: true };
  }
  const s = siteName(site);
  const html = `<!doctype html>\n${HOME_MARK}${s} -->\n<meta charset="utf-8">\n<meta http-equiv="refresh" content="0; url=/${s}/">\n<title>${s}</title>\n<a href="/${s}/">${s}</a>\n`;
  await exec(dev, `set -e
test -d ${ROOT}/${s}
echo ${Buffer.from(html).toString('base64')} | base64 -d > ${ROOT}/index.html
chown mobile:mobile ${ROOT}/index.html`);
  return { ok: true };
}

module.exports = { status, saveSettings, restart, deployBegin, deployFile, deployCommit, removeSite, setHome, parsePlist };
