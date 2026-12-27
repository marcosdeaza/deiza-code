/**
 * DEIZA CODE — Configuration
 * ~/.deiza/config.json plus DEIZA_* environment overrides.
 *
 * Deiza has one model: Sū-27 (codename Sūkhoi-27). Asking for any earlier one by name fails with
 * RETIRED_MESSAGE; a config saved by an older version moves to Sū-27 on its own.
 *
 * Two different URLs:
 *   - accountBase: the Deiza account server (login, plan, usage). Always deiza.org.
 *   - apiBase:     where completions go. deiza.org by default; the open edition can point it to any
 *                  OpenAI-compatible server (Ollama, vLLM, LM Studio...).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEIZA_DIR = process.env.DEIZA_HOME || path.join(os.homedir(), '.deiza');
const CONFIG_FILE = path.join(DEIZA_DIR, 'config.json');
const SESSIONS_DIR = path.join(DEIZA_DIR, 'sessions');

const VERSION = '3.0.2';
const DEFAULT_DEIZA_API = 'https://deiza.org';
const DEFAULT_MODEL = 'deiza-su-27';
const RETIRED_MESSAGE = 'Este modelo ya no está disponible. Deiza trabaja con Sū-27.';

const MODEL_INFO = {
  [DEFAULT_MODEL]: { id: DEFAULT_MODEL, name: 'Sū-27', desc: 'El modelo de Deiza: rápido, con visión, herramientas y 1M de contexto.', context: 1000000 },
};
const MODEL_ALIASES = Object.fromEntries(['su-27', 'su27', 'su', 'sū', 'sū-27', 'deiza-su27', 'deiza-sū-27', 'sukhoi', 'sukhoi-27', 'sūkhoi-27', 'deiza-sukhoi-27', 'default', '']
  .map(a => [a, DEFAULT_MODEL]));
const isRetiredModel = (m) => /^(deiza-|deiza )?(gas|liquid|solid|plasma|vainilla|vanilla|lyra|aria|omniscient)\b/i.test(String(m || '').trim());

const EFFORTS = ['low', 'medium', 'high', 'ultra', 'infinite'];
const EFFORT_NAMES = { low: 'Rápido', medium: 'Medio', high: 'Alto', ultra: 'Ultra', infinite: 'Infinito' };
const DEFAULT_EFFORT = 'medium';

const contextLimit = (model) => (MODEL_INFO[model] ? MODEL_INFO[model].context : 131072);

// 'open' = the GitHub edition (any OpenAI-compatible engine can be plugged in);
// 'closed' = the deiza.org edition (Sū-27 only). The bundler injects DEIZA_FLAVOR.
const FLAVOR = (typeof DEIZA_FLAVOR !== 'undefined' && DEIZA_FLAVOR) || process.env.DEIZA_FLAVOR || 'open';
const IS_CLOSED = FLAVOR === 'closed';
const MODES = ['build', 'copilot', 'plan'];
const DEFAULT_MODE = 'build';

function ensureDirs() {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const normalizeUrl = (url) => String(url || '').trim().replace(/\/+$/, '');

function isDeizaHost(url) {
  try {
    const host = new URL(normalizeUrl(url)).hostname.toLowerCase();
    return host === 'deiza.org' || host.endsWith('.deiza.org');
  } catch {
    return false;
  }
}

function normalizeMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  return MODES.includes(m) ? m : DEFAULT_MODE;
}

const normalizeEffort = (effort) => (effort === 'max' ? 'ultra' : EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT);   // «max» was the name of Ultra in 3.0.0

/** What the user typed → the model id. Anything that is not Sū-27 throws RETIRED_MESSAGE. */
function normalizeModel(value, isCustom = false) {
  const s = String(value || '').trim();
  if (isCustom) return s || 'default';
  const id = s.toLowerCase();
  if (MODEL_INFO[id]) return id;
  if (MODEL_ALIASES[id]) return MODEL_ALIASES[id];
  throw new Error(RETIRED_MESSAGE);
}

function readConfigFile() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')) || {}; } catch { return {}; }
}

function loadConfig() {
  ensureDirs();
  const file = readConfigFile();
  const accountBase = normalizeUrl(process.env.DEIZA_API_URL || DEFAULT_DEIZA_API);
  const endpoint = IS_CLOSED ? '' : normalizeUrl(process.env.DEIZA_ENDPOINT || file.endpoint || '');
  const apiBase = endpoint && !isDeizaHost(endpoint) ? endpoint : accountBase;
  const isCustomEndpoint = apiBase !== accountBase;
  const customModel = String(process.env.DEIZA_MODEL || file.endpointModel || '').trim() || 'default';
  return {
    ...file,
    accountBase,
    apiBase,
    endpoint: isCustomEndpoint ? apiBase : '',
    isCustomEndpoint,
    apiKey: String(process.env.DEIZA_API_KEY || file.apiKey || '').trim(),
    // the saved model of earlier versions is ignored: there is only one now
    model: isCustomEndpoint ? customModel : DEFAULT_MODEL,
    effort: normalizeEffort(process.env.DEIZA_EFFORT || file.effort),
    email: file.email || '',
    name: file.name || '',
    plan: file.plan || '',
    endpointKey: String(process.env.DEIZA_ENDPOINT_KEY || file.endpointKey || '').trim(),
    endpointModel: file.endpointModel || '',
    defaultMode: normalizeMode(file.defaultMode),
  };
}

function saveConfig(cfg) {
  ensureDirs();
  // Derived values and one-run flags are never written down.
  const { accountBase, isCustomEndpoint, apiBase, mode, usage, gasEffort, toolMode, model, ...rest } = cfg || {};
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...rest, endpoint: (cfg && cfg.endpoint) || '' }, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* Windows */ }
}

module.exports = {
  VERSION, FLAVOR, IS_CLOSED, DEIZA_DIR, CONFIG_FILE, SESSIONS_DIR, DEFAULT_DEIZA_API,
  DEFAULT_MODEL, MODEL_INFO, MODEL_ALIASES, RETIRED_MESSAGE, isRetiredModel, normalizeModel, contextLimit,
  EFFORTS, EFFORT_NAMES, DEFAULT_EFFORT, normalizeEffort,
  MODES, DEFAULT_MODE, normalizeMode,
  loadConfig, saveConfig, isDeizaHost, normalizeUrl,
};
