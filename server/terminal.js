// Web terminal: a WebSocket per browser tab. With tmux installed each connection attaches to a
// named tmux session, so shells survive closed tabs, lost connections and dashboard restarts.
// Without tmux it runs a plain login shell that ends with the connection.
//
// Other servers (servers.json entries with "ssh") get the same through ssh: tmux runs there, and
// the browser's shell is `ssh -tt host tmux attach`. Every function takes the server id ('' = here).
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { WebSocketServer } = require('ws');
const auth = require('./auth');
const { HttpError, childEnv, readJson, run } = require('./http');

const PYTHON = process.env.PYTHON || 'python3';
const TMUX = process.env.TMUX_BIN || 'tmux';
const HELPER = path.join(__dirname, 'pty-helper.py');
const SHELL = process.env.SHELL || os.userInfo().shell || '/bin/bash';
const SESSION_PATTERN = /^[\w.-]{1,40}$/;
const HISTORY_LINES = 10000;
// What a new session can start with (?start=…). A fixed list, so the URL can't carry a command.
const STARTERS = { claude: 'claude' };
const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30'];
// Login scripts on the other machine may print banners before a command's output; this line marks where it starts.
const MARK = '__mkd_output__';

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const open = new Set();

// The ssh host of another server, or null for this one.
function sshHost(server) {
  if (!server) return null;
  const entry = require('./servers').load().find((s) => s.id === server);
  if (!entry?.ssh) throw new HttpError(404, 'no terminal for this server (add "ssh" to its servers.json entry)');
  return entry.ssh;
}

const quote = (arg) => `'${String(arg).replace(/'/g, `'\\''`)}'`;

// tmux here, or on the other server through ssh.
async function tmux(server, args) {
  const host = sshHost(server);
  if (!host) return run(TMUX, args);
  const result = await run('ssh', [...SSH_OPTIONS, '-T', host, `echo ${MARK}; tmux ${args.map(quote).join(' ')}`], { timeout: 20000 });
  const at = result.stdout.indexOf(`${MARK}\n`);
  const stdout = at >= 0 ? result.stdout.slice(at + MARK.length + 1) : result.stdout.replace(MARK, '');
  return { ...result, stdout };
}

const tmuxAvailable = new Map();
async function hasTmux(server = '') {
  if (!tmuxAvailable.has(server)) {
    const ok = (await tmux(server, ['-V'])).ok;
    // Remote checks are retried later, so installing tmux there needs no restart here.
    if (!server || ok) tmuxAvailable.set(server, ok);
    return ok;
  }
  return tmuxAvailable.get(server);
}

function checkSession(name) {
  if (!SESSION_PATTERN.test(name || '')) throw new HttpError(400, 'invalid session name');
  return name;
}

async function sessions(server = '') {
  if (!(await hasTmux(server))) return { tmux: false, sessions: [], claude: !server };
  const result = await tmux(server, ['list-sessions', '-F', '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}']);
  // "no server running" just means there are no sessions yet.
  const list = result.ok ? result.stdout.split('\n').filter((line) => line.split('\t').length === 4).map((line) => {
    const [name, windows, attached, created] = line.split('\t');
    return { name, windows: Number(windows), attached: Number(attached), created: Number(created) * 1000 };
  }) : [];
  return { tmux: true, sessions: list.sort((a, b) => a.created - b.created), claude: !server };
}

async function renameSession(name, req, server = '') {
  const { to } = await readJson(req);
  checkSession(to);
  const result = await tmux(server, ['rename-session', '-t', `=${checkSession(name)}`, to]);
  if (!result.ok) throw new HttpError(result.stderr.includes('duplicate') ? 409 : 404, result.stderr || 'no such session');
  return { ok: true };
}

// The session's scrollback as plain text, for selecting and copying (wrapped lines joined).
async function captureSession(name, server = '') {
  const result = await tmux(server, ['capture-pane', '-p', '-J', '-S', `-${HISTORY_LINES}`, '-t', `=${checkSession(name)}:`]);
  if (!result.ok) throw new HttpError(404, result.stderr || 'no such session');
  return { text: result.stdout.replace(/\s+$/, '') };
}

async function killSession(name, server = '') {
  const result = await tmux(server, ['kill-session', '-t', `=${checkSession(name)}`]);
  if (!result.ok) throw new HttpError(404, result.stderr || 'no such session');
  return { ok: true };
}

// Starts the session detached if needed, then returns the command that attaches to it.
async function tmuxCommand(name, size, start, server = '') {
  const target = `=${name}`;
  const host = sshHost(server);
  if (!(await tmux(server, ['has-session', '-t', target])).ok) {
    // Remote sessions start in the remote user's home (tmux's default for a detached session there).
    const args = ['new-session', '-d', '-s', name];
    if (!host) args.push('-c', os.homedir());
    if (size) args.push('-x', String(size.cols), '-y', String(size.rows));
    const created = await tmux(server, args);
    if (!created.ok) throw new Error(created.stderr || 'tmux new-session failed');
    // Typed into the shell rather than run as the session's command, so the shell stays when it exits.
    if (STARTERS[start] && !host) await tmux(server, ['send-keys', '-t', `${target}:`, STARTERS[start], 'Enter']);
  }
  // Every attach, so sessions made before these settings get them too. Mouse mode lets the wheel
  // scroll tmux history; set-clipboard sends text selected with the mouse to the browser (OSC 52).
  await tmux(server, ['set-option', '-t', target, 'mouse', 'on']);
  await tmux(server, ['set-option', '-s', 'set-clipboard', 'on']);
  if (host) return ['ssh', ...SSH_OPTIONS, '-tt', host, `tmux attach-session -t ${quote(target)}`];
  return [TMUX, 'attach-session', '-t', target];
}

function parseSize(params) {
  const cols = Math.trunc(Number(params.get('cols')));
  const rows = Math.trunc(Number(params.get('rows')));
  return cols > 0 && cols <= 1000 && rows > 0 && rows <= 1000 ? { cols, rows } : null;
}

// Cross-site WebSocket hijacking guard: the page must come from the same host.
function sameOrigin(req) {
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(req.headers.origin).host === host;
  } catch {
    return false;
  }
}

function handleUpgrade(req, socket, head) {
  if (!auth.isAuthed(req) || !sameOrigin(req)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  const params = new URL(req.url, 'http://x').searchParams;
  // A device's shell (Device manager): `adb shell`, or ssh for an Apple TV; no tmux.
  const device = params.get('device');
  if (device) {
    if (!/^[\w.-]{1,64}$/.test(device)) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      require('./devices').terminalCommand(device)
        .then((command) => connect(ws, auth.sessionKey(req), null, parseSize(params), null, '', null, command))
        .catch((err) => { ws.send(`\r\nCould not open the device shell: ${err.message}\r\n`); ws.close(); });
    });
    return;
  }
  // An ssh login to a device on the LAN (Network page): interactive, so a password prompt or a
  // new host key question shows in the terminal. Only addresses on this machine's own LAN; with
  // ?server=, a private address on that server's LAN, reached by ssh to the server and on from there.
  const sshTarget = params.get('ssh');
  if (sshTarget) {
    const lan = require('./lan');
    const user = params.get('user') || '';
    const via = params.get('server') || '';
    let viaHost = null;
    try {
      viaHost = via ? sshHost(via) : null;
    } catch {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    // That server's ssh alias for the device (from its scan), which carries its user and key.
    const alias = via && !user ? params.get('alias') || '' : '';
    const allowed = via ? lan.isPrivateIp(sshTarget) : lan.onLan(sshTarget);
    if (!allowed || (user && !lan.USER.test(user)) || (alias && !/^[\w.-]{1,64}$/.test(alias))) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const inner = ['ssh', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30'];
    let command;
    if (viaHost) {
      // The other server's own ssh settings (its ~/.ssh/config) apply to the second hop.
      command = ['ssh', ...SSH_OPTIONS, '-tt', viaHost, [...inner, '-tt', user ? `${user}@${sshTarget}` : alias || sshTarget].map(quote).join(' ')];
    } else {
      // Without a user, an ssh alias for that address (its user and key) if there is one.
      command = [...inner, user ? `${user}@${sshTarget}` : lan.sshAliases().get(sshTarget) || sshTarget];
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      connect(ws, auth.sessionKey(req), null, parseSize(params), null, '', null, command)
        .catch((err) => { ws.send(`\r\nCould not start ssh: ${err.message}\r\n`); ws.close(); });
    });
    return;
  }
  const name = params.get('session');
  const server = params.get('server') || '';
  let host = null;
  try {
    host = sshHost(server);
  } catch {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }
  if (name && !SESSION_PATTERN.test(name)) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    connect(ws, auth.sessionKey(req), name, parseSize(params), params.get('start'), server, host).catch((err) => {
      ws.send(`\r\nCould not start terminal: ${err.message}\r\n`);
      ws.close();
    });
  });
}

async function connect(ws, session, name, size, start, server, host, override = null) {
  // The browser starts typing and resizing as soon as the socket opens, while tmux may still be
  // starting: hold those messages until the shell is there, instead of losing them.
  const early = [];
  const hold = (raw) => early.push(raw);
  ws.on('message', hold);

  const plain = host ? ['ssh', ...SSH_OPTIONS, '-tt', host] : [SHELL, '-l'];
  const command = override || (name && (await hasTmux(server)) ? await tmuxCommand(name, size, start, server) : plain);
  if (ws.readyState !== ws.OPEN) return;
  const sizeEnv = size ? { PTY_COLS: String(size.cols), PTY_ROWS: String(size.rows) } : {};
  const child = spawn(PYTHON, [HELPER, ...command], {
    cwd: os.homedir(),
    env: childEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor', ...sizeEnv }),
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const entry = { ws, session };
  open.add(entry);
  console.log(`terminal opened${host ? ` on ${host}` : ''}${name ? ` (${name})` : ''}, ${open.size} open`);

  // Writes after the shell exits fail with EPIPE; the close handler below deals with that.
  child.stdin.on('error', () => {});
  child.stdio[3].on('error', () => {});

  // Chunks can split multi-byte characters; the decoders hold partial ones back.
  const out = new StringDecoder('utf8');
  const err = new StringDecoder('utf8');
  child.stdout.on('data', (chunk) => ws.send(out.write(chunk)));
  child.stderr.on('data', (chunk) => ws.send(err.write(chunk)));
  child.on('error', (error) => {
    ws.send(`\r\nCould not start terminal: ${error.message}\r\n`);
    ws.close();
  });
  // 4000 tells the browser the shell or session ended, rather than the connection dropping.
  child.on('close', (code) => {
    ws.send(`\r\n[${name ? 'detached' : 'process exited'}${code ? ` with code ${code}` : ''}]\r\n`);
    ws.close(4000, 'ended');
  });

  const handle = (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.type === 'input' && typeof message.data === 'string') child.stdin.write(message.data);
    if (message.type === 'resize') {
      const cols = Math.trunc(message.cols);
      const rows = Math.trunc(message.rows);
      if (cols > 0 && cols <= 1000 && rows > 0 && rows <= 1000) child.stdio[3].write(`${cols} ${rows}\n`);
    }
  };
  ws.off('message', hold);
  ws.on('message', handle);
  early.forEach(handle);
  // For tmux this only detaches the client; the session keeps running.
  ws.on('close', () => {
    open.delete(entry);
    child.kill('SIGTERM');
    console.log(`terminal closed, ${open.size} open`);
  });
}

// Signing out closes that session's terminals.
auth.onLogout((session) => {
  for (const entry of open) if (entry.session === session) entry.ws.close();
});

module.exports = { handleUpgrade, sessions, killSession, renameSession, captureSession };
