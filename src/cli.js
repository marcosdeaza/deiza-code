/**
 * DEIZA CODE — The terminal app: conversation, commands and menus on top of the engine.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { C, truncate, wrap, createMarkdown, actionLines, diffLines, planLines, verbOf, formatDuration, formatTokens, MODE_LABEL, MODE_HELP, strip } = require('./ui');
const { Tui } = require('./tui');
const { capuBeside } = require('./mascot');
const { createEngine } = require('./engine');
const { createBrowser, BROWSER_TOOL_NAMES } = require('./browser');
const { bridgeTool, bridgeAvailable } = require('./computer-bridge');
const { COMPUTER_TOOL_DEFINITIONS } = require('./computer-tools');
const { createMcp } = require('./mcp');
const { loadSkills } = require('./skills');
const { getGitContext, getProjectFiles, isBroadFolder } = require('./context');
const { saveConfig, VERSION, MODES, EFFORTS, EFFORT_NAMES, normalizeEffort, MODEL_INFO, DEFAULT_MODEL, RETIRED_MESSAGE, normalizeModel, contextLimit, IS_CLOSED, isDeizaHost, normalizeUrl } = require('./config');
const { runLoginFlow, fetchUsage } = require('./auth');
const { createSession, saveSession, loadSessionAsync, listSessionsWithCloud, getLatestSession, updateSessionTitleFromPrompt, addSessionTokens, getActiveContextTokens, configureCloudSync } = require('./session');
const { getClipboardImage, detectImageInText } = require('./clipboard');
const { parseAttachmentPaths, prepareCliAttachments, cliAttachmentImages } = require('./attachments');
const { latest, isNewer, install, restart } = require('./updater');

const COMMANDS = [
  ['new', 'Empezar una conversación nueva'], ['resume', 'Volver a una conversación anterior'], ['compact', 'Resumir la conversación para liberar espacio'],
  ['mode', 'Cambiar el modo de trabajo (también Mayús+Tab)'], ['effort', 'Cuánto razona antes de actuar'], ['model', 'El modelo de Deiza'],
  ['skills', 'Ver las skills disponibles'], ['mcp', 'Ver las herramientas externas conectadas'], ['attach', 'Adjuntar archivos, carpetas o ZIP'], ['paste', 'Adjuntar la imagen del portapapeles'],
  ['usage', 'Uso de tu plan'], ['context', 'Espacio ocupado en esta conversación'], ['init', 'Crear AGENTS.md con las normas del proyecto'], ['connect', 'Cómo trabajar en este equipo desde Deiza para escritorio'],
  ['login', 'Cambiar de cuenta'], ['logout', 'Cerrar sesión en este equipo'], ['update', 'Buscar una versión nueva'], ['help', 'Teclas y comandos'], ['exit', 'Salir'],
];
const ALIASES = { clear: 'new', sessions: 'resume', session: 'resume', history: 'resume', modo: 'mode', esfuerzo: 'effort', quit: 'exit', q: 'exit', image: 'attach', attachments: 'attach', img: 'paste', clipboard: 'paste', upgrade: 'update', tokens: 'context', whoami: 'usage', models: 'model' };
const RETIRED_COMMANDS = new Set(['liquid', 'solid', 'gas', 'plasma', 'lyra', 'aria', 'vainilla']);

const authOf = (cfg) => (cfg.isCustomEndpoint ? { endpoint: cfg.apiBase, apiKey: cfg.endpointKey, model: cfg.model, origin: cfg.accountBase } : { origin: cfg.accountBase, apiKey: cfg.apiKey, client: 'deiza-code', version: VERSION });

/** Browser: the desktop app's when it is open, otherwise our own. */
function createHands() {
  const own = createBrowser();
  let bridged = null;
  return {
    async prepare() { bridged = await bridgeAvailable(); return bridged; },
    tools: () => (bridged ? COMPUTER_TOOL_DEFINITIONS.map(t => t.name) : BROWSER_TOOL_NAMES),
    run: (name, args, opts) => (bridged ? bridgeTool(name, args, opts) : own.run(name, args, opts && opts.signal)),
    renderPage: own.renderPage,
    close: own.close,
  };
}

const ERRORS = {
  auth: 'Tu sesión ha caducado. Usa /login para entrar de nuevo.',
  plan: 'Tu plan no incluye esto. Los planes están en https://deiza.org/plans',
  usage: 'Has llegado al límite de uso. Consulta /usage para ver cuándo se renueva.',
  update: 'Hay una versión nueva y esta ya no funciona. Usa /update.',
  retired: RETIRED_MESSAGE,
};
const errorText = (ev) => (ev.code === 'engine' || !ERRORS[ev.code] ? ev.message || 'Algo falló.' : ev.message && ['usage', 'retired', 'update'].includes(ev.code) ? ev.message : ERRORS[ev.code]);

// ── one request without a conversation: deiza -p "…" ─────────────────────────

async function runOnce(cfg, input, { json = false, autoYes = false } = {}) {
  const hands = createHands();
  await hands.prepare();
  const mcp = createMcp();
  const tty = process.stdout.isTTY;
  const note = (s) => process.stderr.write(`${s}\n`);
  let failed = false, wrote = false;
  const md = tty ? createMarkdown(l => process.stdout.write(`${l}\n`), () => Math.min(100, (process.stdout.columns || 80) - 2)) : null;
  const engine = createEngine({
    surface: 'terminal', computer: hands.run, computerTools: hands.tools(), renderPage: hands.renderPage, mcp: mcp.count ? mcp : null,
    post(ev) {
      if (json) { if (!['history', 'snapshot', 'status', 'quota'].includes(ev.t)) process.stdout.write(`${JSON.stringify(ev)}\n`); }
      else if (ev.t === 'text') { wrote = true; if (md) md.push(ev.delta); else process.stdout.write(ev.delta); }
      else if (ev.t === 'text_end') { if (md) md.end(); process.stdout.write('\n'); }
      else if (ev.t === 'tool_end') note(`${ev.status === 'ok' ? '·' : '!'} ${verbOf(started.get(ev.id)?.name)} ${truncate(String(started.get(ev.id)?.target || '').split('\n')[0], 100)}${ev.summary ? `  ${ev.summary.split('\n')[0]}` : ''}`);
      else if (ev.t === 'notice') note(ev.text);
      if (ev.t === 'tool_start') started.set(ev.id, ev);
      if (ev.t === 'error') { failed = true; if (!json) note(`Error: ${errorText(ev)}`); }
      if (ev.t === 'approval') {
        if (autoYes || !process.stdin.isTTY) { if (!autoYes && !json) note(`Necesita permiso y no hay a quién preguntar: ${verbOf(ev.name)} ${ev.command || ev.target}`); setImmediate(() => engine.approve({ id: ev.id, approved: autoYes })); return; }
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        rl.question(`¿Permitir «${verbOf(ev.name)} ${ev.command || ev.target}»? [s/N] `, (a) => { rl.close(); engine.approve({ id: ev.id, approved: /^(s|si|sí|y|yes)$/i.test(a.trim()) }); });
      }
    },
  });
  const started = new Map();
  process.on('SIGINT', () => engine.abort());
  const r = await engine.run({ turnId: 'once', input, mode: cfg.mode || cfg.defaultMode, effort: cfg.effort, auth: authOf(cfg) });
  engine.close();
  hands.close();
  return failed || !['done'].includes(r.stopReason) || (!wrote && !json) ? 1 : 0;
}

// ── the conversation ─────────────────────────────────────────────────────────

async function startChat(cfg, { resume = false, prompt = '' } = {}) {
  let mode = cfg.mode || cfg.defaultMode;
  let session = resume ? getLatestSession(process.cwd()) || createSession(process.cwd(), mode) : createSession(process.cwd(), mode);
  let messages = Array.isArray(session.messages) ? session.messages : [];
  let used = getActiveContextTokens(messages);
  let busy = false, exitAt = 0, lastOutput = '', pending = [], tokens = 0, fileList = null;
  const queue = [];
  const open = new Map();       // running actions
  const steers = new Map();
  configureCloudSync({ apiKey: cfg.apiKey, accountBase: cfg.accountBase });

  const hands = createHands();
  const ready = hands.prepare();
  const mcp = createMcp();
  if (mcp.count) mcp.start();
  let engine = null;
  let md = null;
  let firstLine = true;
  const textWidth = () => Math.min(100, tui.cols - 4);
  const say = (line) => { tui.print(`${firstLine ? `${C.reset}● ` : '  '}${line}`); firstLine = false; };
  const shortPath = (p) => { const h = os.homedir(); return p === h ? '~' : p.startsWith(h + path.sep) ? `~${p.slice(h.length)}` : p; };

  const tui = new Tui({
    placeholder: () => (busy ? 'Escribe para corregirle o añadir algo; lo lee en el siguiente paso' : 'Pide un cambio, un arreglo o pregunta lo que quieras'),
    footer: () => {
      const pct = Math.round((used / contextLimit(cfg.model)) * 100);
      return [`${C.gray}  ${MODE_LABEL[mode]}${C.reset}${C.faint} · Mayús+Tab cambia · / comandos · @ archivos${C.reset}`, `${C.faint}${cfg.isCustomEndpoint ? cfg.model : MODEL_INFO[DEFAULT_MODEL].name} · ${EFFORT_NAMES[cfg.effort].toLowerCase()}${used > 1000 ? ` · ${formatTokens(used)}${pct >= 1 ? ` (${pct} %)` : ''}` : ''}${C.reset}`];
    },
    complete: (value, cursor) => completions(value, cursor),
    onKey, onSubmit: (text) => { submit(text).catch(err => tui.print(`  ${C.red}${err.message}${C.reset}`, '')); },
  });

  function completions(value, cursor) {
    const before = value.slice(0, cursor);
    const cmd = /^\/([\p{L}\d-]*)$/u.exec(before);
    if (cmd) {
      const q = cmd[1].toLowerCase();
      const list = [...COMMANDS.filter(([n]) => n !== 'login' || !cfg.isCustomEndpoint).map(([n, help]) => ({ label: `/${n}`, help, insert: `/${n}`, from: 0, run: true })),
        ...[...loadSkills(cfg.accountSkills).values()].map(s => ({ label: `/${s.id}`, help: s.description, insert: `/${s.id} `, from: 0, run: false }))];
      return list.filter(i => i.label.slice(1).startsWith(q) || (q.length > 1 && i.label.includes(q)));
    }
    const at = /(^|\s)@([^\s@]*)$/.exec(before);
    if (at) {
      if (!fileList) fileList = getProjectFiles(process.cwd(), 6, 4000);
      const q = at[2].toLowerCase();
      return fileList.filter(f => f.toLowerCase().includes(q)).sort((a, b) => path.basename(b).toLowerCase().startsWith(q) - path.basename(a).toLowerCase().startsWith(q) || a.length - b.length).slice(0, 50)
        .map(f => ({ label: f, insert: `${/\s/.test(f) ? `"${f}"` : f} `, from: cursor - at[2].length - 1 }));
    }
    return null;
  }

  function onKey(str, key) {
    if (key.name === 'escape' && !tui.menu) {
      if (busy) engine.abort(); else if (tui.value) tui.set('');
      return true;
    }
    if (key.ctrl && key.name === 'c') {
      if (busy) { engine.abort(); return true; }
      if (tui.value) { tui.set(''); return true; }
      if (Date.now() - exitAt < 2000) { quit(); return true; }
      exitAt = Date.now();
      tui.print(`  ${C.faint}Pulsa Ctrl+C otra vez para salir.${C.reset}`);
      return true;
    }
    if (key.ctrl && key.name === 'd' && !tui.value) { quit(); return true; }
    if (key.name === 'tab' && key.shift) { setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length], false); return true; }
    if (key.ctrl && key.name === 'o') { tui.print(...(lastOutput ? ['', ...lastOutput.split('\n').map(l => `  ${C.gray}${strip(l)}${C.reset}`), ''] : [`  ${C.faint}Todavía no hay ninguna salida.${C.reset}`])); return true; }
    if (key.ctrl && key.name === 'l') { process.stdout.write('\x1b[2J\x1b[H'); tui.above = 0; tui.draw(true); return true; }
    if (key.ctrl && key.name === 'v') { pasteImage(); return true; }
    return false;
  }
  function pasteImage() {
    const clip = getClipboardImage();
    if (!clip.success) { tui.print(`  ${C.faint}${clip.error || 'No hay ninguna imagen en el portapapeles.'}${C.reset}`); return; }
    pending.push({ kind: 'clip', name: 'captura', url: clip.dataUrl });
    tui.print(`  ${C.faint}Imagen adjunta. Se envía con tu próximo mensaje.${C.reset}`);
  }

  function setMode(next, announce = true) {
    mode = next;
    session.mode = mode;
    if (announce) tui.print(`  ${MODE_LABEL[mode]}: ${C.gray}${MODE_HELP[mode]}.${C.reset}`, '');
    else tui.draw();
  }

  function header() {
    const git = getGitContext();
    const usage = cfg.usage;
    const pct = usage && usage.token_limit > 0 ? Math.min(100, Math.round(usage.pct ?? (usage.tokens_used / usage.token_limit) * 100)) : null;
    return ['', ...capuBeside([
      `${C.bold}Deiza Code${C.reset} ${C.faint}${VERSION}${C.reset}`,
      `${C.gray}${cfg.isCustomEndpoint ? `${cfg.model} en ${cfg.apiBase}` : `${MODEL_INFO[DEFAULT_MODEL].name} · esfuerzo ${EFFORT_NAMES[cfg.effort].toLowerCase()}`}${C.reset}`,
      `${C.gray}${isBroadFolder() ? 'Este equipo' : shortPath(process.cwd())}${git.isGit ? ` · ${git.branch}` : ''}${C.reset}`,
      `${C.faint}${[cfg.email, pct !== null ? `uso ${pct} %` : ''].filter(Boolean).join(' · ')}${C.reset}`,
    ]), ''];
  }

  // ── engine events → screen ──
  function drawOpen() {
    const items = [...open.values()];
    const lines = items.slice(-6).map(i => `${C.amber}●${C.reset} ${C.bold}${verbOf(i.name)}${C.reset} ${C.gray}${String(i.target || '').split('\n')[0]}${C.reset}`);
    const last = items[items.length - 1];
    if (last && last.output) lines.push(...last.output.trimEnd().split('\n').slice(-4).map(l => `  ${C.faint}${strip(l)}${C.reset}`));
    tui.live = items.length ? ['', ...lines] : [];
    tui.draw();
  }
  const status = (text) => { const since = tui.status ? tui.status.since : Date.now(); tui.setStatus({ text, since, extra: tokens ? `${formatTokens(tokens)} tokens` : '' }); };
  let compactRow = false;         // one-line actions in a row go together
  function post(ev) {
    if (!['status', 'context', 'quota', 'history', 'tool_start', 'tool_output', 'tool_end', 'reasoning', 'reasoning_end', 'snapshot'].includes(ev.t)) compactRow = false;
    switch (ev.t) {
      case 'status': status(ev.kind === 'thinking' ? ev.text : ev.kind === 'approval' ? 'Esperando tu permiso' : `${verbOf(ev.name)}${ev.kind === 'tool' && ev.bytes > 1500 ? ` · ${formatTokens(Math.round(ev.bytes / 3.8))}` : ''}`); break;
      case 'text':
        if (!md) { md = createMarkdown(say, textWidth); firstLine = true; tui.print(''); }
        md.push(ev.delta);
        tui.setPartial(md.tail());
        break;
      case 'text_end': if (md) { tui.partial = ''; md.end(); md = null; } break;
      case 'tool_start': open.set(ev.id, { ...ev, output: '' }); drawOpen(); break;
      case 'tool_output': { const it = open.get(ev.id); if (it) { it.output = (it.output + ev.chunk).slice(-4000); drawOpen(); } break; }
      case 'tool_end': {
        const it = { ...(open.get(ev.id) || {}), ...ev };
        open.delete(ev.id);
        const d = it.detail || {};
        if (d.stdout || d.stderr) lastOutput = [d.stdout, d.stderr].filter(Boolean).join('\n');
        if (d.report) lastOutput = d.report;
        tui.live = [];
        { const lines = actionLines(it, tui.cols - 1); tui.print(...(compactRow && lines.length === 1 ? [] : ['']), ...lines); compactRow = lines.length === 1; }
        drawOpen();
        break;
      }
      case 'plan': tui.print('', `${C.bold}Plan${C.reset}`, ...planLines(ev.steps)); break;
      case 'approval': askPermission(ev); break;
      case 'notice': tui.print('', `  ${C.amber}${ev.text}${C.reset}`); break;
      case 'handoff': tui.print('', `  Traspaso guardado en ${C.bold}${ev.path || 'pantalla'}${C.reset}`, ...(ev.content ? ev.content.split('\n').map(l => `  ${l}`) : [])); break;
      case 'error': tui.print('', ...wrap(`${C.red}${errorText(ev)}${C.reset}`, tui.cols - 4).map(l => `  ${l}`)); break;
      case 'context': used = ev.used; tokens = ev.output || 0; break;
      case 'quota': cfg.usage = { ...(cfg.usage || {}), ...ev }; break;
      case 'cwd': fileList = null; tui.print(`  ${C.faint}Ahora en ${shortPath(ev.folder)}${C.reset}`); break;
      case 'steer_read': ev.ids.forEach(id => steers.delete(id)); break;
      case 'steer_unread': for (const id of ev.ids) { if (steers.has(id)) queue.push(steers.get(id)); steers.delete(id); } break;
      case 'history': session.messages = messages = ev.messages; break;
      default: break;
    }
  }

  async function askPermission(ev) {
    const lines = ['', `${C.bold}${verbOf(ev.name)}${C.reset} ${C.gray}${ev.path || (ev.command ? '' : ev.target)}${C.reset}`];
    if (ev.command) lines.push(...wrap(ev.command, tui.cols - 6).map(l => `  ${C.amber}${l}${C.reset}`));
    if (ev.diff) lines.push(...diffLines(ev.diff, tui.cols - 4).map(l => `  ${l}`));
    if (ev.outside) lines.push(`  ${C.amber}Es fuera de la carpeta de trabajo o en un sitio delicado.${C.reset}`);
    else if (ev.risky) lines.push(`  ${C.amber}Puede borrar datos.${C.reset}`);
    tui.print(...lines);
    const answer = await tui.select({ title: '¿Lo permites?', options: [{ label: 'Sí', value: 'yes' }, ...(ev.outside ? [] : [{ label: 'Sí, y todo lo demás de esta petición', value: 'all' }]), { label: 'No', value: 'no' }], help: 'Enter para elegir · Esc es no' });
    engine.approve({ id: ev.id, approved: answer === 'yes' || answer === 'all', always: answer === 'all' });
  }

  // ── requests ──
  async function submit(text) {
    if (busy) {
      if (/^\/(stop|abort|cancel)$/.test(text)) { engine.abort(); return; }
      const id = `s${Date.now()}`;
      steers.set(id, text);
      tui.print('', ...wrap(text, tui.cols - 6).map((l, i) => `${C.faint}${i ? '  ' : '❯ '}${l}${C.reset}`));
      engine.steer({ id, text });
      return;
    }
    const m = /^\/([\p{L}\d-]+)(?:\s+([\s\S]*))?$/u.exec(text);
    if (m && !fs.existsSync(text.split(/\s/)[0])) {
      const name = ALIASES[m[1].toLowerCase()] || m[1].toLowerCase();
      if (await command(name, (m[2] || '').trim())) return;
    }
    await ask(text);
  }

  async function ask(text) {
    let input = text;
    const images = [];
    try {
      const found = parseAttachmentPaths(text);
      if (found.paths.length) { await attach(found.paths); input = found.promptText || 'Mira los adjuntos.'; }
    } catch (err) { tui.print(`  ${C.red}${err.message}${C.reset}`); return; }
    const img = detectImageInText(input);
    if (img.hasImage && img.dataUrl) { images.push(img.dataUrl); input = img.promptText || 'Mira esta imagen.'; }
    images.push(...pending.filter(p => p.kind === 'clip').map(p => p.url));
    const attachments = pending.filter(p => p.kind !== 'clip');
    try { images.push(...cliAttachmentImages(attachments).map(i => i.data_url || i)); } catch (err) { tui.print(`  ${C.red}${err.message}${C.reset}`); return; }
    pending = [];
    busy = true;
    tokens = 0;
    tui.print('', ...wrap(text, tui.cols - 4).map((l, i) => `${C.rose}${i ? ' ' : '❯'}${C.reset} ${l}`));
    status('Pensando');
    await ready;
    if (!engine) engine = createEngine({ surface: 'terminal', post, computer: hands.run, computerTools: hands.tools(), renderPage: hands.renderPage, mcp: mcp.count ? mcp : null });
    const r = await engine.run({ turnId: `turn_${Date.now()}`, input, mode, effort: cfg.effort, messages, images: images.slice(0, 6), attachments, skills: cfg.accountSkills, auth: authOf(cfg) });
    messages = r.messages;
    busy = false;
    if (md) { md.end(); md = null; }
    open.clear();
    tui.live = []; tui.partial = '';
    tui.setStatus(null);
    const s = r.stats || {};
    const took = tui.elapsed;
    const words = { aborted: 'Parado', max_turns: 'He parado aquí: escribe «sigue» para continuar', stuck: 'Me he atascado repitiendo lo mismo. Prueba a darme otra pista o a dividir la petición', incomplete: 'Queda trabajo pendiente: escribe «sigue»', blocked: 'Necesito tu ayuda para continuar' }[r.stopReason];
    if (words) tui.print('', `  ${C.amber}${words}.${C.reset}`);
    else if (s.files && s.files.size) tui.print('', `  ${C.faint}${s.files.size === 1 ? '1 archivo cambiado' : `${s.files.size} archivos cambiados`}${took ? ` · ${formatDuration(took)}` : ''}${C.reset}`);
    session.messages = messages;
    updateSessionTitleFromPrompt(session, text);
    if (s.prompt !== undefined) addSessionTokens(session, { prompt_tokens: s.prompt, completion_tokens: s.completion }, messages); else saveSession(session);
    fileList = null;
    if (process.stdout.isTTY) process.stdout.write('\x07');
    tui.draw();
    if (queue.length && r.stopReason !== 'aborted') { const next = queue.splice(0).join('\n\n'); await ask(next); } else if (queue.length) tui.set(queue.splice(0).join('\n\n'));
  }

  async function attach(paths) {
    const ready2 = await prepareCliAttachments(paths, session.id);
    pending.push(...ready2.attachments);
    for (const a of ready2.attachments) tui.print(`  ${C.faint}Adjunto: ${a.name}${C.reset}`);
    for (const e of ready2.errors) tui.print(`  ${C.red}${typeof e === 'string' ? e : e.message}${C.reset}`);
  }

  /** Leaves the live screen for something that asks with plain lines (login). */
  async function outside(fn) {
    tui.stop();
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try { return await fn(rl); } finally { rl.close(); tui.start(); }
  }

  function openSession(next) {
    session = next;
    messages = Array.isArray(next.messages) ? next.messages : [];
    used = getActiveContextTokens(messages);
    pending = [];
  }
  function replay() {
    const shown = messages.filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim() && !/^\[|^Acciones |^Tu respuesta se cort/.test(m.content)).slice(-6);
    for (const m of shown) {
      if (m.role === 'user') tui.print('', ...wrap(m.content.slice(0, 1200), tui.cols - 4).map((l, i) => `${C.rose}${i ? ' ' : '❯'}${C.reset} ${l}`));
      else { firstLine = true; tui.print(''); const one = createMarkdown(say, textWidth); one.push(m.content.slice(0, 4000)); one.end(); }
    }
    tui.print('');
  }

  /** Returns true when it was a command. Skills and unknown words go to the model. */
  async function command(name, rest) {
    if (RETIRED_COMMANDS.has(name)) { tui.print(`  ${RETIRED_MESSAGE}`, ''); return true; }
    if (MODES.includes(name)) { setMode(name); if (rest) await ask(rest); return true; }
    switch (name) {
      case 'help':
        tui.print('', ...COMMANDS.map(([n, h]) => `  ${C.bold}/${n}${C.reset}${' '.repeat(10 - n.length)}${C.gray}${h}${C.reset}`), '',
          `  ${C.gray}Enter envía · Alt+Enter o \\ y Enter, línea nueva · Esc para · Mayús+Tab cambia el modo${C.reset}`, `  ${C.gray}@ nombra archivos · Ctrl+V pega una imagen · Ctrl+O enseña la última salida entera${C.reset}`, '');
        return true;
      case 'new': openSession(createSession(process.cwd(), mode, rest || null)); process.stdout.write('\x1b[2J\x1b[3J\x1b[H'); tui.above = 0; tui.print(...header()); return true;
      case 'resume': {
        if (rest) { const s = await loadSessionAsync(rest, process.cwd()); if (s) { openSession(s); replay(); } else tui.print(`  ${C.red}No encuentro esa conversación.${C.reset}`); return true; }
        const list = (await listSessionsWithCloud(process.cwd())).filter(s => s.id !== session.id && s.messageCount > 1).slice(0, 60);
        if (!list.length) { tui.print(`  ${C.gray}Aún no hay conversaciones anteriores.${C.reset}`, ''); return true; }
        const id = await tui.select({ title: 'Conversaciones', options: list.map(s => ({ label: truncate(s.title || 'Sin título', 46), help: `${new Date(s.updatedAt || Date.now()).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${s.isCurrentWorkspace ? '' : s.source === 'cloud' ? ' · otro equipo' : ' · otra carpeta'}`, value: s.id })) });
        const s = id && await loadSessionAsync(id, process.cwd());
        if (s) { openSession(s); replay(); }
        return true;
      }
      case 'compact': {
        if (messages.length < 6) { tui.print(`  ${C.gray}La conversación aún es corta.${C.reset}`, ''); return true; }
        status('Resumiendo la conversación');
        const one = engine || createEngine({ post });
        const r = await one.compact(authOf(cfg), messages);
        tui.setStatus(null);
        used = getActiveContextTokens(messages);
        session.messages = messages;
        saveSession(session);
        tui.print(r.compacted ? `  Conversación resumida: de ${formatTokens(r.beforeTokens)} a ${formatTokens(r.afterTokens)} tokens.` : `  ${C.gray}No hacía falta.${C.reset}`, '');
        return true;
      }
      case 'mode': {
        const pick = MODES.includes(rest) ? rest : await tui.select({ title: 'Modo de trabajo', options: MODES.map(m => ({ label: MODE_LABEL[m], help: MODE_HELP[m], value: m, current: m === mode })) });
        if (pick) { cfg.defaultMode = pick; saveConfig(cfg); setMode(pick); }
        return true;
      }
      case 'effort': {
        const pick = EFFORTS.includes(rest) || rest === 'max' ? normalizeEffort(rest) : await tui.select({ title: 'Esfuerzo', options: EFFORTS.map(e => ({ label: EFFORT_NAMES[e], value: e, current: e === cfg.effort, help: { low: 'rápido y directo', medium: 'equilibrado', high: 'razona más y verifica', ultra: 'planifica, prueba y revisa su propio trabajo', infinite: 'no para hasta terminarlo; gasta más' }[e] })) });
        if (pick) { cfg.effort = pick; saveConfig(cfg); tui.print(`  Esfuerzo: ${EFFORT_NAMES[pick].toLowerCase()}.`, ''); }
        return true;
      }
      case 'model':
        if (cfg.isCustomEndpoint) { if (rest) { cfg.model = cfg.endpointModel = rest; saveConfig(cfg); } tui.print(`  Modelo: ${cfg.model} en ${cfg.apiBase}`, ''); return true; }
        try { if (rest) normalizeModel(rest); tui.print(`  ${C.bold}${MODEL_INFO[DEFAULT_MODEL].name}${C.reset}. ${C.gray}${MODEL_INFO[DEFAULT_MODEL].desc}${C.reset}`, ''); } catch (err) { tui.print(`  ${err.message}`, ''); }
        return true;
      case 'skills': {
        const all = [...loadSkills(cfg.accountSkills).values()];
        tui.print('', ...all.map(s => truncate(`  ${C.bold}/${s.id}${C.reset}${' '.repeat(Math.max(1, 15 - s.id.length))}${C.gray}${s.description}${C.reset}${s.source === 'deiza' ? '' : ` ${C.faint}(${s.source})${C.reset}`}`, tui.cols - 1)), '', `  ${C.faint}Deiza las usa sola cuando vienen al caso. Las tuyas van en ~/.deiza/skills/<nombre>/SKILL.md${C.reset}`, '');
        return true;
      }
      case 'mcp': {
        if (!mcp.count) { tui.print(`  ${C.gray}No hay ninguna. Añádelas en ~/.deiza/mcp.json: { "mcpServers": { "nombre": { "command": "…", "args": [] } } }${C.reset}`, ''); return true; }
        await mcp.start();
        tui.print('', ...mcp.status().map(s => `  ${s.error ? C.red : C.green}●${C.reset} ${s.name}  ${C.gray}${s.error || `${s.tools} herramientas`}${C.reset}`), '');
        return true;
      }
      case 'attach':
        if (!rest) { tui.print(`  ${C.gray}${pending.length ? `Adjuntos: ${pending.map(p => p.name).join(', ')}` : 'Escribe /attach y la ruta, o pega la ruta en un mensaje.'}${C.reset}`, ''); return true; }
        if (rest === 'clear') { pending = []; return true; }
        try { await attach(parseAttachmentPaths(rest, { all: true }).paths); } catch (err) { tui.print(`  ${C.red}${err.message}${C.reset}`); }
        return true;
      case 'paste': pasteImage(); return true;
      case 'usage': {
        const u = await fetchUsage(cfg.apiKey, cfg.accountBase);
        if (!u) { tui.print(`  ${C.red}No se pudo consultar el uso.${C.reset}`, ''); return true; }
        cfg.usage = u;
        const bar = (p) => { const n = Math.round(Math.min(100, p) / 5); return `${C.rose}${'━'.repeat(n)}${C.faint}${'━'.repeat(20 - n)}${C.reset}`; };
        const pct = Math.round(u.pct ?? (u.token_limit ? (u.tokens_used / u.token_limit) * 100 : 0));
        tui.print('', `  ${u.email} · plan ${u.plan}`, `  Ventana de 5 h  ${bar(pct)} ${pct} %${u.reset_in_seconds ? `${C.faint} · se renueva en ${formatDuration(u.reset_in_seconds * 1000)}${C.reset}` : ''}`, `  Semana          ${bar(u.weekly_pct || 0)} ${Math.round(u.weekly_pct || 0)} %`, '');
        return true;
      }
      case 'context': tui.print(`  ${formatTokens(used)} de ${formatTokens(contextLimit(cfg.model))} tokens. ${C.gray}Al crecer mucho, Deiza resume lo antiguo sola; /compact lo hace ahora.${C.reset}`, ''); return true;
      case 'init':
        if (fs.existsSync('AGENTS.md') || fs.existsSync('DEIZA.md')) { tui.print(`  ${C.gray}Este proyecto ya tiene sus normas.${C.reset}`, ''); return true; }
        await ask('Estudia este proyecto y crea un AGENTS.md breve (menos de 60 líneas) con lo que un agente nuevo necesita: qué es, cómo se arranca, se prueba y se compila (comandos comprobados), cómo está organizado y las convenciones que se ven en el código. Nada genérico ni inventado.');
        return true;
      case 'connect': tui.print('', '  Para trabajar en este equipo desde otro:', `  ${C.gray}1. En Deiza para escritorio, abre Code y pulsa «Este equipo» → «Añadir otro equipo».`, '  2. Copia el comando que aparece y ejecútalo aquí.', `  3. Este equipo sale en la lista y Deiza trabaja en él desde la app.${C.reset}`, ''); return true;
      case 'endpoint':
        if (IS_CLOSED) return false;
        if (!rest || rest === 'deiza' || isDeizaHost(rest)) { if (rest) { Object.assign(cfg, { endpoint: '', apiBase: cfg.accountBase, isCustomEndpoint: false, model: DEFAULT_MODEL }); saveConfig(cfg); } tui.print(`  Motor: ${cfg.isCustomEndpoint ? cfg.apiBase : 'Deiza'}`, ''); return true; }
        { const [url, model] = rest.split(/\s+/); const base = normalizeUrl(/^https?:/.test(url) ? url : `http://${url}`); Object.assign(cfg, { endpoint: base, apiBase: base, isCustomEndpoint: true, endpointModel: model || cfg.endpointModel, model: model || cfg.endpointModel || 'default' }); saveConfig(cfg); tui.print(`  Motor: ${base} · ${cfg.model}`, ''); }
        return true;
      case 'login': try { cfg = { ...cfg, ...(await outside(rl => runLoginFlow(cfg, { rl }))) }; configureCloudSync({ apiKey: cfg.apiKey, accountBase: cfg.accountBase }); } catch (err) { tui.print(`  ${C.red}${err.message}${C.reset}`); } return true;
      case 'logout': cfg = { ...cfg, apiKey: '', email: '', name: '', plan: '', usage: null }; saveConfig(cfg); quit('Sesión cerrada en este equipo.'); return true;
      case 'update': {
        const info = await latest();
        if (!info) { tui.print(`  ${C.red}No se pudo comprobar. Revisa la conexión.${C.reset}`, ''); return true; }
        if (!isNewer(info.version, VERSION)) { tui.print(`  Tienes la última versión (${VERSION}).`, ''); return true; }
        tui.print(`  Actualizando a la ${info.version}…`);
        try { await install(info); saveSession(session); tui.stop(); restart(); } catch (err) { tui.print(`  ${C.red}${err.message}${C.reset}`, ''); }
        return true;
      }
      case 'exit': quit(); return true;
      default:
        if (loadSkills(cfg.accountSkills).has(name)) return false;
        tui.print(`  ${C.gray}No existe /${name}. Escribe / para ver los comandos.${C.reset}`, '');
        return true;
    }
  }

  function quit(message) {
    engine?.close();
    hands.close();
    mcp.stop();
    tui.stop();
    if (messages.length > 1) { saveSession(session); console.log(`\n  ${C.faint}Para seguir después: deiza -c${C.reset}`); }
    if (message) console.log(`  ${message}`);
    console.log('');
    setTimeout(() => process.exit(0), 150);
  }

  if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
  console.log(header().join('\n'));
  if (process.env.DEIZA_UPDATED_FROM) console.log(`  ${C.green}✓${C.reset} Actualizado a la ${VERSION}.\n`);
  tui.start();
  process.on('exit', () => { engine?.close(); hands.close(); if (tui.running) process.stdout.write('\x1b[?2004l\x1b[?25h'); });
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => quit());
  if (resume && messages.length) replay();
  if (prompt) await submit(prompt);
}

module.exports = { startChat, runOnce, COMMANDS };
