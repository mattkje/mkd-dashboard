// The Caddyfile, for the editor behind an app whose service is caddy. Reading needs nothing
// (it is world-readable); saving goes through the root helper, which validates the new file
// with `caddy validate` before putting it in place and keeps the old one as Caddyfile.bak.
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { HttpError, childEnv, readJson, run } = require('./http');

const CADDYFILE = process.env.CADDYFILE || '/etc/caddy/Caddyfile';
const HELPER = process.env.HELPER || '/usr/local/libexec/mkd-dashboard-helper';
const MAX_SIZE = 512 * 1024;

function read() {
  try {
    const content = fs.readFileSync(CADDYFILE, 'utf8');
    return { path: CADDYFILE, content, mtime: fs.statSync(CADDYFILE).mtimeMs };
  } catch (err) {
    throw new HttpError(err.code === 'ENOENT' ? 404 : 500, `${CADDYFILE}: ${err.code || err.message}`);
  }
}

// Runs the helper with the new file on stdin; its output (caddy's error) explains a rejection.
function helper(action, input) {
  const dev = Boolean(process.env.HELPER);
  const [cmd, args] = dev || process.getuid?.() === 0 ? [HELPER, [action]] : ['sudo', ['-n', HELPER, action]];
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: childEnv() });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (err) => resolve({ ok: false, output: err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, output: output.trim() }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// {content, mtime, restart}: mtime guards against overwriting someone else's edit.
async function save(req) {
  const { content, mtime, restart } = await readJson(req, MAX_SIZE + 4096);
  if (typeof content !== 'string' || !content.trim()) throw new HttpError(400, 'empty Caddyfile');
  if (Buffer.byteLength(content) > MAX_SIZE) throw new HttpError(413, 'Caddyfile too large');
  const now = fs.statSync(CADDYFILE, { throwIfNoEntry: false });
  if (mtime && now && Math.abs(now.mtimeMs - mtime) > 1) throw new HttpError(409, 'The Caddyfile changed since you opened it. Reload it first.');
  const written = await helper('caddy-write', content.endsWith('\n') ? content : `${content}\n`);
  if (!written.ok) throw new HttpError(422, written.output || 'the helper refused the Caddyfile (is install.sh up to date?)');
  let restarted = null;
  if (restart) {
    require('./monitor').expect?.('app:Caddy');
    const result = process.getuid?.() === 0 ? await run('systemctl', ['restart', 'caddy.service'], { timeout: 60000 })
      : await run('sudo', ['-n', 'systemctl', 'restart', 'caddy.service'], { timeout: 60000 });
    if (!result.ok) throw new HttpError(500, `Saved, but restarting Caddy failed: ${result.stderr || 'no permission'}`);
    restarted = true;
  }
  console.log(`Caddyfile saved${restarted ? ', caddy restarted' : ''}`);
  return { ok: true, restarted, output: written.output, mtime: fs.statSync(CADDYFILE).mtimeMs };
}

module.exports = { read, save };
