/**
 * DEIZA CODE — Remote agent: lets the user's own computers work on this machine.
 *
 *   deiza connect <link>   link this machine and leave the agent running
 *   deiza agent            the agent itself (what the system service runs)
 *   deiza disconnect       unlink and remove the service
 *
 * It only opens outgoing connections. Orders are accepted only when sealed with the key of the link.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fork, spawn, spawnSync } = require('child_process');
const { DEIZA_DIR, VERSION, DEFAULT_DEIZA_API } = require('./config');
const { parseLink, linkKeys, seal, open, request, createOutbox, poll } = require('./link');
const { listDir, readFile, restoreFiles, gitBranch } = require('./files');

const DEVICE_FILE = path.join(DEIZA_DIR, 'device.json');
const LOG_FILE = path.join(DEIZA_DIR, 'agent.log');
const BUFFER_EVENTS = 6000;
const IDLE_MS = 20 * 60 * 1000;

const readDevice = () => { try { return JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8')); } catch { return null; } };
function writeDevice(d) {
  fs.mkdirSync(DEIZA_DIR, { recursive: true });
  const tmp = `${DEVICE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DEVICE_FILE);
}
const deviceAuth = (d) => ({ Authorization: `Bearer ${d.token}` });

// ── the agent ─────────────────────────────────────────────────────────────────

function createAgent(device, { log = () => {}, workerArgs = [process.argv[1], ['__worker']], base = device.base || DEFAULT_DEIZA_API } = {}) {
  const boot = crypto.randomBytes(9).toString('base64url');
  const keys = new Map();
  const loadKeys = () => { keys.clear(); for (const l of device.links || []) { try { const k = linkKeys(l.secret); keys.set(k.id, k); } catch { /* damaged entry */ } } };
  loadKeys();
  const seen = new Map();       // kid:client -> highest sequence accepted
  const sessions = new Map();   // sid -> { child, folder, turnId, seq, events, clients, lastHistory, usedAt }
  const stop = new AbortController();
  const outbox = createOutbox((batch) => request(base, 'POST', '/device/messages', { headers: deviceAuth(device), body: { items: batch.map(b => ({ client: b.client, env: b.env })) }, timeout: 60000, signal: stop.signal }), { onError: (err) => log(`envío: ${err.message}`) });
  const tell = (to, value) => { const k = keys.get(to.kid); if (k) outbox.push({ client: to.client, env: seal(k.toApp, k.id, value) }); };

  function onEvent(sid, s, ev) {
    if (ev.t === 'ready') return;
    if (ev.t === 'cwd') s.folder = ev.folder;
    if (ev.t === 'history') {
      // The whole conversation is big: it travels at the end of the turn and now and then meanwhile.
      s.history = ev;
      s.latest = ev.messages;
      if (Date.now() - s.lastHistory < 20000) return;
      s.lastHistory = Date.now();
    }
    if (ev.t === 'turn_end') {
      if (s.history) { broadcast(sid, s, s.history); s.history = null; }
      s.turnId = '';
      s.usedAt = Date.now();
    }
    broadcast(sid, s, ev);
  }
  function broadcast(sid, s, ev) {
    s.seq++;
    const item = { k: 'ev', sid, seq: s.seq, ev };
    if (!['status', 'quota', 'history'].includes(ev.t)) { s.events.push(item); if (s.events.length > BUFFER_EVENTS) s.events.splice(0, s.events.length - BUFFER_EVENTS); }
    for (const to of s.clients.values()) tell(to, item);
  }

  function startSession(sid, folder) {
    let s = sessions.get(sid);
    if (s && s.child.connected) return s;
    const [script, args] = workerArgs;
    const child = fork(script, args, { cwd: folder, env: { ...process.env, DEIZA_REMOTE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    s = { child, folder, turnId: '', seq: s ? s.seq : 0, events: [], clients: s ? s.clients : new Map(), lastHistory: 0, history: null, latest: null, usedAt: Date.now() };
    sessions.set(sid, s);
    child.on('message', ev => onEvent(sid, s, ev));
    child.on('error', err => log(`sesión: ${err.message}`));
    child.on('exit', (code) => {
      if (s.turnId) {
        broadcast(sid, s, { t: 'error', code: 'crash', message: `El agente se detuvo en ese equipo (código ${code}).` });
        onEvent(sid, s, { t: 'turn_end', turnId: s.turnId, stopReason: 'error', elapsedMs: 0, stats: {}, revertible: false });
      }
      if (sessions.get(sid) === s) sessions.delete(sid);
    });
    return s;
  }

  const expand = (p) => { const v = String(p || '~'); return path.resolve(os.homedir(), v === '~' ? '.' : v.replace(/^~[\\/]/, '')); };
  const folderOf = (p) => { const full = expand(p); if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) throw new Error(`No existe la carpeta ${full} en ${device.name}.`); return full; };
  const info = () => ({ name: device.name, version: VERSION, platform: process.platform, arch: process.arch, home: os.homedir(), user: os.userInfo().username });

  const rpc = {
    info: () => info(),
    list: ({ folder, rel, onlyDirs }) => listDir(expand(folder), rel, { onlyDirs }),
    read: ({ folder, rel }) => readFile(expand(folder), rel, { inline: true }),
    folder: ({ folder }) => { const full = folderOf(folder); return { folder: full, branch: gitBranch(full) }; },
    restore: ({ files }) => restoreFiles(Array.isArray(files) ? files : []),
  };

  /** Files attached on the other computer arrive with the message and are left in a private folder. */
  function receiveFiles(sid, files) {
    const dir = path.join(DEIZA_DIR, 'inbox', sid);
    return (Array.isArray(files) ? files : []).slice(0, 24).map((f) => {
      const name = path.basename(String(f.name || 'archivo').replace(/[\\/:*?"<>|\0]/g, '_')).slice(0, 160) || 'archivo';
      const file = path.join(dir, `${crypto.randomBytes(3).toString('hex')}-${name}`);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, Buffer.from(String(f.data || ''), 'base64'), { mode: 0o600 });
      return { name, path: file, kind: f.kind || 'file', size: fs.statSync(file).size };
    });
  }

  function handle(kid, m) {
    const to = { kid, client: String(m.client || '') };
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(to.client)) return;
    if (m.k === 'hello') { tell(to, { k: 'hello', nonce: m.nonce, boot, info: info(), running: [...sessions].filter(([, s]) => s.turnId).map(([sid, s]) => ({ sid, turnId: s.turnId })) }); return; }
    // Everything else belongs to this run of the agent and is accepted once: an old envelope sent again does nothing.
    const who = `${kid}:${to.client}`;
    if (m.boot !== boot) { tell(to, { k: 'reboot', boot, rid: m.rid }); return; }
    if (!(Number(m.seq) > (seen.get(who) || 0))) return;
    seen.set(who, Number(m.seq));
    if (m.k === 'rpc') {
      let result;
      try { result = Object.prototype.hasOwnProperty.call(rpc, m.method) ? rpc[m.method](m.args || {}) : { error: 'No disponible en esta versión.' }; } catch (err) { result = { error: err.message }; }
      tell(to, { k: 'rpc', rid: m.rid, result });
      return;
    }
    if (typeof m.sid !== 'string' || !/^[a-z0-9_-]{6,64}$/i.test(m.sid)) return;
    const s = sessions.get(m.sid);
    if (m.k === 'run') {
      try {
        if (s && s.turnId) throw new Error('Esa sesión ya está trabajando.');
        const next = startSession(m.sid, folderOf(m.folder));
        next.clients = new Map([[who, to]]);
        next.events = [];
        next.lastHistory = Date.now();
        next.turnId = String(m.msg.turnId);
        const files = receiveFiles(m.sid, m.files);
        next.child.send({ ...m.msg, type: 'run', attachments: files, auth: { origin: base, apiKey: device.apiKey, client: 'deiza-code', version: VERSION } });
        log(`petición en ${next.folder}`);
      } catch (err) {
        tell(to, { k: 'refused', sid: m.sid, turnId: m.msg && m.msg.turnId, message: err.message });
      }
    } else if (m.k === 'sync') {
      if (!s) { tell(to, { k: 'gone', sid: m.sid }); return; }
      s.clients.set(who, to);
      for (const item of s.events) if (item.seq > Number(m.after || 0)) tell(to, item);
      if (s.latest) tell(to, { k: 'history', sid: m.sid, messages: s.latest });
      if (!s.turnId) tell(to, { k: 'idle', sid: m.sid });
    } else if (m.k === 'post' && s && s.child.connected && m.msg && ['steer', 'approval', 'abort'].includes(m.msg.type)) {
      s.child.send(m.msg);
      if (m.msg.type === 'abort') { const { child, turnId } = s; setTimeout(() => { if (s.turnId && s.turnId === turnId) child.kill('SIGKILL'); }, 8000).unref(); }
    } else if (m.k === 'close' && s && !s.turnId) { s.child.kill(); sessions.delete(m.sid); }
  }

  const idle = setInterval(() => { for (const [sid, s] of sessions) if (!s.turnId && Date.now() - s.usedAt > IDLE_MS) { s.child.kill(); sessions.delete(sid); } }, 60000);
  idle.unref();

  return {
    boot, sessions, handle,
    async run() {
      let online = null;
      try {
        await poll(() => request(base, 'GET', `/device/messages?wait=50&v=${VERSION}`, { headers: deviceAuth(device), timeout: 70000, signal: stop.signal }), (items) => {
          for (const it of items) {
            if (it.reload) { const fresh = readDevice(); if (fresh) { device = fresh; loadKeys(); } continue; }
            const k = it.env && keys.get(it.env.k);
            if (!k) continue;
            let m;
            try { m = open(k.toDevice, it.env); } catch { log('mensaje descartado: no está sellado con la clave del enlace'); continue; }
            handle(k.id, m);
          }
        }, { signal: stop.signal, onState: (ok, err) => { if (ok !== online) { online = ok; log(ok ? 'conectado' : `sin conexión: ${err ? err.message : ''}`); } } });
      } finally { this.close(); }
    },
    close() { clearInterval(idle); stop.abort(); for (const s of sessions.values()) s.child.kill(); sessions.clear(); },
  };
}

// ── keep it running ───────────────────────────────────────────────────────────

const SERVICE = 'deiza-agent';
const sh = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;
function serviceFile() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/LaunchAgents/org.deiza.agent.plist');
  return isRoot() ? `/etc/systemd/system/${SERVICE}.service` : path.join(os.homedir(), `.config/systemd/user/${SERVICE}.service`);
}
const hasSystemd = () => process.platform === 'linux' && fs.existsSync('/run/systemd/system') && sh('systemctl', ['--version']).status === 0;
const systemctl = (...args) => sh('systemctl', isRoot() ? args : ['--user', ...args]);
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** Returns how it stays running: 'service' (survives restarts) or 'process' (until the machine restarts). */
function installService() {
  const script = fs.realpathSync(process.argv[1]);
  const node = process.execPath;
  const file = serviceFile();
  if (hasSystemd()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[Unit]\nDescription=Deiza Code (equipo enlazado)\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nExecStart="${node}" "${script}" agent\nWorkingDirectory=${os.homedir()}\nEnvironment="HOME=${os.homedir()}"\nEnvironment="PATH=${process.env.PATH}"\nRestart=always\nRestartSec=5\nRestartPreventExitStatus=78\n\n[Install]\nWantedBy=${isRoot() ? 'multi-user.target' : 'default.target'}\n`);
    systemctl('daemon-reload');
    const ok = systemctl('enable', '--now', SERVICE).status === 0 && systemctl('restart', SERVICE).status === 0;
    if (ok) { if (!isRoot()) sh('loginctl', ['enable-linger', os.userInfo().username]); return 'service'; }
    try { fs.rmSync(file); } catch { /* leave no half service */ }
  } else if (process.platform === 'darwin') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>org.deiza.agent</string><key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string><string>agent</string></array><key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH)}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>\n`);
    sh('launchctl', ['unload', file]);
    if (sh('launchctl', ['load', '-w', file]).status === 0) return 'service';
  }
  stopProcess();
  const out = fs.openSync(LOG_FILE, 'a');
  spawn(node, [script, 'agent'], { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: os.homedir() }).unref();
  return 'process';
}
function stopProcess() {
  try { const pid = Number(fs.readFileSync(path.join(DEIZA_DIR, 'agent.pid'), 'utf8')); if (pid && pid !== process.pid) process.kill(pid); } catch { /* not running */ }
}
function removeService() {
  const file = serviceFile();
  if (fs.existsSync(file)) {
    if (process.platform === 'darwin') sh('launchctl', ['unload', '-w', file]);
    else systemctl('disable', '--now', SERVICE);
    try { fs.rmSync(file); } catch { /* no permission */ }
    if (process.platform === 'linux') systemctl('daemon-reload');
  }
  stopProcess();
}

// ── commands ──────────────────────────────────────────────────────────────────

async function connect(linkText, { base = process.env.DEIZA_API_URL || DEFAULT_DEIZA_API, name, service = true, say = console.log } = {}) {
  const link = parseLink(linkText);
  if (!link) throw new Error('El enlace no es válido. Cópialo entero desde Deiza: Este equipo → Añadir otro equipo.');
  const existing = readDevice();
  const same = existing && existing.base === base ? existing : null;
  const label = String(name || (same && same.name) || os.hostname().replace(/\.(local|lan|home)$/i, '')).slice(0, 60);
  let r;
  try {
    r = await request(base, 'POST', '/claim', { headers: same ? deviceAuth(same) : {}, body: { code: link.code, name: label, platform: process.platform, version: VERSION } });
  } catch (err) {
    throw new Error(err.status === 404 ? 'El enlace ha caducado o ya se usó. Genera uno nuevo en Deiza.' : err.message);
  }
  const device = r.known && same ? { ...same, name: label, links: [...same.links.slice(-9), { secret: link.secret, at: new Date().toISOString() }] }
    : { base, id: r.device_id, token: r.device_token, apiKey: r.api_key, keyId: r.key_id, name: label, account: r.account, links: [{ secret: link.secret, at: new Date().toISOString() }] };
  writeDevice(device);
  const how = service ? installService() : 'none';
  say(`\n  ${label} ya está enlazado con ${device.account || 'tu cuenta'}.`);
  if (how === 'service') say('  El agente se inicia solo con el equipo.');
  if (how === 'process') say('  El agente está en marcha. Aquí no hay un gestor de servicios: tras reiniciar el equipo, ejecuta «deiza agent».');
  say('  Vuelve a Deiza y elige este equipo. Para desenlazarlo: deiza disconnect\n');
  return device;
}

async function disconnect({ say = console.log } = {}) {
  const device = readDevice();
  if (!device) { say('\n  Este equipo no está enlazado.\n'); return; }
  await request(device.base, 'DELETE', '/device', { headers: deviceAuth(device) }).catch(() => {});
  if (device.keyId && device.apiKey) {
    try { await fetch(`${device.base}/api/code/keys/${device.keyId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${device.apiKey}`, 'User-Agent': `deiza-code/${VERSION}` } }); } catch { /* it can be revoked on the web */ }
  }
  fs.rmSync(DEVICE_FILE, { force: true });
  removeService();
  say('\n  Equipo desenlazado.\n');
}

async function runAgent({ onReady } = {}) {
  const device = readDevice();
  if (!device) { console.error('Este equipo no está enlazado. Genera un enlace en Deiza y ejecuta «deiza connect <enlace>».'); process.exit(78); }
  fs.writeFileSync(path.join(DEIZA_DIR, 'agent.pid'), String(process.pid));
  const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
  const agent = createAgent(device, { log });
  onReady?.(agent);
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { agent.close(); process.exit(0); });
  try { await agent.run(); } catch (err) { log(err.status === 401 || err.status === 410 ? 'Este equipo se desenlazó desde Deiza.' : err.message); process.exit(err.status === 401 || err.status === 410 ? 78 : 1); }
}

module.exports = { createAgent, connect, disconnect, runAgent, readDevice, installService, removeService };
