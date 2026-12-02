/**
 * DEIZA CODE — Interactive Terminal Coding Agent
 * Main REPL, slash commands and orchestration.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { exec, spawn, spawnSync } = require('child_process');
const readline = require('readline');
const { capuBeside, capuForm, playCapu } = require('./mascot');
const { C, BANNER, Status, box, COMMANDS_REGISTRY, MODE_INFO, modeBadge, modelBadge, renderModes, renderModelSelector, renderCommandPalette, renderWhoami, renderSessionList, renderSessionInfo, renderCompactionCard, selectSessionInteractive } = require('./ui');
const { loadConfig, saveConfig, DEFAULT_MODEL, VERSION, MODES, IS_CLOSED, normalizeMode, normalizeModel, normalizeUrl, isDeizaHost, MODEL_INFO, NATIVE_MODELS, contextLimit, EFFORTS, effortForModel, modelSupportsEffort, isGas55Model } = require('./config');
const { runLoginFlow, ensureAuthenticated, fetchModels, fetchUsage } = require('./auth');
const { runAgentTurn, streamCompletion, compactContext, sanitizeHistory } = require('./agent');
const { Tools } = require('./tools');
const { getGitContext, detectProjectType } = require('./context');
const { createSession, saveSession, loadSession, loadSessionAsync, listSessions, listSessionsWithCloud, getLatestSession, updateSessionTitleFromPrompt, deleteSession, addSessionTokens, getActiveContextTokens, configureCloudSync } = require('./session');
const { detectImageInText, getClipboardImage } = require('./clipboard');
const { parseAttachmentPaths, prepareCliAttachments, cliAttachmentImages } = require('./attachments');
const { requestComputerBridge } = require('./computer-bridge');

const UPDATE_BASE = 'https://deiza.org/downloads';

function restartSelf(rlInstance) {
  try {
    if (rlInstance) {
      try {
        rlInstance.removeAllListeners('close');
        rlInstance.close();
      } catch {}
    }
    try {
      if (process.stdin.setRawMode) process.stdin.setRawMode(false);
    } catch {}
    try {
      if (process.stdout.isTTY) process.stdout.write('\x1b[?2004l');
    } catch {}

    const res = spawnSync(process.argv[0], process.argv.slice(1), {
      stdio: 'inherit',
      env: process.env,
      windowsHide: false,
    });
    process.exit(res.status ?? 0);
  } catch (err) {
    console.error(`Error al reiniciar Deiza Code: ${err.message}`);
    process.exit(1);
  }
}

async function checkLatestVersion() {
  return new Promise((resolve) => {
    const req = https.get(`${UPDATE_BASE}/version.json`, { timeout: 2500 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function isNewerVersion(remote, local) {
  const a = String(remote || '').split('.').map(n => parseInt(n, 10) || 0);
  const b = String(local || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

/**
 * Replace the running bundle in place (works for the installer layout on every OS);
 * falls back to the official installer when the file is not a bundle or not writable.
 */
function runAutoUpdate() {
  return new Promise((resolve, reject) => {
    const targetScript = process.argv[1];
    let isBundle = false;
    try {
      isBundle = !!targetScript && fs.existsSync(targetScript) && fs.readFileSync(targetScript, 'utf-8', { flag: 'r' }).slice(0, 400).includes('DEIZA CODE');
      if (isBundle) fs.accessSync(targetScript, fs.constants.W_OK);
    } catch {
      isBundle = false;
    }
    if (!isBundle) return fallbackInstaller(resolve, reject);

    const tmp = `${targetScript}.new`;
    const file = fs.createWriteStream(tmp);
    https.get(`${UPDATE_BASE}/deiza-code.js`, (res) => {
      if (res.statusCode !== 200) { res.resume(); file.close(); return fallbackInstaller(resolve, reject); }
      res.pipe(file);
      file.on('finish', () => {
        file.close(() => {
          try {
            fs.copyFileSync(tmp, targetScript);
            try { fs.unlinkSync(tmp); } catch {}
            try { fs.chmodSync(targetScript, 0o755); } catch {}
            resolve('Actualización aplicada directamente.');
          } catch {
            try {
              fs.renameSync(tmp, targetScript);
              try { fs.chmodSync(targetScript, 0o755); } catch {}
              resolve('Actualización aplicada directamente.');
            } catch (err2) {
              fallbackInstaller(resolve, reject);
            }
          }
        });
      });
    }).on('error', () => fallbackInstaller(resolve, reject));
  });
}

function fallbackInstaller(resolve, reject) {
  const isWin = process.platform === 'win32';
  const cmd = isWin
    ? 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://deiza.org/install.ps1 | iex"'
    : 'curl -fsSL https://deiza.org/install.sh | bash';
  exec(cmd, { windowsHide: true }, (err, stdout, stderr) => {
    if (err) return reject(new Error(stderr || err.message));
    resolve(stdout);
  });
}

function printHeader(cfg, currentMode) {
  // Capu on the left, the session at a glance on the right (replaces the old block banner + box)
  const git = getGitContext();
  const projType = detectProjectType();
  const usage = cfg.usage;
  const plan = usage?.plan || cfg.plan || '';
  const pct = usage && usage.token_limit > 0 ? Math.min(100, Math.round(usage.pct != null ? usage.pct : (usage.tokens_used / usage.token_limit) * 100)) : null;
  const reset = usage?.reset_in_seconds ? (usage.reset_in_seconds >= 3600 ? `${Math.floor(usage.reset_in_seconds / 3600)} h ${Math.round((usage.reset_in_seconds % 3600) / 60)} min` : `${Math.ceil(usage.reset_in_seconds / 60)} min`) : null;
  const state = usage?.state === 'grace' ? `${C.gold}margen de cortesía${C.reset}` : usage?.state === 'exhausted' ? `${C.gold}sin uso${reset ? ` hasta dentro de ${reset}` : ''}${C.reset}` : null;
  const mInfo = MODEL_INFO[cfg.model || DEFAULT_MODEL];
  const engine = cfg.isCustomEndpoint ? `${cfg.model} ${C.darkGray}(${cfg.apiBase})` : (mInfo?.name || cfg.model || DEFAULT_MODEL).replace(/^Deiza /, '');
  const mode = MODE_INFO[currentMode] || MODE_INFO.build;
  const who = [cfg.name || cfg.email, plan ? String(plan).replace(/^./, c => c.toUpperCase()) : null,
    state || (pct !== null ? `uso ${pct} %${reset ? ` · se renueva en ${reset}` : ''}` : null)].filter(Boolean).join(' · ');
  console.log('\n' + capuBeside([
    `${C.bold}Deiza Code${C.reset} ${C.darkGray}${VERSION}${C.reset}`,
    `${C.gray}${engine}${C.reset} ${C.darkGray}·${C.reset} ${mode.color}${mode.label}${C.reset} ${C.darkGray}${mode.desc.split(':')[0].toLowerCase()}${C.reset}`,
    `${C.darkGray}${process.cwd().replace(os.homedir(), '~')}${git.isGit ? ` · ${git.branch}` : ''}${projType && projType !== 'General Codebase' ? ` · ${projType}` : ''}${C.reset}`,
    who ? `${C.darkGray}${who}${C.reset}` : '',
  ], 'idle', '  ', cfg.isCustomEndpoint ? 'liquid' : capuForm(cfg.model || DEFAULT_MODEL)) + '\n');
}

async function startRepl(initialConfig) {
  let cfg = initialConfig;
  let currentMode = normalizeMode(cfg.mode || cfg.defaultMode);

  console.clear();

  // Model validation: ensure native models stay on whatever the user set
  if (!cfg.isCustomEndpoint) {
    if (!cfg.model || !NATIVE_MODELS.includes(cfg.model)) {
      cfg.model = DEFAULT_MODEL;
    }
  } else if (!cfg.model || cfg.model === DEFAULT_MODEL) {
    cfg.model = cfg.endpointModel || 'default';
  }

  printHeader(cfg, currentMode);

  // Configure background Deiza Cloud sync with user credentials
  configureCloudSync({ apiKey: cfg.apiKey, accountBase: cfg.accountBase });

  // Session persistence for the current workspace
  let activeSession = getLatestSession(process.cwd());
  const messages = [];

  if (activeSession && Array.isArray(activeSession.messages) && activeSession.messages.length > 0) {
    messages.push(...activeSession.messages);
    const ctxTokens = getActiveContextTokens(messages);
    const ctxLimit = contextLimit(cfg.model || DEFAULT_MODEL);
    const tokLabel = ctxTokens >= 1000 ? `${(ctxTokens / 1000).toFixed(1)}k` : `${ctxTokens}`;
    const pctLabel = ((ctxTokens / ctxLimit) * 100).toFixed(2);
    console.log(`  ${C.granateBright}● Sesión persistente restaurada:${C.reset} ${C.white}${activeSession.title}${C.reset} ${C.gray}(${messages.length} mensajes · ${C.gold}${tokLabel} tokens en contexto activo${C.gray} [${pctLabel}% de ${Math.round(ctxLimit / 1024)}K])${C.reset}`);
    console.log(`  ${C.gray}Usa ${C.white}/new${C.gray} para iniciar limpia, ${C.white}/session${C.gray} para cambiar o ${C.white}/compact${C.gray} para comprimir memoria.${C.reset}\n`);
  } else {
    activeSession = createSession(process.cwd(), currentMode);
  }

  console.log(`  ${C.gray}Escribe ${C.granateBright}/ ${C.gray}para ver comandos, o escribe tu petición directamente. ${C.darkGray}Esc interrumpe una petición en curso.${C.reset}\n`);

  const getPrompt = () => {
    const curTokens = getActiveContextTokens(messages);
    const curLimit = contextLimit(cfg.model || DEFAULT_MODEL);
    const tokLabel = curTokens >= 1000 ? `${(curTokens / 1000).toFixed(1)}k` : `${curTokens}`;
    const pctLabel = curTokens > 0 ? `${((curTokens / curLimit) * 100).toFixed(1)}%` : '0%';
    const contextBadge = `${C.darkGray}[${C.gold}${tokLabel}${C.darkGray}/${Math.round(curLimit / 1024)}K · ${pctLabel}]${C.reset}`;
    const mBadge = modelBadge(cfg.model || DEFAULT_MODEL);
    const effort = effortForModel(cfg);
    const effortBadge = effort ? ` ${C.darkGray}[${effort}]${C.reset}` : '';
    return `${C.granateBold}deiza${C.reset} ${modeBadge(currentMode)} ${mBadge}${effortBadge} ${contextBadge} ${C.granateBright}❯${C.reset} `;
  };

  const slashCompleter = (line) => {
    if (line.startsWith('/')) {
      const allCmds = [
        ...COMMANDS_REGISTRY.map(c => c.cmd),
        '/model liquid',
        '/model solid',
        '/model gas',
        '/liquid',
        '/solid',
        '/plasma',
        '/gas',
      ];
      const hits = allCmds.filter(c => c.startsWith(line));
      return [hits.length ? hits : allCmds, line];
    }
    return [[], line];
  };

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    completer: slashCompleter,
    prompt: getPrompt(),
    terminal: process.stdin.isTTY,
  });

  // Startup lightweight update check (< 2s) with interactive prompt and instant restart
  try {
    const remote = await checkLatestVersion();
    if (remote && remote.version && isNewerVersion(remote.version, VERSION)) {
      // mandatory update v1: below min_version the update runs without asking
      const mandatory = !!(remote.min_version && isNewerVersion(remote.min_version, VERSION));
      console.log(`  ${C.gold}● ${mandatory ? 'Actualización necesaria' : 'Actualización disponible'}: ${C.bold}v${remote.version}${C.reset} ${C.gray}(instalada: v${VERSION})${C.reset}`);
      if (remote.notes) console.log(`  ${C.gray}Novedades: ${remote.notes}${C.reset}`);
      const shouldUpdate = mandatory ? true : await new Promise((resolve) => {
        rl.question(`  ${C.roseBold}¿Deseas actualizar ahora a la v${remote.version} automáticamente? [S/n]: ${C.reset}`, (ans) => {
          const a = String(ans || '').trim().toLowerCase();
          resolve(a === '' || a === 's' || a === 'si' || a === 'sí' || a === 'y' || a === 'yes');
        });
      });
      if (shouldUpdate) {
        console.log(`\n  ${C.granateBright}●${C.reset} ${C.white}Descargando e instalando actualización...${C.reset}`);
        try {
          await runAutoUpdate();
          console.log(`  ${C.green}✓ Deiza Code actualizado con éxito.${C.reset}`);
          console.log(`  ${C.cyan}↻ Reiniciando Deiza Code en la nueva versión...${C.reset}\n`);
          restartSelf(rl);
          return;
        } catch (err) {
          console.log(Status.error(`Error en auto-actualización: ${err.message}`));
        }
      } else {
        console.log(`  ${C.gray}Continuando con la versión actual (puedes actualizar después con /update o /upgrade).${C.reset}\n`);
      }
    }
  } catch {}

  // Typing '/' on an empty line shows the command palette (debounced so pastes are not corrupted)
  let keypressSlashTimer = null;
  let busy = false; // while the agent or a login prompt runs, the palette stays quiet
  const inputQueue = [];

  if (process.stdin.isTTY) {
    readline.emitKeypressEvents(process.stdin, rl);
    process.stdin.on('keypress', (str, key) => {
      if (busy) {
        if (key && key.name === 'escape' && abortCtl) abortCtl.abort();
        return;
      }

      // Check for Ctrl+V image paste from clipboard
      if ((key && key.ctrl && key.name === 'v') || str === '\x16') {
        const clip = getClipboardImage();
        if (clip.success && clip.imagePath) {
          const base = path.basename(clip.imagePath);
          const tag = `[image: ${base}]`;
          rl.write(tag + ' ');
          process.stdout.write(`\n  ${C.cyan}› [image: ${base}]${C.reset} ${C.gray}(pegada del portapapeles)${C.reset}\n`);
          rl.prompt(true);
          return;
        }
      }

      if (str === '/' && rl.line === '') {
        if (keypressSlashTimer) clearTimeout(keypressSlashTimer);
        keypressSlashTimer = setTimeout(() => {
          if (rl.line === '/' || rl.line === '') {
            process.stdout.write('\n' + renderCommandPalette() + '\n');
            rl.prompt(true);
          }
        }, 120);
      } else if (keypressSlashTimer) {
        clearTimeout(keypressSlashTimer);
        keypressSlashTimer = null;
      }
    });
  }

  const confirmAction = (promptText) => new Promise((resolve) => {
    rl.question(`  ${C.gold}⚠ ${promptText}${C.reset}`, (answer) => {
      const a = String(answer || '').trim().toLowerCase();
      resolve(a === 'y' || a === 's' || a === 'yes' || a === 'si' || a === 'sí' || a === '');
    });
  });

  const setMode = (mode, { persist = false } = {}) => {
    currentMode = normalizeMode(mode);
    if (activeSession) { activeSession.mode = currentMode; saveSession(activeSession); }
    if (persist) { cfg.defaultMode = currentMode; saveConfig(cfg); }
    const info = MODE_INFO[currentMode];
    console.log(`  ${C.green}✓ Modo ${modeBadge(currentMode)}${C.reset} ${C.gray}${info.desc}${persist ? ' (guardado por defecto)' : ''}${C.reset}\n`);
    rl.setPrompt(getPrompt());
  };

  // Runs one agent request with the terminal in "busy" state. Esc / Ctrl+C interrupt it.
  let abortCtl = null;
  let pendingAttachments = [];
  const runTurn = async (input, images = []) => {
    const attachments = pendingAttachments;
    let attachmentImages;
    try { attachmentImages = cliAttachmentImages(attachments); }
    catch (err) { console.log(Status.error(err.message)); return; }
    if (images.length + attachmentImages.length > 6) { console.log(Status.error('Adjunta como máximo 6 imágenes por mensaje. Usa /attachments clear para retirar adjuntos.')); return; }
    busy = true;
    abortCtl = new AbortController();
    pendingAttachments = [];
    try {
      const turnResult = await runAgentTurn({
        cfg: { ...cfg, computerSessionId: `cli_${activeSession.id}` },
        messages,
        userInput: input,
        confirmCallback: confirmAction,
        mode: currentMode,
        images: [...images, ...attachmentImages],
        attachments,
        signal: abortCtl.signal,
        onToolModeChange: (toolMode) => { cfg.toolMode = toolMode; saveConfig(cfg); },
      });
      updateSessionTitleFromPrompt(activeSession, input);
      activeSession.messages = messages;
      activeSession.mode = currentMode;
      if (turnResult?.usage) addSessionTokens(activeSession, turnResult.usage, messages);
      else saveSession(activeSession);
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg === 'ABORTED') {
        console.log(`\n  ${C.gold}■ Petición interrumpida.${C.reset}\n`);
        sanitizeHistory(messages);
        if (messages.length && messages[messages.length - 1].role === 'user') {
          messages.push({ role: 'assistant', content: 'Petición interrumpida por el usuario antes de procesar.' });
        } else if (messages.length && messages[messages.length - 1].role === 'tool') {
          messages.push({ role: 'assistant', content: 'Acciones interrumpidas por el usuario.' });
        }
        activeSession.messages = messages;
        saveSession(activeSession);
      } else if (msg === 'AUTH_EXPIRED') {
        console.log(Status.error('Tu sesión ha expirado o la clave fue revocada.'));
        await doLogin(true);
      } else if (msg === 'PLAN_REQUIRED') {
        console.log(Status.error('Deiza Code está en todos los planes de pago (desde 4,95 €/mes) y en la prueba gratis de 7 días: https://deiza.org/plans'));
      } else if (msg === 'USAGE_LIMIT_EXCEEDED') {
        console.log(Status.error(err.detail || 'Has alcanzado el límite de uso de tu cuota. Consulta /usage para ver cuándo se renueva.'));
        if (err.handoff && err.handoff.path) console.log(`  ${C.gold}Traspaso guardado en ${path.relative(process.cwd(), err.handoff.path) || err.handoff.path}${C.reset}: pégalo en la siguiente sesión para seguir.\n`);
      } else {
        console.log(Status.error(msg));
      }
      // Drop the dangling user message so a retry does not duplicate it
      if (msg !== 'ABORTED' && messages.length && messages[messages.length - 1].role === 'user') messages.pop();
      if (msg !== 'ABORTED') pendingAttachments = attachments;
    } finally {
      busy = false;
      abortCtl = null;

      // Drain inputQueue if user submitted commands/instructions while agent was working
      if (inputQueue.length > 0) {
        setImmediate(async () => {
          while (inputQueue.length > 0) {
            const nextInput = inputQueue.shift();
            console.log(`\n  ${C.roseBold}❯ Ejecutando desde cola:${C.reset} ${C.white}${nextInput}${C.reset}`);
            await runTurn(nextInput);
          }
          rl.setPrompt(getPrompt());
          rl.prompt();
        });
      }
    }
  };

  const doLogin = async (force) => {
    busy = true;
    try {
      cfg = await ensureAuthenticated(cfg, { rl, force });
      console.log(`  ${C.gray}Cuenta activa: ${C.white}${cfg.email}${C.gray} · plan ${C.white}${String(cfg.plan).toUpperCase()}${C.reset}\n`);
    } catch (err) {
      if (err?.message === 'PLAN_REQUIRED') { rl.close(); process.exit(1); }
      console.log(Status.error(err.message));
    } finally {
      busy = false;
    }
  };

  // Non-blocking background version check
  checkLatestVersion().then((remote) => {
    if (remote && remote.version && isNewerVersion(remote.version, VERSION) && !busy) {
      console.log(`\n  ${C.gold}Nueva versión de Deiza Code disponible: ${C.bold}v${remote.version}${C.reset} ${C.gray}(actual: v${VERSION})${C.reset}. Ejecuta ${C.bold}/update${C.reset} o ${C.bold}/upgrade${C.reset} para actualizar.\n`);
      rl.prompt(true);
    }
  }).catch(() => {});

  rl.prompt();

  const handleSubmittedInput = async (input) => {
    if (!input) {
      if (!busy) rl.prompt();
      return;
    }

    if (busy) {
      // User typed while agent is working!
      if (input === '/abort' || input === '/cancel' || input === 'q') {
        if (abortCtl) {
          console.log(`\n  ${C.gold}■ Interrumpiendo tarea en curso...${C.reset}`);
          abortCtl.abort();
        }
        return;
      }
      if (input === '/' || input === '/help') {
        console.log(`\n  ${C.granateBold}Comandos durante la ejecución:${C.reset}`);
        console.log(`    ${C.gold}Esc / /abort${C.reset}   Interrumpir la tarea actual`);
        console.log(`    ${C.white}Texto...${C.reset}       Se añade a la cola para ejecutarse al terminar\n`);
        return;
      }
      inputQueue.push(input);
      const isMulti = input.includes('\n');
      const preview = isMulti
        ? `${input.split('\n')[0].slice(0, 45)}... (${input.split('\n').length} líneas)`
        : (input.length > 55 ? input.slice(0, 52) + '...' : input);
      console.log(`  ${C.rose}› [en cola #${inputQueue.length}]:${C.reset} "${preview}" ${C.gray}(se ejecutará al terminar)${C.reset}`);
      return;
    }

    if (input.startsWith('/')) {
      const parts = input.split(/\s+/);
      const cmd = parts[0].toLowerCase();

      if (cmd === '/' || cmd === '/help') {
        console.log(renderCommandPalette(parts[1] || ''));
        console.log(renderModes(currentMode));
        rl.prompt();
        return;
      }

      if (cmd === '/build' || cmd === '/copilot' || cmd === '/plan') {
        setMode(cmd.slice(1));
        const rest = parts.slice(1).join(' ').trim();
        if (rest) { await runTurn(rest); rl.setPrompt(getPrompt()); }
        rl.prompt();
        return;
      }

      if (cmd === '/mode') {
        const target = (parts[1] || '').toLowerCase();
        if (MODES.includes(target)) setMode(target);
        else console.log(renderModes(currentMode));
        rl.prompt();
        return;
      }

      if (cmd === '/whoami') {
        const currentUsage = await fetchUsage(cfg.apiKey, cfg.accountBase);
        console.log(renderWhoami({
          email: cfg.email, name: cfg.name, plan: currentUsage?.plan || cfg.plan, apiKey: cfg.apiKey,
          apiBase: cfg.apiBase, isCustom: cfg.isCustomEndpoint, usage: currentUsage, currentMode, model: cfg.model,
        }));
        rl.prompt();
        return;
      }

      if (cmd === '/session' || cmd === '/sessions' || cmd === '/history' || cmd === '/resume') {
        const sub = (parts[1] || '').toLowerCase();

        // If invoked without argument (e.g. /session or /resume), launch the interactive arrow-key selector!
        if (!sub || (cmd === '/resume' && !parts[1])) {
          const sessions = await listSessionsWithCloud(process.cwd());
          if (sessions.length === 0) {
            console.log(`\n  ${C.gray}No hay conversaciones previas registradas. Usa ${C.white}/session new${C.gray} para crear una.${C.reset}\n`);
            rl.prompt();
            return;
          }

          rl.pause();
          const chosen = await selectSessionInteractive(sessions, activeSession?.id);
          rl.resume();

          if (!chosen) {
            console.log(`  ${C.gray}Selección cancelada.${C.reset}\n`);
          } else if (chosen.type === 'new') {
            activeSession = createSession(process.cwd(), currentMode);
            messages.length = 0;
            console.log(`\n  ${C.green}✓ Nueva sesión iniciada:${C.reset} ${C.bold}${activeSession.id}${C.reset}\n`);
          } else if (chosen.id) {
            const loaded = await loadSessionAsync(chosen.id, process.cwd());
            if (loaded) {
              activeSession = loaded;
              messages.length = 0;
              if (Array.isArray(loaded.messages)) messages.push(...loaded.messages);
              if (loaded.mode) currentMode = normalizeMode(loaded.mode);
              const ctxTokens = getActiveContextTokens(messages);
              const cloudTag = loaded.source === 'cloud' ? ` ${C.cyan}[Nube]${C.reset}` : '';
              console.log(`\n  ${C.green}✓ Sesión cargada:${C.reset} ${C.bold}${loaded.title}${C.reset}${cloudTag} ${C.gray}(${messages.length} msgs · ${ctxTokens.toLocaleString()} tokens en contexto)${C.reset}\n`);
            }
          }
          rl.setPrompt(getPrompt());
          rl.prompt();
          return;
        }

        if (sub === 'list' || sub === 'ls') {
          const sessions = await listSessionsWithCloud(process.cwd());
          console.log(renderSessionList(sessions, activeSession?.id));
          rl.prompt();
          return;
        }
        if (sub === 'new' || sub === 'create') {
          const title = parts.slice(2).join(' ').trim() || null;
          activeSession = createSession(process.cwd(), currentMode, title);
          messages.length = 0;
          console.log(`\n  ${C.green}✓ Nueva sesión creada e iniciada:${C.reset} ${C.bold}${activeSession.id}${C.reset}${title ? ` ("${title}")` : ''}\n`);
          rl.setPrompt(getPrompt());
          rl.prompt();
          return;
        }
        if (sub === 'resume' || sub === 'switch' || sub === 'open' || sub === 'load' || sub === 'info' || sub === 'stats' || sub === 'tokens' || sub === 'token' || sub === 'delete' || sub === 'rm' || sub === 'drop') {
          if (sub === 'info' || sub === 'stats' || sub === 'tokens' || sub === 'token') {
            console.log(renderSessionInfo(activeSession));
            rl.prompt();
            return;
          }
          const targetId = parts[2];
          if (sub === 'delete' || sub === 'rm' || sub === 'drop') {
            if (!targetId) {
              console.log(`\n  ${C.rose}Uso:${C.reset} ${C.bold}/session delete <id_de_sesion>${C.reset}\n`);
              rl.prompt();
              return;
            }
            const delRes = deleteSession(targetId, process.cwd());
            if (delRes.success) {
              console.log(`\n  ${C.green}✓ Sesión eliminada:${C.reset} ${delRes.id}`);
              if (activeSession && activeSession.id === delRes.id) {
                activeSession = createSession(process.cwd(), currentMode);
                messages.length = 0;
                console.log(`  ${C.cyan}● Era la sesión activa: se ha iniciado una nueva sesión limpia:${C.reset} ${activeSession.id}\n`);
              } else {
                console.log('');
              }
            } else {
              console.log(`\n  ${C.granateBright}✖ No se encontró la sesión:${C.reset} ${targetId}\n`);
            }
            rl.prompt();
            return;
          }
          if (!targetId) {
            const sessions = await listSessionsWithCloud(process.cwd());
            console.log(renderSessionList(sessions, activeSession?.id));
            rl.prompt();
            return;
          }
          const loaded = await loadSessionAsync(targetId, process.cwd());
          if (loaded) {
            activeSession = loaded;
            messages.length = 0;
            if (Array.isArray(loaded.messages)) messages.push(...loaded.messages);
            if (loaded.mode) currentMode = normalizeMode(loaded.mode);
            const tokStr = loaded.tokens?.total ? ` · ${C.gold}${loaded.tokens.total.toLocaleString()} tokens consumidos${C.reset}` : '';
            const cloudTag = loaded.source === 'cloud' ? ` ${C.cyan}[Nube]${C.reset}` : '';
            console.log(`\n  ${C.green}✓ Sesión restaurada:${C.reset} ${C.bold}${loaded.title}${C.reset}${cloudTag} ${C.gray}(${messages.length} msgs${tokStr})${C.reset}\n`);
            rl.setPrompt(getPrompt());
          } else {
            console.log(`\n  ${C.granateBright}✖ No se encontró la sesión:${C.reset} ${targetId}\n`);
          }
          rl.prompt();
          return;
        }
        const trySession = await loadSessionAsync(parts[1], process.cwd());
        if (trySession) {
          activeSession = trySession;
          messages.length = 0;
          if (Array.isArray(trySession.messages)) messages.push(...trySession.messages);
          if (trySession.mode) currentMode = normalizeMode(trySession.mode);
          console.log(`\n  ${C.green}✓ Sesión reanudada:${C.reset} ${C.bold}${trySession.title}${C.reset} ${C.gray}(${messages.length} msgs)${C.reset}\n`);
          rl.setPrompt(getPrompt());
          rl.prompt();
          return;
        }
        console.log(`\n${C.granateBold}Gestor de Sesiones (/session):${C.reset}`);
        console.log(`  ${C.white}/session${C.reset}                   Selector interactivo con flechas [↑/↓]`);
        console.log(`  ${C.white}/session list${C.reset}              Ver todas las sesiones y consumo de tokens`);
        console.log(`  ${C.white}/session new [nombre]${C.reset}      Crear e iniciar una nueva sesión en limpio`);
        console.log(`  ${C.white}/session resume <id>${C.reset}       Cargar y reanudar una sesión guardada`);
        console.log(`  ${C.white}/session delete <id>${C.reset}       Borrar una sesión del almacenamiento local`);
        console.log(`  ${C.white}/session info${C.reset}              Ver desglose de tokens de la sesión actual\n`);
        rl.prompt();
        return;
      }

      if (cmd === '/capu') {
        await playCapu(cfg.isCustomEndpoint ? 'liquid' : capuForm(cfg.model || DEFAULT_MODEL));
        rl.prompt();
        return;
      }

      if (cmd === '/tokens' || cmd === '/context') {
        const activeContext = getActiveContextTokens(messages);
        const maxTokens = contextLimit(cfg.model || DEFAULT_MODEL);
        const pct = ((activeContext / maxTokens) * 100).toFixed(2);
        const remaining = Math.max(0, maxTokens - activeContext);
        const sessionConsumed = activeSession?.tokens?.total || 0;

        let content = '';
        content += `${C.white}Motor de Inferencia:${C.reset}     ${C.granateBright}${cfg.isCustomEndpoint ? cfg.model : (MODEL_INFO[cfg.model || DEFAULT_MODEL] || MODEL_INFO[DEFAULT_MODEL]).name}${C.reset} ${cfg.isCustomEndpoint ? `${C.gray}(${cfg.apiBase})${C.reset}` : `${C.gray}(infraestructura de Deiza)${C.reset}`}
`;
        content += `${C.white}Ventana de Contexto:${C.reset}     ${C.bold}${maxTokens.toLocaleString()}${C.reset} tokens\n`;
        content += `${C.white}Contexto Activo en Memoria:${C.reset} ${C.bold}${C.green}${activeContext.toLocaleString()}${C.reset} / ${maxTokens.toLocaleString()} tokens (${pct}% ocupado)\n`;
        content += `${C.white}Capacidad Libre Ventana:${C.reset}   ${C.bold}${remaining.toLocaleString()}${C.reset} tokens disponibles\n\n`;
        content += `${C.granateBright}── Métricas de la Sesión (${activeSession?.id || 'sin sesión'}) ──${C.reset}\n`;
        content += `${C.white}• Mensajes en Historial:${C.reset}   ${messages.length} mensajes guardados\n`;
        content += `${C.white}• Tokens Consumidos:${C.reset}       ${C.gold}${sessionConsumed.toLocaleString()}${C.reset} tokens facturados acumulados\n`;
        content += `${C.white}• Prompt (Entrada):${C.reset}        ${(activeSession?.tokens?.prompt || 0).toLocaleString()} tokens\n`;
        content += `${C.white}• Completion (Salida):${C.reset}    ${(activeSession?.tokens?.completion || 0).toLocaleString()} tokens\n`;

        console.log(box('Métricas de Contexto', content, C.granate));
        rl.prompt();
        return;
      }

      if (cmd === '/compact' || cmd === '/compress') {
        if (messages.length < 4) {
          console.log(`\n  ${C.gray}La conversación aún es breve (${messages.length} mensajes). No es necesario compactar todavía.${C.reset}\n`);
          rl.prompt();
          return;
        }
        console.log(`\n  ${C.granateBright}●${C.reset} ${C.white}Compactando la memoria de la conversación...${C.reset}`);
        const comp = compactContext(messages, { force: true });
        if (comp.compacted) {
          if (activeSession) {
            activeSession.messages = messages;
            activeSession.contextTokens = comp.afterTokens;
            saveSession(activeSession);
          }
          console.log(renderCompactionCard(comp.beforeTokens, comp.afterTokens, comp.freedPct));
          console.log(`  ${C.green}✓ Memoria compactada con éxito.${C.reset} Espacio libre para seguir programando.\n`);
        } else {
          console.log(`  ${C.gold}ℹ No fue necesario compactar.${C.reset}\n`);
        }
        rl.setPrompt(getPrompt());
        rl.prompt();
        return;
      }

      if (cmd === '/new') {
        const title = parts.slice(1).join(' ').trim() || null;
        activeSession = createSession(process.cwd(), currentMode, title);
        messages.length = 0;
        console.log(`\n  ${C.green}✓ Nueva conversación iniciada en limpio:${C.reset} ${C.bold}${activeSession.id}${C.reset}${title ? ` ("${title}")` : ''}\n`);
        rl.setPrompt(getPrompt());
        rl.prompt();
        return;
      }

      if (cmd === '/paste' || cmd === '/clipboard' || cmd === '/img') {
        console.log(`\n  ${C.cyan}Leyendo captura del portapapeles del sistema...${C.reset}`);
        const clip = getClipboardImage();
        if (!clip.success) {
          console.log(`  ${C.gold}⚠ ${clip.error || 'No se encontró imagen en el portapapeles.'}${C.reset}`);
          console.log(`  ${C.gray}Tip: haz una captura con Win+Shift+S (Windows), Cmd+Shift+4 (Mac) o PrtScn y repite /paste.${C.reset}\n`);
          rl.prompt();
          return;
        }
        console.log(`  ${C.green}✓ Imagen capturada:${C.reset} ${clip.imagePath}`);
        const promptAfter = parts.slice(1).join(' ') || 'Analiza esta captura de pantalla y relaciónala con el código del proyecto.';
        await runTurn(promptAfter, [{ path: clip.imagePath, data_url: clip.dataUrl, size_bytes: fs.existsSync(clip.imagePath) ? fs.statSync(clip.imagePath).size : 0 }]);
        rl.setPrompt(getPrompt());
        rl.prompt();
        return;
      }

      if (cmd === '/agent' || cmd === '/subagent') {
        const role = parts[1];
        const task = parts.slice(2).join(' ');
        if (!role || !task) {
          console.log(`\n  ${C.rose}Uso:${C.reset} ${C.bold}/agent <rol> <tarea>${C.reset}`);
          console.log(`  ${C.gray}Ejemplo: /agent Auditor "Analiza src/agent.js en busca de fugas"${C.reset}\n`);
          rl.prompt();
          return;
        }
        busy = true;
        try {
          const result = await Tools.invoke_subagent({ role, task }, { cfg: { ...cfg, apiKey: cfg.isCustomEndpoint ? cfg.endpointKey : cfg.apiKey }, streamCompletion });
          if (result.report) {
            console.log(`\n${C.granateDark}─────────────────────────────────────────────────────────────${C.reset}`);
            console.log(result.report);
            console.log(`${C.granateDark}─────────────────────────────────────────────────────────────${C.reset}\n`);
          } else if (result.error) {
            console.log(Status.error(result.error));
          }
        } catch (err) {
          console.log(Status.error(err.message));
        } finally {
          busy = false;
        }
        rl.prompt();
        return;
      }

      if (cmd === '/config') {
        const key = parts[1]?.toLowerCase();
        const val = parts[2];
        if (key === 'endpoint' && val) {
          if (IS_CLOSED) closedOnlyNotice(); else applyEndpoint(val);
        } else if (key === 'mode' && MODES.includes((val || '').toLowerCase())) {
          setMode(val, { persist: true });
        } else {
          console.log(`\n${C.granateDark}┌─ ${C.bold}${C.granateBright}Configuración Local Deiza Code${C.reset} ${C.granateDark}${'─'.repeat(25)}┐${C.reset}`);
          console.log(`  ${C.granateDark}│${C.reset}  ${C.white}Ruta de configuración:${C.reset}  ${C.gray}~/.deiza/config.json${C.reset}`);
          console.log(`  ${C.granateDark}│${C.reset}  ${C.white}Cuenta Deiza:${C.reset}           ${C.gray}${cfg.email || 'No iniciada'} [${String(cfg.plan || '').toUpperCase()}]${C.reset}`);
          console.log(`  ${C.granateDark}│${C.reset}  ${C.white}Motor / endpoint:${C.reset}       ${C.gray}${cfg.isCustomEndpoint ? cfg.apiBase : 'Deiza (nativo)'}${C.reset}`);
          console.log(`  ${C.granateDark}│${C.reset}  ${C.white}Modelo:${C.reset}                 ${C.gray}${cfg.model}${C.reset}`);
          console.log(`  ${C.granateDark}│${C.reset}  ${C.white}Modo actual:${C.reset}            ${modeBadge(currentMode)} ${C.gray}(por defecto: ${cfg.defaultMode || 'build'})${C.reset}`);
          console.log(`${C.granateDark}└────────────────────────────────────────────────────────────┘${C.reset}`);
          console.log(`  ${C.gray}Ajusta valores con: ${IS_CLOSED ? '' : '/config endpoint <url|deiza> · '}/config mode <build|copilot|plan>${C.reset}\n`);
        }
        rl.prompt();
        return;
      }

      if (cmd === '/update' || cmd === '/upgrade') {
        console.log(`\n  ${C.gray}Comprobando actualizaciones de Deiza Code...${C.reset}`);
        const remoteVer = await checkLatestVersion();
        if (!remoteVer) {
          console.log(`  ${C.gold}No se pudo contactar con el servidor de versiones. Se descargará el instalador oficial.${C.reset}`);
        } else if (!isNewerVersion(remoteVer.version, VERSION)) {
          console.log(`  ${C.green}✓ Ya estás en la versión más reciente de Deiza Code (v${VERSION}).${C.reset}\n`);
          rl.prompt();
          return;
        } else {
          console.log(`  ${C.cyan}● Nueva versión detectada:${C.reset} ${C.white}v${VERSION}${C.reset} ➜ ${C.bold}${C.green}v${remoteVer.version}${C.reset}`);
          if (remoteVer.notes) console.log(`  ${C.gray}Novedades: ${remoteVer.notes}${C.reset}`);
        }
        busy = true;
        const approved = await confirmAction('¿Descargar e instalar la actualización ahora? [S/n]: ');
        if (!approved) {
          busy = false;
          console.log(`  ${C.gray}Actualización cancelada.${C.reset}\n`);
          rl.prompt();
          return;
        }
        console.log(`\n  ${C.granateBright}●${C.reset} ${C.white}Actualizando Deiza Code...${C.reset}`);
        try {
          await runAutoUpdate();
          console.log(`  ${C.green}✓ Deiza Code actualizado con éxito.${C.reset}`);
          console.log(`  ${C.cyan}↻ Reiniciando Deiza Code en la nueva versión...${C.reset}\n`);
          restartSelf(rl);
          return;
        } catch (err) {
          console.log(Status.error(`Error durante la actualización: ${err.message}`));
        } finally {
          busy = false;
        }
        rl.prompt();
        return;
      }

      if (cmd === '/attach' || cmd === '/attachments') {
        const argument = input.slice(parts[0].length).trim();
        if (cmd === '/attachments' && argument === 'clear') {
          pendingAttachments = [];
          console.log(`  ${C.gray}Adjuntos retirados de la próxima petición.${C.reset}`);
        } else if (!argument) {
          if (pendingAttachments.length) for (const a of pendingAttachments) console.log(`  ${C.gray}› [${a.kind}]${C.reset} ${a.name}${a.kind === 'archive' ? ` · ${a.entries.length} entradas` : ''}`);
          else console.log(`  ${C.gray}Uso: /attach "ruta al archivo" "ruta a carpeta o ZIP". Se añaden a tu siguiente petición.${C.reset}`);
        } else {
          try {
            const parsed = parseAttachmentPaths(argument, { all: true });
            if (pendingAttachments.length + parsed.paths.length > 24) throw new Error('Adjunta como máximo 24 archivos o carpetas por petición.');
            const prepared = await prepareCliAttachments(parsed.paths, activeSession.id);
            pendingAttachments.push(...prepared.attachments);
            for (const a of prepared.attachments) console.log(`  ${C.gray}› [adjunto ${a.kind}]${C.reset} ${a.name}${a.kind === 'archive' ? ` · ${a.entries.length} entradas` : ''}`);
            for (const error of prepared.errors) console.log(Status.error(error));
          } catch (err) { console.log(Status.error(err.message)); }
        }
        rl.prompt();
        return;
      }

      if (cmd === '/computer' || cmd === '/browser') {
        try {
          await requestComputerBridge('/state');
          console.log(`  ${C.gray}Deiza está conectado. Pide abrir una web, probar tu app o controlar una ventana.${C.reset}`);
        } catch (err) { console.log(Status.error(err.message)); }
        rl.prompt();
        return;
      }

      if (cmd === '/image') {
        const imagePath = parts[1];
        if (!imagePath) {
          console.log(`\n  ${C.gray}Uso: /image <ruta_a_imagen> [instrucción opcional]${C.reset}\n`);
          rl.prompt();
          return;
        }
        const imgResult = await Tools.view_image({ path: imagePath });
        if (imgResult.error) {
          console.log(Status.error(imgResult.error));
          rl.prompt();
          return;
        }
        const promptAfterImage = parts.slice(2).join(' ') || 'Analiza esta imagen y describe las acciones necesarias en el código.';
        console.log(`  ${C.cyan}Imagen cargada:${C.reset} ${imagePath} (${Math.round(imgResult.size_bytes / 1024)} KB)`);
        await runTurn(promptAfterImage, [imgResult]);
        rl.setPrompt(getPrompt());
        rl.prompt();
        return;
      }

      if (cmd === '/effort') {
        if (!cfg.isCustomEndpoint && !modelSupportsEffort(cfg.model)) {
          console.log(`\n  ${C.gray}Gas 4.5 no tiene niveles de razonamiento. GAS 5.5 los incorpora: elígelo con /model gas.${C.reset}\n`);
        } else {
          const chosen = String(parts[1] || '').toLowerCase();
          if (chosen && !EFFORTS.includes(chosen)) console.log(`\n  ${C.gray}Usa /effort low|medium|high|ultra|max.${C.reset}\n`);
          else {
            if (chosen) {
              if (isGas55Model(cfg.model)) cfg.gasEffort = chosen; else cfg.effort = chosen;
              saveConfig(cfg);
            }
            console.log(`\n  ${C.white}Esfuerzo: ${effortForModel(cfg) || 'predeterminado'}${C.reset} · /effort low|medium|high|ultra|max`);
            console.log(`  ${C.gray}GAS 5.5 usa low por defecto. Subir el esfuerzo activa razonamiento extendido y puede tardar y consumir más.${C.reset}\n`);
          }
        }
        rl.setPrompt(getPrompt()); rl.prompt(); return;
      }

      if (cmd === '/model' || cmd === '/models' || cmd === '/liquid' || cmd === '/solid' || cmd === '/gas' || cmd === '/plasma') {
        let targetArg = parts[1]?.trim();
        if (cmd === '/liquid') targetArg = 'liquid';
        else if (cmd === '/solid') targetArg = 'solid';
        else if (cmd === '/plasma') targetArg = 'plasma';
        else if (cmd === '/gas') targetArg = 'gas';

        if (!cfg.isCustomEndpoint) {
          if (!targetArg || targetArg === 'list' || targetArg === 'ls') {
            console.log(renderModelSelector(cfg.model));
            const currentInfo = MODEL_INFO[cfg.model] || MODEL_INFO[DEFAULT_MODEL];
            const answer = await askLine(`  ${C.rose}Elige modelo [1-4] o nombre (Enter para mantener ${currentInfo.name}): ${C.reset}`, { rl });
            const chosen = String(answer || '').trim();
            if (!chosen) {
              console.log(`  ${C.gray}Se mantiene ${currentInfo.name}.${C.reset}\n`);
              rl.prompt();
              return;
            }
            targetArg = chosen;
          }

          let resolved;
          try { resolved = normalizeModel(targetArg); } catch (e) { console.log(`\n  ${C.gold}${e.message}${C.reset}\n`); rl.prompt(); return; }
          if (resolved && MODEL_INFO[resolved]) {
            cfg.model = resolved;
            saveConfig(cfg);
            const info = MODEL_INFO[resolved];
            // each model has its own Capu: show the one that comes with it
            console.log('\n' + capuBeside([
              `${C.green}✓ Modelo cambiado a:${C.reset} ${C.bold}${info.name}${C.reset} ${C.gray}[${info.badge}]${C.reset}`,
              `${C.gray}${info.desc}${C.reset}`,
            ], 'idle', '  ', capuForm(resolved)) + '\n');
            rl.setPrompt(getPrompt());
          } else {
            console.log(`\n  ${C.granateBright}✖ Modelo desconocido:${C.reset} "${targetArg}"\n`);
          }
        } else if (targetArg) {
          cfg.model = targetArg;
          cfg.endpointModel = targetArg;
          saveConfig(cfg);
          console.log(`  ${C.green}✓ Modelo del endpoint cambiado a ${C.bold}${targetArg}${C.reset}\n`);
          rl.setPrompt(getPrompt());
        } else {
          console.log(`\n  ${C.white}Modelo actual:${C.reset} ${cfg.model} ${C.gray}(endpoint ${cfg.apiBase})${C.reset}`);
          console.log(`  ${C.gray}Usa /model <id> para cambiarlo, o /endpoint deiza para volver al motor nativo.${C.reset}\n`);
        }
        rl.prompt();
        return;
      }

      if (cmd === '/endpoint') {
        if (IS_CLOSED) {
          closedOnlyNotice();
          rl.prompt();
          return;
        }
        const target = parts[1];
        if (target) {
          applyEndpoint(target, parts[2]);
        } else {
          console.log(`\n${C.granateBold}Motor de inferencia:${C.reset}`);
          console.log(`  Actual:          ${C.white}${cfg.isCustomEndpoint ? cfg.apiBase : 'Deiza (nativo, deiza-omniscient)'}${C.reset}`);
          console.log(`  Ollama local:    /endpoint http://127.0.0.1:11434 llama3`);
          console.log(`  vLLM / LMStudio: /endpoint http://127.0.0.1:8000/v1 <modelo>`);
          console.log(`  Volver a Deiza:  /endpoint deiza\n`);
          console.log(`  ${C.gray}Tu cuenta de Deiza sigue siendo necesaria; solo cambia el motor que responde.${C.reset}\n`);
        }
        rl.prompt();
        return;
      }

      if (cmd === '/usage') {
        const currentUsage = await fetchUsage(cfg.apiKey, cfg.accountBase);
        if (!currentUsage) {
          console.log(`  ${C.gray}No se pudo obtener la información de uso (¿sin conexión?).${C.reset}\n`);
        } else {
          const usedPct = currentUsage.token_limit > 0 ? Math.round((currentUsage.tokens_used / currentUsage.token_limit) * 100) : 0;
          const mins = currentUsage.reset_in_seconds ? Math.ceil(currentUsage.reset_in_seconds / 60) : 0;
          console.log(`\n${C.granateBold}Estado de uso de tu plan:${C.reset}`);
          console.log(`  Plan:              ${C.bold}${String(currentUsage.plan).toUpperCase()}${C.reset}`);
          console.log(`  Tokens utilizados: ${(currentUsage.tokens_used || 0).toLocaleString()} / ${(currentUsage.token_limit || 0).toLocaleString()} (${usedPct}%)`);
          console.log(`  Ventana de uso:    ${mins > 0 ? `Se reinicia en ${Math.floor(mins / 60)}h ${mins % 60}m` : 'Sin consumo en la ventana actual'}\n`);
        }
        rl.prompt();
        return;
      }

      if (cmd === '/init') {
        const rulesPath = path.join(process.cwd(), '.deizarules');
        if (!fs.existsSync(rulesPath)) {
          const template = `# Directivas de Proyecto para Deiza Code\n\n- Mantener estilo limpio y modular.\n- Escribir tests para nuevas funciones.\n- Preferir TypeScript y tipado estricto.\n`;
          fs.writeFileSync(rulesPath, template, 'utf-8');
          console.log(`  ${C.green}✓ Creado archivo .deizarules en ${rulesPath}${C.reset}\n`);
        } else {
          console.log(`  ${C.gold}El archivo .deizarules ya existe en este proyecto.${C.reset}\n`);
        }
        rl.prompt();
        return;
      }

      if (cmd === '/clear') {
        messages.length = 0;
        if (activeSession) { activeSession.messages = []; saveSession(activeSession); }
        console.clear();
        console.log(`  ${C.green}✓ Contexto de conversación limpiado.${C.reset}\n`);
        rl.prompt();
        return;
      }

      if (cmd === '/login') {
        await doLogin(true);
        rl.prompt();
        return;
      }

      if (cmd === '/logout') {
        cfg = { ...cfg, apiKey: '', email: '', name: '', plan: '', usage: null };
        saveConfig(cfg);
        console.log(`  ${C.green}✓ Sesión cerrada. Credenciales eliminadas de ~/.deiza/config.json${C.reset}`);
        console.log(`  ${C.gray}Deiza Code necesita una cuenta para funcionar: inicia sesión de nuevo o cierra con /exit.${C.reset}`);
        await doLogin(true);
        rl.prompt();
        return;
      }

      if (cmd === '/exit' || cmd === '/quit') {
        cleanupTerminal();
        rl.close();
        return;
      }

      console.log(`  ${C.granateBright}Comando desconocido:${C.reset} ${cmd}. Escribe / para ver la lista de comandos.\n`);
      rl.prompt();
      return;
    }

    // User-pasted file/folder paths are explicit attachments; their contents are never executed.
    let attachedInput = input;
    try {
      const parsed = parseAttachmentPaths(input);
      if (parsed.paths.length) {
        if (pendingAttachments.length + parsed.paths.length > 24) throw new Error('Adjunta como máximo 24 archivos o carpetas por petición.');
        const prepared = await prepareCliAttachments(parsed.paths, activeSession.id);
        pendingAttachments.push(...prepared.attachments);
        for (const a of prepared.attachments) console.log(`  ${C.gray}› [adjunto ${a.kind}]${C.reset} ${a.name}${a.kind === 'archive' ? ` · ${a.entries.length} entradas` : ''}`);
        for (const error of prepared.errors) console.log(Status.error(error));
        if (prepared.errors.length) { rl.prompt(); return; }
        attachedInput = parsed.promptText;
        if (!attachedInput) { console.log(`  ${C.gray}Adjuntos preparados. Escribe lo que quieres hacer con ellos.${C.reset}`); rl.prompt(); return; }
      }
    } catch (err) { console.log(Status.error(err.message)); rl.prompt(); return; }
    // Preserve explicit image tags and clipboard capture commands.
    const imgDetection = detectImageInText(attachedInput);
    const runImages = [];
    let effectiveInput = attachedInput;
    if (imgDetection.hasImage) {
      console.log(`  ${C.cyan}› [image]:${C.reset} ${imgDetection.imagePath}${imgDetection.fromClipboard ? ` ${C.gray}(portapapeles)${C.reset}` : ''}`);
      runImages.push({
        path: imgDetection.imagePath,
        data_url: imgDetection.dataUrl,
        size_bytes: fs.existsSync(imgDetection.imagePath) ? fs.statSync(imgDetection.imagePath).size : 0,
      });
      effectiveInput = imgDetection.promptText;
    }

    await runTurn(effectiveInput, runImages);
    rl.setPrompt(getPrompt());
    rl.prompt();
  };

  // ── Bracketed Paste & Multiline Input Accumulator ──
  // When a user pastes text with newlines (even 80+ lines), all lines arrive in a rapid burst
  // or wrapped inside ANSI bracketed paste sequences (\x1b[200~ ... \x1b[201~).
  // We accumulate all lines and submit them as ONE single multiline instruction!
  let pasteBuffer = [];
  let pasteTimer = null;
  let inBracketedPaste = false;

  const flushPasteBuffer = async () => {
    if (pasteTimer) {
      clearTimeout(pasteTimer);
      pasteTimer = null;
    }
    if (pasteBuffer.length === 0) return;

    const lines = pasteBuffer;
    pasteBuffer = [];
    inBracketedPaste = false;
    const combined = lines.join('\n').trim();

    if (!combined) {
      if (!busy) rl.prompt();
      return;
    }

    if (lines.length > 1) {
      console.log(`  ${C.gray}› [multilínea]: Recibidas ${C.white}${lines.length}${C.gray} líneas como una única instrucción.${C.reset}`);
    }

    await handleSubmittedInput(combined);
  };

  function cleanupTerminal() {
    if (process.stdout.isTTY) {
      try { process.stdout.write('\x1b[?2004l'); } catch {}
    }
  }

  if (process.stdout.isTTY) {
    try { process.stdout.write('\x1b[?2004h'); } catch {}
  }

  process.on('exit', cleanupTerminal);

  rl.on('line', (line) => {
    const raw = (line || '').replace(/\r/g, '');

    // Check for ANSI bracketed paste delimiters
    if (raw.includes('\x1b[200~')) inBracketedPaste = true;
    const cleanLine = raw.replace(/\x1b\[20[01]~/g, '');
    const hadEndMarker = raw.includes('\x1b[201~');
    if (hadEndMarker) inBracketedPaste = false;

    // Fast-path abort command if user typed /abort while agent is working
    if (busy && !inBracketedPaste && pasteBuffer.length === 0) {
      const trimmed = cleanLine.trim();
      if (trimmed === '/abort' || trimmed === '/cancel' || trimmed === 'q') {
        if (abortCtl) {
          console.log(`\n  ${C.gold}■ Interrumpiendo tarea en curso...${C.reset}`);
          abortCtl.abort();
        }
        return;
      }
    }

    pasteBuffer.push(cleanLine);

    if (pasteTimer) clearTimeout(pasteTimer);

    if (hadEndMarker && !inBracketedPaste) {
      // Completed bracketed paste block: flush immediately
      setImmediate(flushPasteBuffer);
    } else {
      // Collect paste burst (150ms debounce)
      pasteTimer = setTimeout(flushPasteBuffer, 150);
    }
  });

  function closedOnlyNotice() {
    console.log(`\n  ${C.gold}Esta edición de Deiza Code funciona en exclusiva con ${C.bold}los modelos de Deiza${C.reset}${C.gold} (${MODEL_INFO['deiza-solid'].name}, ${MODEL_INFO['deiza-liquid'].name} y ${MODEL_INFO['deiza-gas'].name}) y tu cuenta de Deiza.${C.reset}`);
    console.log(`  ${C.gray}La edición open source con soporte de otros motores está en github.com/marcosdeaza/deiza-code${C.reset}\n`);
  }

  function applyEndpoint(target, modelArg) {
    const t = String(target || '').trim().toLowerCase();
    if (t === 'deiza' || t === 'reset' || t === 'native' || t === 'nativo' || isDeizaHost(target)) {
      cfg.endpoint = '';
      cfg.apiBase = cfg.accountBase;
      cfg.isCustomEndpoint = false;
      cfg.model = DEFAULT_MODEL;
      saveConfig(cfg);
      console.log(`  ${C.green}✓ Motor nativo de Deiza restaurado (deiza-omniscient).${C.reset}\n`);
      return;
    }
    let url = normalizeUrl(target);
    if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
    try { new URL(url); } catch { console.log(Status.error(`URL no válida: ${target}`)); return; }
    cfg.endpoint = url;
    cfg.apiBase = url;
    cfg.isCustomEndpoint = true;
    if (modelArg) cfg.endpointModel = modelArg;
    cfg.model = cfg.endpointModel || 'default';
    saveConfig(cfg);
    console.log(`  ${C.green}✓ Endpoint actualizado a:${C.reset} ${cfg.apiBase} ${C.gray}(modelo: ${cfg.model})${C.reset}`);
    console.log(`  ${C.gray}Si el servidor requiere clave: DEIZA_ENDPOINT_KEY o deiza --endpoint <url> --key <clave>.${C.reset}\n`);
  }

  rl.on('SIGINT', () => {
    if (busy && abortCtl) { abortCtl.abort(); return; }
    rl.close();
  });

  rl.on('close', () => {
    console.log(`\n${C.gray}Sesión finalizada.${C.reset}\n`);
    process.exit(0);
  });
}

module.exports = {
  startRepl,
  checkLatestVersion,
  isNewerVersion,
  runAutoUpdate,
};
