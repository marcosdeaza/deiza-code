/** DEIZA CODE — Reading a project for the side panel, here or on a remote machine; and undoing a turn. */
const fs = require('fs');
const path = require('path');

const HIDDEN = new Set(['.git', '.DS_Store', 'Thumbs.db']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif' };
const LANG_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript', '.ts': 'typescript', '.tsx': 'typescript', '.json': 'json', '.html': 'xml', '.htm': 'xml', '.xml': 'xml', '.svg': 'xml', '.vue': 'xml',
  '.css': 'css', '.scss': 'scss', '.py': 'python', '.sh': 'bash', '.zsh': 'bash', '.bash': 'bash', '.md': 'markdown', '.yml': 'yaml', '.yaml': 'yaml', '.sql': 'sql', '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin',
  '.swift': 'swift', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp', '.php': 'php', '.rb': 'ruby', '.toml': 'ini', '.ini': 'ini', '.env': 'ini', '.ps1': 'powershell', '.lua': 'lua', '.dart': 'dart', '.diff': 'diff', '.txt': 'plaintext',
};

function resolveInside(folder, rel) {
  const root = path.resolve(folder);
  const full = path.resolve(root, String(rel || '.'));
  const r = path.relative(root, full);
  return r.startsWith('..') || path.isAbsolute(r) ? null : { root, full, rel: r.split(path.sep).join('/') };
}

function listDir(folder, rel, { onlyDirs = false } = {}) {
  const loc = resolveInside(folder, rel);
  if (!loc) return { error: 'outside' };
  try {
    const entries = fs.readdirSync(loc.full, { withFileTypes: true }).filter(e => !HIDDEN.has(e.name)).map((e) => {
      let dir = e.isDirectory();
      if (e.isSymbolicLink()) { try { dir = fs.statSync(path.join(loc.full, e.name)).isDirectory(); } catch { /* broken */ } }
      return { name: e.name, rel: path.posix.join(loc.rel || '', e.name), dir };
    }).filter(e => !onlyDirs || (e.dir && !e.name.startsWith('.')))
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'es', { numeric: true }) : a.dir ? -1 : 1)).slice(0, 800);
    return { entries, full: loc.full };
  } catch (err) { return { error: err.message }; }
}

/** `inline`: images come back as data, for a machine whose files cannot be opened by address. */
function readFile(folder, rel, { inline = false } = {}) {
  const loc = resolveInside(folder, rel);
  if (!loc) return { error: 'outside' };
  try {
    const st = fs.statSync(loc.full);
    if (st.isDirectory()) return { kind: 'dir', rel: loc.rel };
    const ext = path.extname(loc.full).toLowerCase();
    const base = { rel: loc.rel, full: loc.full, size: st.size, mtime: st.mtimeMs, ext };
    if (IMAGE_TYPES[ext]) return { ...base, kind: 'image', ...(inline && st.size < 6 * 1024 * 1024 ? { url: `data:${IMAGE_TYPES[ext]};base64,${fs.readFileSync(loc.full).toString('base64')}` } : {}) };
    if (st.size > 2 * 1024 * 1024) return { ...base, kind: 'large' };
    const buf = fs.readFileSync(loc.full);
    if (buf.subarray(0, 8000).includes(0)) return { ...base, kind: ext === '.pdf' ? 'pdf' : 'binary' };
    return { ...base, kind: 'text', content: buf.toString('utf8'), lang: LANG_BY_EXT[ext] || (path.basename(loc.full).toLowerCase() === 'dockerfile' ? 'dockerfile' : '') };
  } catch (err) { return { error: err.code === 'ENOENT' ? 'missing' : err.message }; }
}

/** Puts back the files a turn touched. The list comes from the engine's own snapshot. */
function restoreFiles(files) {
  const restored = [];
  const skipped = [];
  for (const f of files) {
    if (!f.revertible || !path.isAbsolute(f.path)) { skipped.push(f.path); continue; }
    try {
      if (f.existed) { fs.mkdirSync(path.dirname(f.path), { recursive: true }); fs.writeFileSync(f.path, f.content ?? '', 'utf8'); }
      else if (fs.existsSync(f.path) && fs.statSync(f.path).isFile()) fs.rmSync(f.path);
      restored.push(f.path);
    } catch { skipped.push(f.path); }
  }
  return { restored, skipped };
}

function gitBranch(folder) {
  let dir = path.resolve(folder);
  for (let i = 0; i < 12; i++) {
    try {
      const txt = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim();
      const m = /^ref:\s*refs\/heads\/(.+)$/.exec(txt);
      return m ? m[1] : txt.slice(0, 8);
    } catch { /* not here */ }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return '';
}

module.exports = { listDir, readFile, restoreFiles, resolveInside, gitBranch, IMAGE_TYPES, LANG_BY_EXT };
