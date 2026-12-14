// A light reading of a Caddyfile for the editor: the file becomes a list of top-level blocks
// (sites, the global options, snippets) and the text between them. Blocks that are commented
// out entirely count as disabled sites. Anything not edited is written back exactly as it was.

// Tailscale's address ranges: the "Tailnet only" option allows these and answers 403 to the rest.
export const TAILNET = '@tailnet remote_ip 100.64.0.0/10 fd7a:115c:a1e0::/48';

let nextId = 1;

// Net { minus } on a line, outside quotes and comments ({path} placeholders cancel out).
function braceDelta(line) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && line[i - 1] !== '\\') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  return depth;
}

const uncomment = (line) => line.replace(/^(\s*)#\s?/, '$1');
const isComment = (line) => line.trim().startsWith('#');
const isHeader = (line) => /^[^\s#{}][^{}]*\{\s*$/.test(line) || /^\{\s*$/.test(line);

// Lines start..end of a block whose first line is a header; null if it never closes.
function blockEnd(lines, start, transform = (l) => l) {
  let depth = 0;
  for (let j = start; j < lines.length; j++) {
    if (transform !== uncomment ? false : !isComment(lines[j])) return null;
    depth += braceDelta(transform(lines[j]));
    if (depth <= 0) return j;
  }
  return null;
}

function dedent(lines) {
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0]);
  if (!indents.length) return lines.map(() => '');
  let common = indents[0];
  for (const ind of indents) while (!ind.startsWith(common)) common = common.slice(0, -1);
  return lines.map((l) => (l.trim() ? l.slice(common.length).trimEnd() : ''));
}

function makeBlock(lines, comment, disabled) {
  const plain = disabled ? lines.map(uncomment) : lines;
  const header = plain[0].trim();
  const address = header.replace(/\{\s*$/, '').trim();
  const kind = address === '' ? 'global' : address.startsWith('(') ? 'snippet' : 'site';
  return {
    type: 'block',
    id: nextId++,
    kind,
    address,
    comment: comment.map((l) => uncomment(l).trim()),
    body: dedent(plain.slice(1, -1)),
    disabled,
    original: [...comment, ...lines],
    dirty: false,
  };
}

export function parse(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const items = [];
  let buffer = [];
  const flush = () => {
    if (buffer.length) items.push({ type: 'text', id: nextId++, lines: buffer });
    buffer = [];
  };
  // Comment lines right above a block (no blank line between) describe it.
  const takeComment = () => {
    let k = buffer.length;
    while (k > 0 && isComment(buffer[k - 1])) k--;
    const comment = buffer.slice(k);
    buffer = buffer.slice(0, k);
    return comment;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith(' ') && !line.startsWith('\t') && isHeader(line) && braceDelta(line) > 0) {
      const end = blockEnd(lines, i);
      if (end !== null) {
        const comment = takeComment();
        flush();
        items.push(makeBlock(lines.slice(i, end + 1), comment, false));
        i = end;
        continue;
      }
    }
    if (isComment(line) && !/^\s/.test(line)) {
      const plain = uncomment(line);
      if (isHeader(plain) && braceDelta(plain) > 0 && !plain.startsWith('{')) {
        const end = blockEnd(lines, i, uncomment);
        if (end !== null) {
          const comment = takeComment();
          flush();
          items.push(makeBlock(lines.slice(i, end + 1), comment, true));
          i = end;
          continue;
        }
      }
    }
    buffer.push(line);
  }
  flush();
  return items;
}

function render(block) {
  const out = [
    ...block.comment.map((c) => (c ? `# ${c}` : '#')),
    block.address ? `${block.address} {` : '{',
    ...block.body.map((l) => (l ? `    ${l}` : '')),
    '}',
  ];
  if (!block.disabled) return out;
  return out.map((l, i) => (i < block.comment.length ? l : l ? `# ${l}` : '#'));
}

export function serialize(items) {
  const text = items.flatMap((item) => (item.type === 'text' ? item.lines : item.dirty ? render(item) : item.original)).join('\n');
  return text.endsWith('\n') ? text : `${text}\n`;
}

// Removing a block can leave two runs of blank lines next to each other; keep one.
export function tidy(items) {
  const out = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (item.type === 'text' && last?.type === 'text') last.lines = [...last.lines, ...item.lines];
    else out.push(item.type === 'text' ? { ...item, lines: [...item.lines] } : item);
  }
  for (const item of out) {
    if (item.type !== 'text') continue;
    item.lines = item.lines.filter((l, i, all) => l.trim() || i === 0 || all[i - 1].trim());
  }
  return out;
}

export function newBlock({ address, comment, body }) {
  return { type: 'block', id: nextId++, kind: 'site', address, comment, body, disabled: false, original: [], dirty: true };
}

// What a site does, for its card.
export function describe(block) {
  const text = block.body.join('\n');
  const proxies = [...text.matchAll(/^\s*reverse_proxy\s+(?:@\S+\s+)?([^\s{]+)/gm)].map((m) => m[1]);
  const root = text.match(/^\s*root\s+(?:\*\s+)?([^\s{]+)/m)?.[1];
  const redir = text.match(/^\s*redir\s+(?:@\S+\s+)?([^\s{]+)/m)?.[1];
  const tags = [];
  if (/remote_ip\s+100\.64\./.test(text)) tags.push('Tailnet only');
  if (/^\s*bind\s+127\.0\.0\.1/m.test(text)) tags.push('Loopback only');
  if (/header_regexp\s+Origin/.test(text)) tags.push('Origin check');
  if (/try_files\s+\{path\}\s+\/index\.html/.test(text)) tags.push('SPA');
  if (/^\s*basic_?auth/m.test(text)) tags.push('Password');
  if (/^\s*encode\s/m.test(text)) tags.push('Compressed');

  if (block.kind === 'global') return { kind: 'custom', label: 'Global options', target: '', tags };
  if (block.kind === 'snippet') return { kind: 'custom', label: 'Snippet', target: '', tags };
  if (proxies.length) {
    if (redir) tags.push('Redirect');
    return { kind: 'proxy', label: 'Reverse proxy', target: [...new Set(proxies)].join(', '), tags };
  }
  if (root) return { kind: 'static', label: 'Static site', target: root, tags };
  if (redir) return { kind: 'redirect', label: 'Redirect', target: redir, tags };
  const respond = text.match(/^\s*respond\s+(.+)$/m)?.[1];
  return { kind: 'custom', label: 'Custom', target: respond ? `respond ${respond}` : '', tags };
}

// The form's fields for a body the form can show without losing anything, or null.
export function toForm(body) {
  let lines = body.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  let tailnet = false;
  if (lines[0] === TAILNET && lines[1] === 'handle @tailnet {' && lines.at(-2) === '}' && lines.at(-1) === 'respond 403') {
    tailnet = true;
    lines = lines.slice(2, -2);
  }
  let form = null;
  const proxy = lines.length === 1 && lines[0].match(/^reverse_proxy (\S+)$/);
  const redir = lines.length === 1 && lines[0].match(/^redir (\S+)( permanent)?$/);
  if (proxy) form = { type: 'proxy', upstream: proxy[1] };
  else if (redir) form = { type: 'redirect', to: redir[1], permanent: Boolean(redir[2]) };
  else {
    const root = lines.find((l) => /^root \* \S+$/.test(l));
    const rest = lines.filter((l) => l !== root);
    const known = new Set(['file_server', 'try_files {path} /index.html']);
    if (root && rest.includes('file_server') && rest.every((l) => known.has(l)) && new Set(rest).size === rest.length) {
      form = { type: 'static', root: root.split(' ')[2], spa: rest.includes('try_files {path} /index.html') };
    }
  }
  if (!form) return null;
  form.tailnet = tailnet;
  // Only when the form would write back the same lines (in any order).
  const again = toBody(form).map((l) => l.trim()).filter(Boolean).sort().join('\n');
  const now = body.map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).sort().join('\n');
  return again === now ? form : null;
}

export function toBody(form) {
  let inner;
  if (form.type === 'proxy') inner = [`reverse_proxy ${form.upstream.trim()}`];
  else if (form.type === 'static') inner = [`root * ${form.root.trim()}`, ...(form.spa ? ['try_files {path} /index.html'] : []), 'file_server'];
  else if (form.type === 'redirect') inner = [`redir ${form.to.trim()}${form.permanent ? ' permanent' : ''}`];
  else return dedent(form.body.replace(/\s+$/, '').split('\n'));
  if (!form.tailnet) return inner;
  return [TAILNET, 'handle @tailnet {', ...inner.map((l) => `    ${l}`), '}', 'respond 403'];
}
