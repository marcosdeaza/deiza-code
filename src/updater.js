/**
 * DEIZA CODE — Updates. The installed file replaces itself with the published one, checked by its
 * sha256, and starts again. Every start runs the latest version; DEIZA_NO_UPDATE=1 is for development.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { VERSION } = require('./config');

const BASE = process.env.DEIZA_UPDATE_BASE || 'https://deiza.org/downloads';

function download(url, max = 20 * 1024 * 1024, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).get(url, { timeout, headers: { 'User-Agent': `deiza-code/${VERSION}` } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > max) req.destroy(new Error('Descarga demasiado grande.')); else chunks.push(c); });
      res.on('end', () => (res.complete ? resolve(Buffer.concat(chunks)) : reject(new Error('Descarga incompleta.'))));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Sin respuesta.')));
    req.on('error', reject);
  });
}

function isNewer(remote, local) {
  const a = String(remote || '').split('.').map(n => parseInt(n, 10) || 0);
  const b = String(local || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

/** { version, min_version, notes, sha256 } of the published release, or null without connection. */
async function latest() {
  try { return JSON.parse((await download(`${BASE}/version.json?t=${Date.now()}`, 100000, 3000)).toString('utf8')); } catch { return null; }
}

/** The installed single file, or '' when running from the source tree. */
function bundleFile() {
  try {
    const file = fs.realpathSync(process.argv[1]);
    return fs.readFileSync(file, 'utf8').slice(0, 400).includes('DEIZA CODE BUNDLE') ? file : '';
  } catch { return ''; }
}

async function install(info) {
  const file = bundleFile();
  if (!file) throw new Error('Esta copia se ejecuta desde el código fuente: actualízala con git pull.');
  const data = await download(`${BASE}/deiza-code.js?v=${encodeURIComponent(info.version)}`);
  if (!info.sha256 || crypto.createHash('sha256').update(data).digest('hex') !== info.sha256) throw new Error('La descarga no coincide con la publicada.');
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}`);
  try {
    fs.writeFileSync(tmp, data, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left */ }
    if (!['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(err.code)) throw err;
    try { fs.writeFileSync(file, data); return; } catch { /* the folder needs an administrator */ }
    if (process.platform !== 'win32' && spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0) {
      const own = path.join(require('os').tmpdir(), `deiza-code-${crypto.randomBytes(6).toString('hex')}.js`);
      fs.writeFileSync(own, data, { mode: 0o755, flag: 'wx' });
      const ok = spawnSync('sudo', ['-n', 'install', '-m', '755', own, file], { stdio: 'ignore' }).status === 0;
      fs.rmSync(own, { force: true });
      if (ok) return;
    }
    throw Object.assign(new Error(`No hay permiso para escribir en ${file}. Vuelve a instalar con: ${process.platform === 'win32' ? 'irm https://deiza.org/install.ps1 | iex' : 'curl -fsSL https://deiza.org/install.sh | bash'}`), { code: 'permission' });
  }
}

function restart() {
  const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: { ...process.env, DEIZA_UPDATED_FROM: VERSION } });
  process.exit(r.status ?? 0);
}

/** Called on every start. Below min_version there is no going on with the old one. */
async function ensureLatest({ say = (m) => console.error(m) } = {}) {
  if (process.env.DEIZA_NO_UPDATE || process.env.DEIZA_UPDATED_FROM === VERSION || !bundleFile()) return;
  const info = await latest();
  if (!info || !isNewer(info.version, VERSION)) return;
  const required = Boolean(info.min_version && isNewer(info.min_version, VERSION));
  say(`  Actualizando Deiza Code a la ${info.version}…`);
  try { await install(info); } catch (err) {
    say(`  No se pudo actualizar: ${err.message}`);
    if (required) { say('  Esta versión ya no funciona con Deiza: hay que actualizarla para seguir.'); process.exit(1); }
    return;
  }
  restart();
}

module.exports = { latest, isNewer, install, restart, ensureLatest, bundleFile };
