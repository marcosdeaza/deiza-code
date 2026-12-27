/**
 * DEIZA CODE — Local Execution Tools
 * Surgical file reading, writing, editing with visual diffs, shell execution, and searches.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const os = require('os');
const { spawn } = require('child_process');
const { IGNORED_DIRS, HOME_SKIP, isBroadFolder } = require('./context');
const { staticExtract, needsBrowser } = require('./scrape');

const MAX_TOOL_OUTPUT = 40000;
const READ_MAX_LINES = 2000;
const WALK_MS = 9000;          // a search never holds the turn longer than this

/** "~" and "~/x" are the user's home, as in a shell. */
function resolvePath(p) {
  const raw = String(p || '.');
  const expanded = raw === '~' ? os.homedir() : /^~[\\/]/.test(raw) ? path.join(os.homedir(), raw.slice(2)) : raw;
  return path.resolve(process.cwd(), expanded);
}

function globRegex(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { const end = g.indexOf('}', i); if (end > i) { re += `(?:${g.slice(i + 1, end).split(',').map(x => x.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})`; i = end; } else re += '\\{'; }
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** Walk files breadth-first with a time budget. `visit` returns false to stop. */
async function walkFiles(root, visit) {
  const until = Date.now() + WALK_MS;
  const broad = isBroadFolder(root);
  const queue = [root];
  let steps = 0;
  while (queue.length) {
    const dir = queue.shift();
    let entries = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github') || (broad && dir === root && HOME_SKIP.has(e.name))) continue;
        queue.push(full);
      } else if (e.isFile() && (await visit(full, e.name)) === false) return { complete: false };
      if (++steps % 200 === 0 && Date.now() > until) return { complete: false, timedOut: true };
    }
    if (Date.now() > until) return { complete: false, timedOut: true };
  }
  return { complete: true };
}

function countLines(text) {
  if (!text) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

// ── commands left running (dev servers, watchers) ─────────────────────────────
const background = new Map();   // id -> { child, command, output, exit, startedAt }
let backgroundSeq = 0;
const BACKGROUND_CAP = 200000;

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-child.pid, 'SIGTERM');
  } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}
const commandEnv = () => ({ ...process.env, CI: 'true', DEBIAN_FRONTEND: 'noninteractive', FORCE_COLOR: '0', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' });

async function startBackground(command, cwd) {
  const id = `bg${++backgroundSeq}`;
  const child = spawn(command, { cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true, env: commandEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const job = { id, child, command, output: '', read: 0, exit: null, startedAt: Date.now() };
  background.set(id, job);
  const push = (d) => { job.output += d.toString('utf8'); if (job.output.length > BACKGROUND_CAP) { const cut = job.output.length - BACKGROUND_CAP; job.output = job.output.slice(cut); job.read = Math.max(0, job.read - cut); } };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('error', (err) => { push(Buffer.from(err.message)); job.exit = 127; });
  child.on('close', (code) => { job.exit = code ?? 1; });
  await new Promise(r => setTimeout(r, 1500));   // enough to see it start, or fail at once
  job.read = job.output.length;
  return { id, command, background: true, running: job.exit === null, exit_code: job.exit ?? undefined, output: job.output.slice(-6000), note: job.exit === null ? 'Sigue en marcha. Usa command_output para leer lo nuevo y command_stop para pararlo.' : 'Terminó enseguida.' };
}
function stopBackground() { for (const job of background.values()) if (job.exit === null) killTree(job.child); background.clear(); }

function insideWorkspace(fullPath) {
  const root = path.resolve(process.cwd());
  const rel = path.relative(root, fullPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Commands that destroy data: COPILOT mode asks before running them, BUILD mode runs them
// (it is the autonomous mode) except the catastrophic ones below, which are never executed.
const RISKY_PATTERNS = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+push\s+.*--force\b/i,
  /\bdrop\s+(database|table)\b/i,
  /\btruncate\s+table\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /:>\s*\//,
  /\b(rmdir|rd)\s+\/s\b/i,
  /\bdel\s+.*\/[sq]\b/i,
];

// Never run, in any mode: wiping the machine, the disk or the whole home directory.
const CATASTROPHIC_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*\s+(\/|\/\*|~|~\/|\$HOME|\/home|\/Users|\/etc|\/usr|\/var|\/boot)(\s|$)/i,
  /\brm\s+-[a-z]*r[a-z]*\s+--no-preserve-root/i,
  /\bmkfs(\.[a-z0-9]+)?\s+\/dev\//i,
  /\bdd\s+.*of=\/dev\/(sd|nvme|disk|hd|mmcblk)/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
  /\bformat\s+[a-z]:/i,
  /\b(rd|rmdir)\s+\/s\s+\/q\s+[a-z]:\\?(\s|$)/i,
  /\bshutdown\b|\breboot\b|\bhalt\b|\bpoweroff\b/i,
];

function isCommandRisky(command) {
  return RISKY_PATTERNS.some(p => p.test(command || ''));
}

function isCommandCatastrophic(command) {
  return CATASTROPHIC_PATTERNS.some(p => p.test(command || ''));
}

// Web and image search go through the Deiza account server (same pipeline as the chat).
// The CLI sets an API key, the desktop app its session token, via setSearchAuth().
let searchAuth = { base: 'https://deiza.org', headers: {} };
function setSearchAuth({ base, apiKey, token } = {}) {
  const headers = {};
  if (apiKey) { headers['Authorization'] = `Bearer ${apiKey}`; headers['X-Api-Key'] = apiKey; }
  if (token) headers['X-Auth-Token'] = token;
  searchAuth = { base: String(base || 'https://deiza.org').replace(/\/+$/, ''), headers };
}

function deizaSearch(body, timeout = 30000) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(`${searchAuth.base}/api/code/search`); } catch { return resolve({ error: 'Servidor de búsqueda no válido.' }); }
    const payload = JSON.stringify(body);
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, {
      method: 'POST', timeout,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'User-Agent': 'deiza-code', ...searchAuth.headers },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf-8');
      res.on('data', (c) => { if (raw.length < 400000) raw += c; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(raw); } catch { /* not JSON */ }
        if (res.statusCode === 401 || res.statusCode === 403) return resolve({ error: 'La búsqueda necesita una sesión de Deiza válida. Vuelve a iniciar sesión.' });
        if (res.statusCode >= 400 || !data) return resolve({ error: (data && (data.message || data.error)) || `La búsqueda falló (HTTP ${res.statusCode}).` });
        resolve(data);
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ error: err.message === 'timeout' ? 'La búsqueda tardó demasiado. Vuelve a intentarlo.' : err.message }));
    req.end(payload);
  });
}

const DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
const IMAGE_MAGIC = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47]], ['image/jpeg', [0xff, 0xd8, 0xff]], ['image/gif', [0x47, 0x49, 0x46]],
  ['image/webp', [0x52, 0x49, 0x46, 0x46]], ['image/avif', null], ['image/svg+xml', null],
];
function sniffImage(buf) {
  for (const [type, magic] of IMAGE_MAGIC) if (magic && magic.every((b, i) => buf[i] === b)) return type;
  if (buf.length > 12 && buf.toString('latin1', 4, 12).match(/ftyp(avif|heic|mif1)/)) return 'image/avif';
  const head = buf.slice(0, 400).toString('utf-8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

function downloadBuffer(target, redirects = 0) {
  return new Promise((resolve) => {
    const client = target.protocol === 'https:' ? https : http;
    const req = client.get(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36 deiza-code', 'Accept': 'image/avif,image/webp,image/*,*/*;q=0.8' },
      timeout: 25000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) return resolve({ error: 'Demasiadas redirecciones.' });
        let next;
        try { next = new URL(res.headers.location, target); } catch { return resolve({ error: 'Redirección no válida.' }); }
        if (!/^https?:$/.test(next.protocol)) return resolve({ error: 'Redirección a un protocolo no admitido.' });
        return downloadBuffer(next, redirects + 1).then(resolve);
      }
      if (res.statusCode !== 200) { res.resume(); return resolve({ error: `El servidor respondió HTTP ${res.statusCode}. Prueba con otra URL de image_search.` }); }
      const declared = Number(res.headers['content-length'] || 0);
      if (declared > DOWNLOAD_MAX_BYTES) { res.resume(); return resolve({ error: 'El archivo supera 25 MB.' }); }
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > DOWNLOAD_MAX_BYTES) { req.destroy(); resolve({ error: 'El archivo supera 25 MB.' }); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), contentType: String(res.headers['content-type'] || ''), finalUrl: target.toString() }));
      res.on('error', (err) => resolve({ error: err.message }));
    });
    req.on('timeout', () => req.destroy(new Error('La descarga tardó demasiado.')));
    req.on('error', (err) => resolve({ error: err.message }));
  });
}

function getPage(url, redirects = 0) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(url); } catch { return resolve({ error: `URL no válida: ${url}` }); }
    if (!/^https?:$/.test(target.protocol)) return resolve({ error: 'Solo se admiten URLs http(s).' });
    const client = target.protocol === 'https:' ? https : http;
    const req = client.get(target, {
      timeout: 20000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DeizaCode/3; +https://deiza.org)', Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5', 'Accept-Language': 'es,en;q=0.8', 'Accept-Encoding': 'gzip, deflate, br' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 6) return resolve({ error: 'Demasiadas redirecciones.' });
        return resolve(getPage(new URL(res.headers.location, target).toString(), redirects + 1));
      }
      const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
      const stream = encoding === 'gzip' || encoding === 'deflate' ? res.pipe(zlib.createUnzip()) : encoding === 'br' ? res.pipe(zlib.createBrotliDecompress()) : res;
      const chunks = [];
      let size = 0;
      const done = () => {
        const buf = Buffer.concat(chunks);
        const type = String(res.headers['content-type'] || '');
        const charset = (/charset=([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 2000).toString('latin1')) || [])[1] || 'utf-8';
        let body;
        try { body = new TextDecoder(charset).decode(buf); } catch { body = buf.toString('utf8'); }
        resolve({ url: target.toString(), status: res.statusCode, type, body });
      };
      stream.on('data', (c) => { size += c.length; if (size > 4 * 1024 * 1024) { done(); req.destroy(); } else chunks.push(c); });
      stream.on('end', done);
      stream.on('error', (err) => resolve({ error: err.message }));
    });
    req.on('timeout', () => req.destroy(new Error('La página tardó demasiado en responder.')));
    req.on('error', (err) => resolve({ error: err.message }));
  });
}

/** Exact replacement, forgiving only about line endings and trailing spaces. */
function applyEdit(content, oldString, newString, all = false) {
  let oldStr = String(oldString ?? '');
  let next = String(newString ?? '');
  if (!oldStr) return { error: 'old_string está vacío. Para crear un archivo usa write_file.' };
  if (oldStr === next) return { error: 'old_string y new_string son iguales.' };
  let count = content.split(oldStr).length - 1;
  if (!count && content.includes('\r\n') && !oldStr.includes('\r\n')) {
    oldStr = oldStr.replace(/\n/g, '\r\n');
    next = next.replace(/\r?\n/g, '\r\n');
    count = content.split(oldStr).length - 1;
  }
  if (!count) {
    const trim = (t) => t.split('\n').map(l => l.trimEnd());
    const lines = content.split('\n');
    const wanted = trim(oldStr.replace(/\r/g, ''));
    const have = trim(content);
    const hits = [];
    for (let i = 0; i + wanted.length <= have.length; i++) if (wanted.every((l, j) => l === have[i + j])) hits.push(i);
    if (hits.length === 1 && wanted.length > 1) {
      lines.splice(hits[0], wanted.length, ...next.split('\n'));
      return { content: lines.join('\n'), count: 1 };
    }
    return { error: 'No se encontró ese texto exacto. Lee el archivo con read_file y copia el fragmento tal cual está.' };
  }
  if (count > 1 && !all) return { error: `El texto aparece ${count} veces: añade líneas de alrededor para que sea único, o usa replace_all=true.` };
  return { content: content.split(oldStr).join(next), count };
}

const Tools = {
  async read_file({ path: targetPath, start_line, end_line }) {
    try {
      const fullPath = resolvePath(targetPath);
      if (!fs.existsSync(fullPath)) {
        return { error: `No existe el archivo: ${targetPath}` };
      }
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        return { error: `${targetPath} is a directory, not a file. Use list_dir instead.` };
      }
      const buf = fs.readFileSync(fullPath);
      if (buf.subarray(0, 8000).includes(0)) return { error: `${targetPath} es un archivo binario (${buf.length} bytes). Usa view_image si es una imagen, o run_command con la herramienta adecuada.` };
      const lines = buf.toString('utf-8').split('\n');
      const start = Math.max(1, Math.floor(Number(start_line) || 1));
      const asked = Math.floor(Number(end_line) || lines.length);
      const end = Math.min(lines.length, asked, start + READ_MAX_LINES - 1);
      const content = lines.slice(start - 1, end).map((l, i) => `${start + i} | ${l.length > 2000 ? `${l.slice(0, 2000)}…` : l}`).join('\n');
      return { path: targetPath, total_lines: lines.length, showing_range: [start, end], content, ...(end < Math.min(asked, lines.length) ? { note: `Sigue en la línea ${end + 1}: pide otro tramo con start_line.` } : {}) };
    } catch (err) {
      return { error: err.message };
    }
  },

  async write_file({ path: targetPath, content }) {
    try {
      const fullPath = resolvePath(targetPath);
      const dir = path.dirname(fullPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      const existed = fs.existsSync(fullPath);
      fs.writeFileSync(fullPath, String(content ?? ''), 'utf-8');

      return {
        path: targetPath,
        status: existed ? 'overwritten' : 'created',
        bytes_written: Buffer.byteLength(content, 'utf-8'),
        lines: countLines(content),
      };
    } catch (err) {
      return { error: err.message };
    }
  },

  async append_file({ path: targetPath, content }) {
    try {
      const fullPath = resolvePath(targetPath);
      const dir = path.dirname(fullPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const existed = fs.existsSync(fullPath);
      const before = existed ? fs.readFileSync(fullPath, 'utf-8') : '';
      const glue = existed && before.length && !before.endsWith('\n') && !String(content).startsWith('\n') ? '\n' : '';
      fs.appendFileSync(fullPath, glue + String(content ?? ''), 'utf-8');
      const after = fs.readFileSync(fullPath, 'utf-8');
      return {
        path: targetPath,
        status: existed ? 'appended' : 'created',
        bytes_appended: Buffer.byteLength(String(content ?? ''), 'utf-8'),
        total_lines: countLines(after),
      };
    } catch (err) {
      return { error: err.message };
    }
  },

  async delete_path({ path: targetPath, recursive = false }, ctx = {}) {
    try {
      const fullPath = resolvePath(targetPath);
      if (isBroadFolder(fullPath) || fullPath === path.resolve(process.cwd()) || (!insideWorkspace(fullPath) && !ctx.approvedOutside)) {
        return { error: 'No se puede borrar la carpeta de trabajo, la carpeta personal ni un disco entero; fuera de la carpeta hace falta permiso.' };
      }
      if (!fs.existsSync(fullPath)) return { error: `Path not found: ${targetPath}` };
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        if (!recursive) return { error: `${targetPath} es un directorio: pasa recursive=true para borrarlo con su contenido.` };
        fs.rmSync(fullPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(fullPath);
      }
      return { path: targetPath, status: 'deleted' };
    } catch (err) {
      return { error: err.message };
    }
  },

  async move_path({ from, to }, ctx = {}) {
    try {
      const src = resolvePath(from);
      const dst = resolvePath(to);
      if ((!insideWorkspace(src) || !insideWorkspace(dst)) && !ctx.approvedOutside) return { error: 'Solo se pueden mover rutas dentro del workspace actual.' };
      if (!fs.existsSync(src)) return { error: `Path not found: ${from}` };
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return { from, to, status: 'moved' };
    } catch (err) {
      return { error: err.message };
    }
  },

  async fetch_url({ url, max_chars = 40000 }) {
    const page = await getPage(url);
    if (page.error) return page;
    const limit = Math.min(Math.max(Number(max_chars) || 40000, 1000), 120000);
    const html = /html/i.test(page.type) || /^\s*<(!doctype|html)/i.test(page.body);
    const text = html ? staticExtract(page.body, page.url, ['markdown']).markdown : page.body;
    return { url: page.url, status: page.status, content_type: page.type, truncated: text.length > limit, content: text.slice(0, limit),
      ...(html && needsBrowser(page.body) ? { note: 'La página se construye con JavaScript: usa scrape_page con render=true o browser_open.' } : {}) };
  },

  async scrape_page({ url, what, rows, fields, render, next, max_pages = 1, limit = 200, save_to }, ctx = {}) {
    const kinds = (Array.isArray(what) && what.length ? what : ['markdown']).filter(w => ['markdown', 'links', 'images', 'tables', 'structured'].includes(w));
    const hasFields = Boolean(rows || (fields && Object.keys(fields).length));
    const pages = Math.min(Math.max(Math.floor(Number(max_pages) || 1), 1), 20);
    const cap = Math.min(Math.max(Math.floor(Number(limit) || 200), 1), 2000);
    const out = [];
    const records = [];
    const seen = new Set();
    let target = url;
    let browserError = '';
    while (target && out.length < pages && !seen.has(target)) {
      if (ctx.signal?.aborted) break;
      seen.add(target);
      if (out.length) await new Promise(r => setTimeout(r, 700));   // be a polite visitor
      let page = null;
      if (!render && !hasFields && !next) {
        const got = await getPage(target);
        if (got.error) { if (!out.length) return got; break; }
        if (got.status >= 400 && !out.length && ![401, 403, 429].includes(got.status)) return { error: `La página respondió HTTP ${got.status}.`, url: got.url };
        if (got.status < 400 && !needsBrowser(got.body)) page = staticExtract(got.body, got.url, kinds);
      }
      if (!page) {
        if (!ctx.renderPage) browserError = 'No hay un navegador disponible en este equipo.';
        else {
          const got = await ctx.renderPage({ url: target, rows, fields, next, limit: cap, html: !hasFields }, ctx.signal);
          if (got.error && !got.url) browserError = got.error;
          else {
            page = hasFields ? { url: got.url, title: got.title, ...(got.fields ? { fields: got.fields } : {}), ...(got.error ? { error: got.error } : {}), matched: got.matched } : staticExtract(got.html || '', got.url, kinds);
            if (Array.isArray(got.records)) records.push(...got.records);
            page.next = got.next || '';
          }
        }
      }
      if (!page) { if (!out.length) return { error: browserError || 'No se pudo leer la página.', url: target }; break; }
      const following = page.next;
      delete page.next;
      out.push(page);
      if (records.length >= cap) break;
      target = next && following && /^https?:/.test(following) ? following : '';
    }
    const result = out.length === 1 ? { ...out[0] } : { pages: out };
    if (hasFields && rows) { result.records = records.slice(0, cap); result.total_records = result.records.length; }
    if (save_to) {
      const file = resolvePath(save_to);
      if (!insideWorkspace(file) && !ctx.approvedOutside) return { error: 'save_to debe estar dentro de la carpeta de trabajo.' };
      const data = rows ? result.records : result;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (/\.csv$/i.test(file) && Array.isArray(data) && data.length && typeof data[0] === 'object') {
        const cols = [...new Set(data.flatMap(r => Object.keys(r || {})))];
        // a leading = + - @ would run as a formula when the CSV is opened in a spreadsheet
        const cell = (v) => { let t = String(v ?? ''); if (/^[=+\-@\t]/.test(t) && !/^[+-]?[\d.,\s]+%?$/.test(t)) t = `'${t}`; return /[",\n;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
        fs.writeFileSync(file, `\ufeff${[cols.map(cell).join(','), ...data.map(r => cols.map(c => cell(r[c])).join(','))].join('\n')}\n`);
      } else if (/\.md$/i.test(file)) fs.writeFileSync(file, out.map(p => `# ${p.title || p.url}\n\n${p.url}\n\n${p.markdown || ''}`).join('\n\n---\n\n'));
      else fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
      return { saved_to: path.relative(process.cwd(), file) || file, pages_read: out.length, total_records: result.total_records, sample: rows ? result.records.slice(0, 3) : undefined, title: out[0].title };
    }
    return result;
  },

  async web_search({ query, num = 6 }) {
    if (!query || !String(query).trim()) return { error: 'query es obligatorio.' };
    const res = await deizaSearch({ query: String(query).slice(0, 300), type: 'web', num: Math.min(Math.max(Number(num) || 6, 1), 10) });
    if (res.error) return res;
    return { query: res.query, answer: res.answer || '', results: res.results || [], note: 'Usa fetch_url sobre un resultado para leer la página completa.' };
  },

  async image_search({ query, num = 6, language = 'es' }) {
    if (!query || !String(query).trim()) return { error: 'query es obligatorio.' };
    const res = await deizaSearch({ query: String(query).slice(0, 300), type: 'images', num: Math.min(Math.max(Number(num) || 6, 1), 12), language });
    if (res.error) return res;
    const results = (res.results || []).map(r => ({ url: r.url, title: r.title, source_page: r.source }));
    if (!results.length) return { query: res.query, results, note: 'Sin resultados verificados. Reformula con el sujeto concreto (por ejemplo "torre eiffel noche" en vez de una frase larga) o prueba en inglés con language="en".' };
    return { query: res.query, results, note: 'URLs comprobadas. Guarda las que uses con download_file dentro del proyecto (p. ej. assets/img/nombre.jpg) y referencia la ruta local; no enlaces la URL remota en producción.' };
  },

  async download_file({ url, path: filePath, overwrite = false }, ctx = {}) {
    let target;
    try { target = new URL(url); } catch { return { error: `URL no válida: ${url}` }; }
    if (!/^https?:$/.test(target.protocol)) return { error: 'Solo se admiten URLs http(s).' };
    if (!filePath) return { error: 'path es obligatorio.' };
    const fullPath = resolvePath(filePath);
    if (!insideWorkspace(fullPath) && !ctx.approvedOutside) return { error: 'La descarga debe guardarse dentro de la carpeta del proyecto.' };
    if (fs.existsSync(fullPath) && !overwrite) return { error: `${filePath} ya existe. Usa otro nombre u overwrite=true.` };
    const res = await downloadBuffer(target);
    if (res.error) return { error: res.error };
    const buf = res.buffer;
    if (!buf.length) return { error: 'El servidor devolvió un archivo vacío.' };
    const sniffed = sniffImage(buf);
    const ext = path.extname(fullPath).toLowerCase();
    const wantsImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg'].includes(ext);
    if (wantsImage && !sniffed) {
      return { error: `La URL no devolvió una imagen (${res.contentType || 'tipo desconocido'}); probablemente es una página HTML o un bloqueo anti-hotlink. Prueba con otra URL de image_search.` };
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, buf);
    const out = { path: path.relative(process.cwd(), fullPath), bytes: buf.length, content_type: sniffed || res.contentType };
    if (wantsImage && sniffed && sniffed !== { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml' }[ext]) {
      out.warning = `El contenido real es ${sniffed}; los navegadores lo muestran igual, pero puedes renombrar la extensión si lo prefieres.`;
    }
    return out;
  },

  async update_plan({ steps }) {
    if (!Array.isArray(steps) || !steps.length) return { error: 'steps debe ser una lista de {title, status}.' };
    const clean = steps.slice(0, 30).map((st, i) => ({
      id: i + 1,
      title: String((st && st.title) || '').slice(0, 140),
      status: ['pending', 'in_progress', 'done', 'skipped'].includes(st && st.status) ? st.status : 'pending',
    })).filter(st => st.title);
    Tools._lastPlan = clean;
    return { status: 'plan_updated', steps: clean, done: clean.filter(s => s.status === 'done').length, total: clean.length };
  },

  async edit_file({ path: targetPath, old_string, new_string, replace_all = false }) {
    try {
      const fullPath = resolvePath(targetPath);
      if (!fs.existsSync(fullPath)) return { error: `No existe el archivo: ${targetPath}` };
      const content = fs.readFileSync(fullPath, 'utf-8');
      const edit = applyEdit(content, old_string, new_string, replace_all);
      if (edit.error) return { error: `${edit.error} (${targetPath})` };
      fs.writeFileSync(fullPath, edit.content, 'utf-8');
      return { path: targetPath, status: 'edited', occurrences_replaced: edit.count };
    } catch (err) {
      return { error: err.message };
    }
  },

  async find_files({ pattern, path: targetPath = '.', max_results = 200 }) {
    const root = resolvePath(targetPath);
    if (!fs.existsSync(root)) return { error: `No existe la carpeta: ${targetPath}` };
    let glob = String(pattern || '').trim();
    if (!glob) return { error: 'pattern es obligatorio, por ejemplo "**/*.ts" o "*factura*".' };
    if (!glob.includes('/')) glob = `**/${/[*?{]/.test(glob) ? glob : `*${glob}*`}`;
    const re = globRegex(glob);
    const found = [];
    const max = Math.min(Math.max(Number(max_results) || 200, 1), 1000);
    const walk = await walkFiles(root, async (full) => {
      if (!re.test(path.relative(root, full).split(path.sep).join('/'))) return true;
      let mtime = 0;
      try { mtime = (await fs.promises.stat(full)).mtimeMs; } catch { /* gone */ }
      found.push({ full, mtime });
      return found.length < max;
    });
    found.sort((a, b) => b.mtime - a.mtime);
    const show = (f) => { const r = path.relative(process.cwd(), f); return r.startsWith('..') ? f : r; };
    return { pattern, total: found.length, files: found.map(f => show(f.full)), ...(walk.timedOut ? { note: 'Búsqueda parcial: indica una carpeta más concreta con path.' } : {}) };
  },

  async list_dir({ path: targetPath = '.' }) {
    try {
      const fullPath = resolvePath(targetPath);
      if (!fs.existsSync(fullPath)) return { error: `Directory not found: ${targetPath}` };

      const entries = fs.readdirSync(fullPath, { withFileTypes: true });
      const items = entries.slice(0, 500).map(e => {
        let size = null;
        let dir = e.isDirectory();
        try { const st = fs.statSync(path.join(fullPath, e.name)); dir = st.isDirectory(); if (!dir) size = st.size; } catch { /* broken link */ }
        return { name: e.name, type: dir ? 'directory' : 'file', size_bytes: size };
      });

      return {
        directory: targetPath,
        total_items: entries.length,
        items,
      };
    } catch (err) {
      return { error: err.message };
    }
  },

  async command_output({ id }) {
    const job = background.get(String(id || ''));
    if (!job) return { error: `No hay ningún comando en segundo plano con id ${id}. Activos: ${[...background.keys()].join(', ') || 'ninguno'}.` };
    const fresh = job.output.slice(job.read);
    job.read = job.output.length;
    return { id: job.id, command: job.command, running: job.exit === null, exit_code: job.exit ?? undefined, output: fresh.slice(-20000) || '(sin salida nueva)' };
  },

  async command_stop({ id }) {
    const job = background.get(String(id || ''));
    if (!job) return { error: `No hay ningún comando en segundo plano con id ${id}.` };
    killTree(job.child);
    background.delete(job.id);
    return { id: job.id, status: 'stopped', output: job.output.slice(-3000) };
  },

  async set_workdir({ path: targetPath, create = false }) {
    try {
      const full = resolvePath(targetPath);
      if (!fs.existsSync(full)) {
        if (!create) return { error: `No existe la carpeta ${full}. Pasa create=true para crearla.` };
        fs.mkdirSync(full, { recursive: true });
      }
      if (!fs.statSync(full).isDirectory()) return { error: `${full} no es una carpeta.` };
      process.chdir(full);
      return { workdir: full, status: 'changed' };
    } catch (err) {
      return { error: err.message };
    }
  },

  async search_files({ query, path: targetPath = '.', is_regex = false, file_glob = '', context = 0, max_results = 80 }) {
    try {
      const root = resolvePath(targetPath);
      if (!fs.existsSync(root)) return { error: `No existe la ruta: ${targetPath}` };
      const needle = String(query || '');
      if (!needle) return { error: 'query es obligatorio.' };
      const regex = is_regex ? new RegExp(needle, 'i') : null;
      const lower = needle.toLowerCase();
      const glob = file_glob ? globRegex(String(file_glob).includes('/') ? file_glob : `**/${file_glob}`) : null;
      const max = Math.min(Math.max(Number(max_results) || 80, 1), 400);
      const around = Math.min(Math.max(Number(context) || 0, 0), 6);
      const matches = [];
      const scan = async (full) => {
        if (glob && !glob.test(path.relative(root, full).split(path.sep).join('/'))) return true;
        let buf;
        try {
          if ((await fs.promises.stat(full)).size > 2 * 1024 * 1024) return true;
          buf = await fs.promises.readFile(full);
        } catch { return true; }
        if (buf.subarray(0, 4000).includes(0)) return true;
        const lines = buf.toString('utf-8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!(regex ? regex.test(lines[i]) : lines[i].toLowerCase().includes(lower))) continue;
          const rel = path.relative(process.cwd(), full);
          const hit = { file: rel.startsWith('..') ? full : rel || path.basename(full), line: i + 1, content: lines[i].trim().slice(0, 300) };
          if (around) hit.around = lines.slice(Math.max(0, i - around), i + around + 1).join('\n').slice(0, 1500);
          matches.push(hit);
          if (matches.length >= max) return false;
        }
        return true;
      };
      const walk = fs.statSync(root).isFile() ? (await scan(root), { complete: true }) : await walkFiles(root, scan);
      return { query, matches_count: matches.length, matches, ...(walk.timedOut ? { note: 'Búsqueda parcial: indica una carpeta más concreta con path.' } : {}) };
    } catch (err) {
      return { error: err.message };
    }
  },

  async view_image({ path: imagePath }) {
    try {
      const fullPath = resolvePath(imagePath);
      if (!fs.existsSync(fullPath)) {
        return { error: `Imagen no encontrada: ${imagePath}` };
      }
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        return { error: `${imagePath} es un directorio, no una imagen.` };
      }

      const ext = path.extname(fullPath).toLowerCase().replace('.', '');
      const valid = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'];
      if (!valid.includes(ext)) {
        return { error: `Formato de imagen no soportado (.${ext}). Formatos: png, jpg, jpeg, webp, gif, svg` };
      }

      const mimeType = ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
      const buf = fs.readFileSync(fullPath);
      const b64 = buf.toString('base64');

      return {
        path: imagePath,
        mime_type: mimeType,
        size_bytes: stat.size,
        data_url: `data:${mimeType};base64,${b64}`,
        note: `Imagen cargada con éxito (${stat.size} bytes). Los datos visuales están disponibles para el modelo multimodal.`,
      };
    } catch (err) {
      return { error: err.message };
    }
  },
};

const TOOL_DEFINITIONS = [
  {
    name: 'read_file',
    description: 'Read a text file with line numbers (up to 2000 lines per call). Use start_line/end_line for a range of a big file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute file path.' },
        start_line: { type: 'number', description: 'Optional 1-indexed starting line.' },
        end_line: { type: 'number', description: 'Optional 1-indexed ending line.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file with the given content. Keep each call under ~250 lines; for longer files write the first part here and add the rest with append_file (several calls). Never leave a file half-written.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to write (parent folders are created).' },
        content: { type: 'string', description: 'Complete content for this part of the file.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'append_file',
    description: 'Append content to the end of an existing file (creates it if missing). Use it to continue a long file started with write_file, chunk by chunk.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to append to.' },
        content: { type: 'string', description: 'Content to append.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Surgical edit: replace one unique old_string with new_string. Include enough surrounding lines so old_string matches exactly once. Read the file first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to edit.' },
        old_string: { type: 'string', description: 'Exact text to replace (must be unique in the file).' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false: old_string must be unique).' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'list_dir',
    description: 'List a directory (files and subdirectories with sizes).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to list (default: workspace root).' },
      },
    },
  },
  {
    name: 'search_files',
    description: 'Search text or a regex across workspace files (node_modules, .git, dist, build are skipped). Case-insensitive. Returns file, line and content.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'String or regex to look for.' },
        path: { type: 'string', description: 'Directory to search within (default: workspace root).' },
        is_regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
        file_glob: { type: 'string', description: 'Optional glob to restrict files, e.g. "src/**/*.ts" or "*.py".' },
        context: { type: 'number', description: 'Lines of context around each match (0-6).' },
        max_results: { type: 'number', description: 'Default 80, max 400.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'find_files',
    description: "Find files by name with a glob (\"**/*.ts\", \"src/**/*.{js,jsx}\") or a fragment of the name (\"factura\"). Newest first. Works from the home folder too when you do not know where something is.",
    parameters: { type: 'object', properties: {"pattern": {"type": "string", "description": "Glob or fragment of the file name."}, "path": {"type": "string", "description": "Folder to look in (default: working directory)."}, "max_results": {"type": "number", "description": "Default 200."}}, required: ["pattern"] },
  },
  {
    name: 'set_workdir',
    description: "Change the working directory of this session. Use it when the user names a folder or project, or when you find or create the folder the task belongs to. Relative paths and commands use the new folder from then on.",
    parameters: { type: 'object', properties: {"path": {"type": "string", "description": "Folder; absolute, relative or starting with ~."}, "create": {"type": "boolean", "description": "Create it if it does not exist."}}, required: ["path"] },
  },
  {
    name: 'command_output',
    description: "Read what a background command (run_command with background=true) has printed since the last read, and whether it is still running.",
    parameters: { type: 'object', properties: {"id": {"type": "string", "description": "Id returned by run_command."}}, required: ["id"] },
  },
  {
    name: 'command_stop',
    description: "Stop a background command.",
    parameters: { type: 'object', properties: {"id": {"type": "string", "description": "Id returned by run_command."}}, required: ["id"] },
  },
  {
    name: 'scrape_page',
    description: "Extract data from a web page. Without selectors it returns the content (markdown, links, images, tables, structured data). With rows + fields it turns a repeated block into records, e.g. rows=\".product\", fields={\"name\":\"h2\",\"price\":\".price\",\"link\":\"a@href\"}. It reads JavaScript pages with a real browser and follows pagination with next. save_to writes .json, .csv or .md.",
    parameters: { type: 'object', properties: {"url": {"type": "string", "description": "http(s) URL."}, "what": {"type": "array", "items": {"type": "string", "enum": ["markdown", "links", "images", "tables", "structured"]}, "description": "What to return without selectors (default markdown)."}, "rows": {"type": "string", "description": "CSS selector of the repeated block."}, "fields": {"type": "object", "additionalProperties": {"type": "string"}, "description": "name → CSS selector inside each row (or the page). Add @attr for an attribute: \"a@href\"."}, "render": {"type": "boolean", "description": "Force a real browser (JavaScript sites). Used automatically when needed."}, "next": {"type": "string", "description": "CSS selector of the link to the next page."}, "max_pages": {"type": "number", "description": "Pages to follow with next (default 1, max 20)."}, "limit": {"type": "number", "description": "Max records (default 200)."}, "save_to": {"type": "string", "description": "Relative file to save the result: .json, .csv or .md."}}, required: ["url"] },
  },
  {
    name: 'run_command',
    description: 'Run a shell command in the workspace and capture stdout, stderr and exit code (builds, tests, git, installs, scripts...). For anything that does not end by itself (dev servers, watchers) set background=true.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command line to execute.' },
        cwd: { type: 'string', description: 'Working directory (default: workspace root).' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 120000, max 600000).' },
        background: { type: 'boolean', description: 'Leave it running and return at once with an id for command_output / command_stop.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'delete_path',
    description: 'Delete a file, or a directory with recursive=true. Only inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to delete.' },
        recursive: { type: 'boolean', description: 'Required to delete a non-empty directory.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'move_path',
    description: 'Move or rename a file or directory inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Current path.' },
        to: { type: 'string', description: 'New path.' },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'fetch_url',
    description: 'Fetch a web page or API (GET) and return its text (HTML is reduced to readable text). Useful for docs, changelogs and package READMEs.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to fetch.' },
        max_chars: { type: 'number', description: 'Max characters to return (default 40000).' },
      },
      required: ['url'],
    },
  },
  {
    name: 'web_search',
    description: 'Search the web (Deiza Search) and get a short grounded answer plus source URLs. Use it for current docs, APIs, facts or anything you do not know for sure; then fetch_url the best result if you need details.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query, concise and specific.' },
        num: { type: 'number', description: 'Max results (default 6, max 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'image_search',
    description: 'Find real photos on the internet for a subject. Returns verified, reachable image URLs (stock watermarks filtered out). Use short subject queries ("paella valenciana", "lamborghini huracan"). Then save each chosen image with download_file into the project. Never invent image URLs or use placeholder services when the user wants real photos.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The subject to photograph, 2-6 words.' },
        num: { type: 'number', description: 'How many images (default 6, max 12).' },
        language: { type: 'string', description: 'Query language, e.g. "es" or "en" (default "es"). English often gives more results for global subjects.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'download_file',
    description: 'Download a file (typically an image from image_search) from an http(s) URL and save it inside the project, e.g. assets/img/hero.jpg. Verifies that image paths really receive image bytes.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to download.' },
        path: { type: 'string', description: 'Relative destination path inside the project, with extension.' },
        overwrite: { type: 'boolean', description: 'Replace an existing file (default false).' },
      },
      required: ['url', 'path'],
    },
  },
  {
    name: 'update_plan',
    description: 'Show the user your step-by-step plan for a multi-step task and keep it updated as you progress (call it again with the new statuses). Use it at the start of any task with 3+ steps.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered steps with status: pending | in_progress | done | skipped.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped'] },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'invoke_subagent',
    description: "Hand a self-contained subtask to a subagent with its own context and tools (reads files, searches, runs commands, browses the web). It returns a written report. Several calls in the same response run in parallel: use it to explore a big codebase, research, or review from different angles.",
    parameters: { type: 'object', properties: {"task": {"type": "string", "description": "Complete instruction: goal, where to look and what to report. The subagent does not see this conversation."}, "role": {"type": "string", "description": "Short specialization, e.g. \"Explorador\", \"Revisor\", \"Investigador\"."}, "can_edit": {"type": "boolean", "description": "Allow it to change files (default false: read only)."}}, required: ["task"] },
  },
  {
    name: 'view_image',
    description: 'Look at a local image (PNG, JPG, WEBP, GIF, SVG): screenshots, mockups, design assets.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute path to the image file.' },
      },
      required: ['path'],
    },
  },
];

module.exports = {
  setSearchAuth, Tools, TOOL_DEFINITIONS, MAX_TOOL_OUTPUT, isCommandRisky, isCommandCatastrophic,
  applyEdit, countLines, resolvePath, insideWorkspace, commandEnv, killTree, startBackground, stopBackground, getPage, globRegex,
};
