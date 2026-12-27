/**
 * DEIZA CODE — Own browser for the terminal and for remote machines.
 *
 * Drives the Chrome, Chromium or Edge already installed, over its debugging pipe (no open port, no
 * dependencies). With a screen the window is visible, so the user can sign in; on a server it runs headless.
 * When Deiza for desktop is open the CLI uses its browser instead (computer-bridge.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { DEIZA_DIR } = require('./config');
const { PAGE_EXTRACTOR } = require('./scrape');

const NO_BROWSER = 'No hay ningún Chrome, Chromium o Edge en este equipo. En Debian o Ubuntu se instala con «apt-get install -y chromium»; también vale indicar la ruta en DEIZA_CHROME.';
const VIEW = { width: 1280, height: 800 };

function findChrome() {
  const candidates = [process.env.DEIZA_CHROME];
  if (process.platform === 'darwin') {
    for (const base of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      for (const n of ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser']) candidates.push(path.join(base, `${n}.app`, 'Contents/MacOS', n));
    }
  } else if (process.platform === 'win32') {
    for (const base of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)) {
      candidates.push(path.join(base, 'Google/Chrome/Application/chrome.exe'), path.join(base, 'Microsoft/Edge/Application/msedge.exe'), path.join(base, 'Chromium/Application/chrome.exe'), path.join(base, 'BraveSoftware/Brave-Browser/Application/brave.exe'));
    }
  } else {
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) {
      for (const dir of (process.env.PATH || '').split(':')) candidates.push(path.join(dir, n));
    }
    candidates.push('/snap/bin/chromium', '/opt/google/chrome/chrome');
  }
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  try {
    for (const d of fs.readdirSync(cache).filter(n => /^chromium-\d+$/.test(n)).sort().reverse()) candidates.push(path.join(cache, d, 'chrome-linux/chrome'), path.join(cache, d, 'chrome-linux64/chrome'));
  } catch { /* none */ }
  return candidates.find(c => { try { return c && fs.statSync(c).isFile(); } catch { return false; } }) || '';
}

const hasScreen = () => (process.env.DEIZA_BROWSER === 'headless' ? false
  : process.env.DEIZA_BROWSER === 'visible' || process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));

/** One browser process and its protocol connection. */
class Chrome {
  constructor() { this.seq = 0; this.waiting = new Map(); this.listeners = new Set(); this.alive = false; this.stderr = ''; }

  async start({ headless, profile, noSandbox = false }) {
    const bin = findChrome();
    if (!bin) throw new Error(NO_BROWSER);
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const root = typeof process.getuid === 'function' && process.getuid() === 0;
    const args = ['--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--password-store=basic', '--use-mock-keychain',
      '--disable-features=Translate,MediaRouter', `--window-size=${VIEW.width},${VIEW.height + 90}`, ...(headless ? ['--headless=new', '--hide-scrollbars', '--mute-audio'] : []),
      ...(root || noSandbox ? ['--no-sandbox'] : []), ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []), 'about:blank'];
    this.child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: headless });
    this.alive = true;
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    const fail = (why) => { this.alive = false; for (const { reject, timer } of this.waiting.values()) { clearTimeout(timer); reject(new Error(why)); } this.waiting.clear(); };
    this.child.on('error', (err) => fail(err.message));
    this.child.on('exit', () => fail('El navegador se cerró.'));
    this.child.stdio[3].on('error', () => {});
    let buffer = Buffer.alloc(0);
    this.child.stdio[4].on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let at = buffer.indexOf(0); at >= 0; at = buffer.indexOf(0)) {
        const raw = buffer.subarray(0, at).toString('utf8');
        buffer = buffer.subarray(at + 1);
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.id) {
          const w = this.waiting.get(msg.id);
          if (!w) continue;
          this.waiting.delete(msg.id);
          clearTimeout(w.timer);
          if (msg.error) w.reject(new Error(msg.error.message)); else w.resolve(msg.result || {});
        } else for (const fn of this.listeners) fn(msg);
      }
    });
    try { await this.send('Browser.getVersion', {}, undefined, 20000); } catch (err) {
      this.stop();
      if (!noSandbox && /sandbox/i.test(this.stderr)) return new Chrome().start({ headless, profile, noSandbox: true });
      throw new Error(`No se pudo abrir el navegador: ${err.message}`);
    }
    return this;
  }

  send(method, params = {}, sessionId, timeout = 30000) {
    if (!this.alive) return Promise.reject(new Error('El navegador está cerrado.'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error('El navegador no respondió a tiempo.')); }, timeout);
      this.waiting.set(id, { resolve, reject, timer });
      this.child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  stop() {
    if (!this.child || !this.alive) return;
    this.alive = false;
    try { this.child.kill(); } catch { /* gone */ }
    if (process.platform === 'win32') try { spawnSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* gone */ }
  }
}

/** Reads visible text and interactive elements. Element ids live in an isolated world of the page. */
function pageSnapshot(maxChars) {
  const els = [];
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.02;
  };
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const label = (el) => clean(el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || (el.querySelector('img[alt]') || {}).alt || '').slice(0, 120);
  const out = [];
  const query = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick]';
  const collect = (root) => {
    for (const el of root.querySelectorAll(query)) {
      if (els.length >= 250) return;
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const id = `e${els.length + 1}`;
      els.push(el);
      const secret = el.type === 'password';
      out.push({ element_id: id, role: el.getAttribute('role') || el.tagName.toLowerCase(), ...(el.type && el.tagName === 'INPUT' ? { type: el.type } : {}), name: label(el),
        ...(el.href ? { href: String(el.href).slice(0, 200) } : {}), ...('value' in el && !['BUTTON', 'LI'].includes(el.tagName) && el.value && !secret ? { value: String(el.value).slice(0, 120) } : {}),
        ...(el.checked ? { checked: true } : {}), ...(el.disabled ? { disabled: true } : {}), ...(r.bottom < 0 || r.top > innerHeight ? { offscreen: true } : {}) });
    }
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) collect(host.shadowRoot);
  };
  collect(document);
  globalThis.__deizaElements = els;
  const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n');
  return { url: location.href, title: document.title, text: text.slice(0, maxChars), truncated: text.length > maxChars, elements: out, scroll: { y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight } };
}

const KEYS = { enter: ['Enter', 13, '\r'], escape: ['Escape', 27], esc: ['Escape', 27], tab: ['Tab', 9], backspace: ['Backspace', 8], delete: ['Delete', 46], space: [' ', 32, ' '], arrowup: ['ArrowUp', 38], arrowdown: ['ArrowDown', 40], arrowleft: ['ArrowLeft', 37], arrowright: ['ArrowRight', 39], up: ['ArrowUp', 38], down: ['ArrowDown', 40], left: ['ArrowLeft', 37], right: ['ArrowRight', 39], home: ['Home', 36], end: ['End', 35], pageup: ['PageUp', 33], pagedown: ['PageDown', 34] };
const MODS = { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, cmd: 4, shift: 8 };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** The browser_* tools for one session. */
function createBrowser() {
  let chrome = null;
  let starting = null;
  let scraper = null;
  const tabs = new Map();     // tab_id -> { targetId, sessionId, world, loading }
  let active = '';
  let tabSeq = 0;

  async function ensure() {
    if (chrome && chrome.alive) return chrome;
    if (!starting) {
      tabs.clear();
      active = '';
      const headless = !hasScreen();
      starting = new Chrome().start({ headless, profile: path.join(DEIZA_DIR, headless ? 'browser-headless' : 'browser') })
        .then((c) => {
          chrome = c;
          c.listeners.add((m) => { for (const t of tabs.values()) if (m.sessionId === t.sessionId && m.method === 'Page.javascriptDialogOpening') c.send('Page.handleJavaScriptDialog', { accept: m.params.type !== 'prompt' }, t.sessionId).catch(() => {}); });
          return c;
        }).finally(() => { starting = null; });
    }
    return starting;
  }

  async function newTab(c = chrome) {
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Page.enable', {}, sessionId);
    await c.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: false }, sessionId).catch(() => {});
    return { targetId, sessionId, world: 0 };
  }

  async function navigate(c, tab, url) {
    const loaded = new Promise((resolve) => {
      const timer = setTimeout(done, 20000);
      function done() { clearTimeout(timer); c.listeners.delete(onEvent); resolve(); }
      function onEvent(m) { if (m.sessionId === tab.sessionId && m.method === 'Page.loadEventFired') done(); }
      c.listeners.add(onEvent);
    });
    const r = await c.send('Page.navigate', { url }, tab.sessionId, 45000);
    if (r.errorText) throw new Error(`No se pudo abrir la página: ${r.errorText}`);
    await loaded;
    await sleep(350);
    tab.world = 0;
  }

  async function evaluate(c, tab, expression, { world = false } = {}) {
    let contextId;
    if (world) {
      if (!tab.world) {
        const { frameTree } = await c.send('Page.getFrameTree', {}, tab.sessionId);
        tab.world = (await c.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'deiza' }, tab.sessionId)).executionContextId;
      }
      contextId = tab.world;
    }
    const r = await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...(contextId ? { contextId } : {}) }, tab.sessionId);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text || '').split('\n')[0]);
    return r.result.value;
  }

  const current = (args) => {
    const id = args.tab_id || active;
    const tab = tabs.get(id);
    if (!tab) throw new Error(args.tab_id ? `No existe la pestaña ${args.tab_id}.` : 'Todavía no hay ninguna página abierta: usa browser_open.');
    active = id;
    return tab;
  };
  async function snapshot(tab, max = 20000) {
    tab.world = 0;
    for (let i = 0; ; i++) {
      try { return await evaluate(chrome, tab, `(${pageSnapshot.toString()})(${Math.min(Math.max(Number(max) || 20000, 1000), 40000)})`, { world: true }); } catch (err) {
        if (i >= 3) throw err;
        tab.world = 0;
        await sleep(300);      // the page was navigating
      }
    }
  }
  async function screenshot(tab, args = {}) {
    const { data } = await chrome.send('Page.captureScreenshot', { format: 'png' }, tab.sessionId);
    const out = { width: VIEW.width, height: VIEW.height, tab_id: active, capture: { data_url: `data:image/png;base64,${data}` } };
    if (args.path) {
      const file = path.resolve(process.cwd(), args.path);
      const rel = path.relative(process.cwd(), file);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('La captura debe guardarse dentro de la carpeta de trabajo.');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      out.path = rel;
    }
    return out;
  }
  async function observe(tab, args, fallback = 'snapshot') {
    await sleep(Math.min(Math.max(Number(args.settle_ms ?? 350), 0), 3000));
    const mode = args.observe || fallback;
    if (mode === 'none') return { status: 'ok' };
    return mode === 'screenshot' ? screenshot(tab) : { tab_id: active, ...(await snapshot(tab)) };
  }
  async function pointOf(tab, args) {
    if (!args.element_id) {
      if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y))) throw new Error('Indica element_id o x/y.');
      return { x: Number(args.x), y: Number(args.y) };
    }
    const n = Number(String(args.element_id).replace(/^e/, '')) - 1;
    let point = null;
    try {
      point = await evaluate(chrome, tab, `(() => { const el = (globalThis.__deizaElements || [])[${Number.isInteger(n) ? n : -1}]; if (!el || !el.isConnected) return null; el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`, { world: true });
    } catch { /* the page changed */ }
    if (!point) throw new Error(`El elemento ${args.element_id} ya no existe: lee la página otra vez con browser_snapshot.`);
    return point;
  }
  const mods = (list) => (Array.isArray(list) ? list : []).reduce((n, m) => n | (MODS[String(m).toLowerCase()] || 0), 0);
  const mouse = (tab, type, p, extra = {}) => chrome.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra }, tab.sessionId);
  async function click(tab, p, args = {}) {
    const button = args.button || 'left';
    const modifiers = mods(args.modifiers);
    await mouse(tab, 'mouseMoved', p, { modifiers });
    for (let i = 1; i <= (args.click_count || 1); i++) {
      await mouse(tab, 'mousePressed', p, { button, clickCount: i, modifiers });
      await mouse(tab, 'mouseReleased', p, { button, clickCount: i, modifiers });
    }
  }
  async function press(tab, combo, extra) {
    const parts = String(combo || '').split('+').map(x => x.trim()).filter(Boolean);
    const last = parts.pop() || '+';
    const modifiers = mods([...parts, ...(extra || [])]);
    const known = KEYS[last.toLowerCase()];
    const text = known ? known[2] : last.length === 1 ? last : undefined;
    const typed = modifiers & ~8 ? undefined : text;
    const base = { key: known ? known[0] : last, windowsVirtualKeyCode: known ? known[1] : last.toUpperCase().charCodeAt(0), modifiers };
    // editing shortcuts need the command itself: synthetic Ctrl+A alone does not select in every platform
    const commands = modifiers & 6 ? { a: ['selectAll'], c: ['copy'], v: ['paste'], x: ['cut'], z: ['undo'] }[last.toLowerCase()] : undefined;
    await chrome.send('Input.dispatchKeyEvent', { type: typed ? 'keyDown' : 'rawKeyDown', ...base, ...(typed ? { text: typed } : {}), ...(commands ? { commands } : {}) }, tab.sessionId);
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, tab.sessionId);
  }

  const actions = {
    async browser_open(a) {
      const url = new URL(String(a.url || ''));
      if (!/^https?:$/.test(url.protocol)) throw new Error('Solo se admiten páginas http(s).');
      const c = await ensure();
      if (a.new_tab || !tabs.size) { const id = `t${++tabSeq}`; tabs.set(id, await newTab(c)); active = id; }
      const tab = current(a.new_tab ? {} : a);
      await navigate(c, tab, url.toString());
      return { tab_id: active, ...(await snapshot(tab)) };
    },
    async browser_tabs() {
      const out = [];
      for (const [id, t] of tabs) out.push({ tab_id: id, active: id === active, ...(await evaluate(chrome, t, '({title:document.title,url:location.href})').catch(() => ({}))) });
      return { tabs: out };
    },
    async browser_snapshot(a) { const t = current(a); return { tab_id: active, ...(await snapshot(t, a.max_chars)) }; },
    async browser_screenshot(a) { return screenshot(current(a), a); },
    async browser_click(a) { const t = current(a); await click(t, await pointOf(t, a), a); return observe(t, a); },
    async browser_hover(a) { const t = current(a); await mouse(t, 'mouseMoved', await pointOf(t, a)); return observe(t, a); },
    async browser_drag(a) {
      const t = current(a);
      const from = { x: Number(a.from_x), y: Number(a.from_y) };
      const to = { x: Number(a.to_x), y: Number(a.to_y) };
      await mouse(t, 'mouseMoved', from);
      await mouse(t, 'mousePressed', from, { button: 'left', clickCount: 1 });
      for (let i = 1; i <= 8; i++) { await mouse(t, 'mouseMoved', { x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 }, { button: 'left' }); await sleep(12); }
      await mouse(t, 'mouseReleased', to, { button: 'left', clickCount: 1 });
      return observe(t, a, 'screenshot');
    },
    async browser_type(a) {
      const t = current(a);
      if (a.element_id) await click(t, await pointOf(t, a));
      const field = await evaluate(chrome, t, `(() => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; return el ? { password: el.type === 'password', tag: el.tagName } : null; })()`);
      if (field && field.password) return { error: 'Es un campo de contraseña: lo rellena la persona, no Deiza.' };
      if (field && field.tag === 'SELECT') {
        await evaluate(chrome, t, `((v) => { const el = document.activeElement; const o = [...el.options].find(x => x.text.trim().toLowerCase() === v.toLowerCase() || x.value === v); if (!o) throw new Error('Esa opción no existe'); el.value = o.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })(${JSON.stringify(String(a.text || ''))})`);
      } else {
        if (a.replace !== false) { await press(t, process.platform === 'darwin' ? 'Meta+a' : 'Control+a'); await press(t, 'Backspace'); }
        await chrome.send('Input.insertText', { text: String(a.text || '') }, t.sessionId);
      }
      return observe(t, a);
    },
    async browser_key(a) { const t = current(a); if (a.element_id) await click(t, await pointOf(t, a)); await press(t, a.key, a.modifiers); return observe(t, a); },
    async browser_scroll(a) { const t = current(a); await mouse(t, 'mouseWheel', { x: VIEW.width / 2, y: VIEW.height / 2 }, { deltaX: Number(a.delta_x) || 0, deltaY: Number(a.delta_y) || 0 }); return observe(t, a); },
    async browser_history(a) {
      const t = current(a);
      await evaluate(chrome, t, { back: 'history.back()', forward: 'history.forward()', reload: 'location.reload()' }[a.action] || 'null').catch(() => {});
      await sleep(900);
      return observe(t, a);
    },
    async browser_close(a) {
      const id = a.tab_id || active;
      const t = tabs.get(id);
      if (t) { await chrome.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {}); tabs.delete(id); }
      active = [...tabs.keys()].pop() || '';
      return { status: 'closed', tabs: tabs.size };
    },
  };

  return {
    available: () => Boolean(findChrome()),
    supports: (name) => Boolean(actions[name]),
    async run(name, args = {}, signal) {
      if (!actions[name]) return { error: 'Esta acción necesita Deiza para escritorio abierto en este equipo.' };
      if (signal && signal.aborted) return { error: 'Acción detenida.', aborted: true };
      try { return await actions[name](args); } catch (err) { return { error: err.message }; }
    },
    /** A background tab in a separate headless browser, for scrape_page. */
    async renderPage(opts, signal) {
      try {
        if (!scraper || !scraper.alive) scraper = await new Chrome().start({ headless: true, profile: path.join(DEIZA_DIR, 'browser-scrape') });
        const url = new URL(opts.url);
        if (!/^https?:$/.test(url.protocol)) return { error: 'Solo se admiten páginas http(s).' };
        const tab = await newTab(scraper);
        try {
          await navigate(scraper, tab, url.toString());
          if (signal && signal.aborted) return { error: 'Acción detenida.', aborted: true };
          const read = () => evaluate(scraper, tab, `${PAGE_EXTRACTOR}(${JSON.stringify({ rows: opts.rows, fields: opts.fields, next: opts.next, limit: opts.limit, html: opts.html })})`);
          let got = await read();
          // lists that load late: scroll once and give them a moment
          for (let i = 0; i < 4 && opts.rows && !got.matched && !got.error; i++) { await evaluate(scraper, tab, 'window.scrollTo(0, document.body.scrollHeight)'); await sleep(900); got = await read(); }
          return got;
        } finally { scraper.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {}); }
      } catch (err) { return { error: err.message }; }
    },
    close() { chrome?.stop(); scraper?.stop(); chrome = null; scraper = null; tabs.clear(); },
  };
}

const BROWSER_TOOL_NAMES = ['browser_open', 'browser_tabs', 'browser_snapshot', 'browser_screenshot', 'browser_click', 'browser_hover', 'browser_drag', 'browser_type', 'browser_key', 'browser_scroll', 'browser_history', 'browser_close'];

module.exports = { createBrowser, BROWSER_TOOL_NAMES, findChrome, NO_BROWSER };
