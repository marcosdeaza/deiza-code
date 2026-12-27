#!/usr/bin/env node
/** DEIZA CODE — Command line entry point. */
const readline = require('readline');
const { loadConfig, saveConfig, VERSION, IS_CLOSED, EFFORTS, MODES, normalizeModel, normalizeUrl, isDeizaHost, normalizeEffort } = require('../src/config');

const HELP = `
Deiza Code ${VERSION}

  deiza                       Abre una conversación en esta carpeta
  deiza "arregla los tests"   La abre con esa petición
  deiza -p "…"                Contesta y termina, para usarlo en scripts
  deiza -c                    Sigue con la última conversación

Opciones
  --plan, --copilot, --build  Modo: solo leer y proponer, pedir permiso, o autónomo
  --effort <nivel>            low, medium, high, ultra o infinite
  --json                      Con -p: los pasos en JSON, uno por línea
  -y                          Con -p: acepta los permisos sin preguntar${IS_CLOSED ? '' : `
  --endpoint <url>            Otro motor compatible con OpenAI (Ollama, vLLM, LM Studio…)
  --model <id>  --key <clave> Su modelo y su clave`}

Otros
  deiza connect <enlace>      Enlaza este equipo para trabajar en él desde Deiza para escritorio
  deiza disconnect            Lo desenlaza
  deiza update                Busca una versión nueva
  deiza --login, --logout     Cambia de cuenta o cierra la sesión
`;

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '__worker') return require('../src/worker').childWorker();
  if (args.includes('-v') || args.includes('--version')) { console.log(`deiza-code ${VERSION}`); return; }
  if (args.includes('-h') || args.includes('--help')) { console.log(HELP); return; }

  const updater = require('../src/updater');
  if (args[0] === 'agent') {
    await updater.ensureLatest();
    // A linked machine keeps itself up to date: it restarts into the new version when nobody is using it.
    setInterval(async () => { const info = await updater.latest(); if (info && updater.isNewer(info.version, VERSION) && updater.bundleFile() && !agentBusy()) { try { await updater.install(info); process.exit(75); } catch (err) { console.error(err.message); } } }, 3 * 60 * 60 * 1000).unref();
    return require('../src/agent').runAgent({ onReady: (a) => { agentBusy = () => [...a.sessions.values()].some(s => s.turnId); } });
  }
  if (args[0] === 'update' || args[0] === 'upgrade') {
    const info = await updater.latest();
    if (!info) throw new Error('No se pudo comprobar. Revisa la conexión.');
    if (!updater.isNewer(info.version, VERSION)) { console.log(`\n  Tienes la última versión (${VERSION}).\n`); return; }
    await updater.install(info);
    console.log(`\n  Actualizado a la ${info.version}.\n`);
    return;
  }
  await updater.ensureLatest();
  if (args[0] === 'connect') { await require('../src/agent').connect(args.slice(1).join(' '), { name: process.env.DEIZA_NAME }); return; }
  if (args[0] === 'disconnect') { await require('../src/agent').disconnect(); return; }

  let cfg = loadConfig();
  if (args.includes('--logout')) { saveConfig({ ...cfg, apiKey: '', email: '', name: '', plan: '' }); console.log('\n  Sesión cerrada en este equipo.\n'); return; }

  let prompt = '', once = false, resume = false;
  const words = [];
  const value = (i, name) => { if (args[i + 1] === undefined) throw new Error(`Falta el valor de ${name}.`); return args[i + 1]; };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-p' || a === '--prompt' || a === '--print') { once = true; if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) prompt = args[++i]; }
    else if (a === '-c' || a === '--continue' || a === '--resume') resume = true;
    else if (MODES.includes(a.replace(/^--/, '')) && a.startsWith('--')) cfg.mode = a.slice(2);
    else if (a === '--effort') { const e = value(i++, a); if (!EFFORTS.includes(e) && e !== 'max') throw new Error(`Esfuerzo no válido: ${e}. Usa ${EFFORTS.join(', ')}.`); cfg.effort = normalizeEffort(e); }
    else if (a === '--endpoint' && !IS_CLOSED) { const u = normalizeUrl(value(i++, a)); Object.assign(cfg, isDeizaHost(u) ? { endpoint: '', apiBase: cfg.accountBase, isCustomEndpoint: false } : { endpoint: u, apiBase: u, isCustomEndpoint: true, model: cfg.endpointModel || 'default' }); saveConfig(cfg); }
    else if (a === '--model') { const m = value(i++, a); if (cfg.isCustomEndpoint) { cfg.model = cfg.endpointModel = m; saveConfig(cfg); } else cfg.model = normalizeModel(m); }
    else if (a === '--key' && !IS_CLOSED) { cfg.endpointKey = value(i++, a); saveConfig(cfg); }
    else if (/^--(liquid|solid|gas|plasma|lyra|aria|vainilla|vanilla)$/.test(a)) normalizeModel(a.slice(2));
    else if (['--login', '-y', '--yes', '--json'].includes(a)) continue;
    else if (a.startsWith('-') && a.length > 1) throw new Error(`No existe la opción ${a}. Mira deiza --help.`);
    else words.push(a);
  }
  prompt = [prompt, ...words].filter(Boolean).join(' ');
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  if (!interactive) {
    once = true;
    if (!process.stdin.isTTY) { let piped = ''; process.stdin.setEncoding('utf8'); for await (const c of process.stdin) piped += c; if (piped.trim()) prompt = prompt ? `${prompt}\n\n${piped}` : piped; }
  }

  const { ensureAuthenticated } = require('../src/auth');
  const force = args.includes('--login');
  if (force || (!cfg.apiKey && !cfg.isCustomEndpoint)) {
    if (!interactive) throw new Error('Falta la cuenta: ejecuta «deiza --login» una vez, o define DEIZA_API_KEY.');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try { cfg = { ...cfg, ...(await ensureAuthenticated(cfg, { rl, force })) }; } finally { rl.close(); }
  } else if (cfg.apiKey && !once) cfg = { ...cfg, ...(await ensureAuthenticated(cfg)) };

  const { startChat, runOnce } = require('../src/cli');
  if (once) {
    if (!prompt.trim()) throw new Error('Escribe la petición: deiza -p "…"');
    process.exitCode = await runOnce(cfg, prompt, { json: args.includes('--json'), autoYes: args.includes('-y') || args.includes('--yes') });
    setTimeout(() => process.exit(), 300).unref();
    return;
  }
  await startChat(cfg, { resume, prompt });
}
let agentBusy = () => false;

main().catch((err) => { console.error(`\n  ${err.message}\n`); process.exit(1); });
