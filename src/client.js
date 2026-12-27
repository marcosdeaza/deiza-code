/**
 * DEIZA CODE — Streaming client: deiza.org or any OpenAI-compatible server.
 * auth = { origin, token | apiKey, client, version }  or  { endpoint, apiKey, model }.
 */
const http = require('http');
const https = require('https');
const { StringDecoder } = require('string_decoder');
const { DEFAULT_MODEL, VERSION, RETIRED_MESSAGE } = require('./config');
const { leakAt } = require('./history');

const FATAL = new Set(['ABORTED', 'AUTH_EXPIRED', 'PLAN_REQUIRED', 'USAGE_LIMIT', 'MODEL_RETIRED', 'UPDATE_REQUIRED']);
const API_EFFORT = { low: 'low', medium: 'medium', high: 'high', ultra: 'high', infinite: 'high' };

function completionsUrl(auth) {
  if (!auth.endpoint) return `${String(auth.origin || 'https://deiza.org').replace(/\/+$/, '')}/api/code/chat/completions`;
  const base = String(auth.endpoint).replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return base;
  return /\/v\d+$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

/** `: deiza-usage {...}` comment lines carry the live quota state. */
function parseQuota(line) {
  const m = /^:\s*deiza-usage\s+(\{.*\})\s*$/.exec(line);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function apiError(status, body) {
  let parsed = {};
  try { parsed = JSON.parse(body) || {}; } catch { /* not JSON */ }
  const e = parsed.error;
  const code = String((e && typeof e === 'object' && (e.code || e.type)) || (typeof e === 'string' ? e : '') || '');
  const message = String((e && typeof e === 'object' && e.message) || parsed.message || (typeof e === 'string' ? e : '') || '');
  const make = (name, detail) => Object.assign(new Error(name), { status, detail: detail || '' });
  if (code === 'model_retired') return make('MODEL_RETIRED', message || RETIRED_MESSAGE);
  if (status === 426 || code === 'update_required') return make('UPDATE_REQUIRED', message);
  if (code === 'plan_required' || message === 'plan_required') return make('PLAN_REQUIRED');
  if (code === 'usage_limit' || code === 'model_sublimit') return make('USAGE_LIMIT', parsed.message || message);
  if (status === 401) return make('AUTH_EXPIRED');
  return make(`Error del motor (${status})${message ? `: ${message.slice(0, 300)}` : ''}`);
}

function streamCompletion(auth, { effort, messages, tools, toolChoice = 'auto', onChunk, onReasoning, onToolProgress, onQuota, maxTokens = 32768, temperature = 0.2, signal }) {
  return new Promise((resolve, reject) => {
    const custom = Boolean(auth.endpoint);
    const url = new URL(completionsUrl(auth));
    const body = { model: custom ? auth.model || 'default' : DEFAULT_MODEL, messages, stream: true, temperature, max_tokens: maxTokens, stream_options: { include_usage: true } };
    if (!custom && API_EFFORT[effort]) body.reasoning_effort = API_EFFORT[effort];
    if (tools && tools.length) { body.tools = tools; body.tool_choice = toolChoice; }
    const payload = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'Content-Length': Buffer.byteLength(payload), 'User-Agent': `${auth.client || 'deiza-code'}/${auth.version || VERSION}` };
    if (auth.token) headers['X-Auth-Token'] = auth.token;
    if (auth.apiKey) { headers.Authorization = `Bearer ${auth.apiKey}`; if (!custom) headers['X-Api-Key'] = auth.apiKey; }
    if (!custom) headers['X-Deiza-Client'] = auth.client === 'deiza-desktop' ? 'desktop' : 'cli';

    let settled = false;
    let req = null;
    let partial = () => null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) { const p = err.leaked ? null : partial(); if (p) err.partial = p; reject(err); } else resolve(value);
    };
    function onAbort() { req?.destroy(); finish(new Error('ABORTED')); }
    if (signal?.aborted) return finish(new Error('ABORTED'));

    req = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', timeout: 300000, headers }, (res) => {
      if (res.statusCode >= 400) {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (raw.length < 20000) raw += c; });
        res.on('end', () => finish(apiError(res.statusCode, raw)));
        return;
      }
      if (onQuota && String(res.headers['x-deiza-usage-state'] || '') === 'grace') onQuota({ state: 'grace' });
      const decoder = new StringDecoder('utf8');
      const calls = new Map();
      let buffer = '', text = '', shown = 0, reasoning = '', finishReason = null, usage = null;
      const list = () => [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c], i) => ({ id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, arguments: c.arguments }));
      partial = () => (text || calls.size ? { text, usage, finishReason: 'incomplete', toolCalls: list() } : null);
      // Control marks of the model that slip into its text are neither shown nor stored: the answer is asked for again.
      const show = (end) => {
        const cut = leakAt(text);
        if (cut >= 0) throw Object.assign(new Error('LEAKED_MARKUP'), { leaked: true, retryable: true });
        const open = text.lastIndexOf('<');
        const safe = !end && open >= shown && text.length - open < 48 && !/[>\n]/.test(text.slice(open)) ? open : text.length;
        if (safe > shown) { onChunk?.(text.slice(shown, safe)); shown = safe; }
      };
      const handle = (data) => {
        if (data === '[DONE]') return;
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (msg.error) {
          const d = msg.error;
          throw Object.assign(new Error(typeof d === 'string' ? d : d.message || 'Error del modelo'), { retryable: ['server_error', 'upstream_error'].includes(d.type), nonRetryable: d.non_retryable === true });
        }
        if (msg.usage) usage = msg.usage;
        const choice = msg.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta || choice.message || {};
        const thought = delta.reasoning ?? delta.reasoning_content ?? '';
        if (thought) { reasoning += thought; onReasoning?.(thought); }
        if (delta.content) { text += delta.content; show(false); }
        for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
          const idx = Number.isInteger(tc.index) ? tc.index : calls.size;
          let cur = calls.get(idx);
          if (!cur) calls.set(idx, cur = { id: '', name: '', arguments: '' });
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') cur.arguments += tc.function.arguments;
          onToolProgress?.({ index: idx, name: cur.name, args: cur.arguments });
        }
      };
      const line = (raw) => {
        const t = raw.trim();
        if (t.startsWith(':')) { const q = onQuota && parseQuota(t); if (q) onQuota(q); return; }
        if (t && !t.startsWith('event:')) handle(t.startsWith('data:') ? t.slice(5).trim() : t);
      };
      res.on('data', (chunk) => {
        if (settled) return;
        buffer += decoder.write(chunk);
        const lines = buffer.split('\n');
        buffer = lines.pop();
        try { lines.forEach(line); } catch (err) { finish(err); req.destroy(); }
      });
      res.on('end', () => {
        try { line(buffer + decoder.end()); show(true); } catch (err) { return finish(err); }
        // The end of the connection alone does not prove the model finished its answer.
        const terminal = ['stop', 'tool_calls', 'length', 'content_filter', 'function_call'].includes(finishReason);
        finish(null, { text, reasoning, toolCalls: list(), finishReason: terminal ? finishReason : 'incomplete', usage });
      });
      res.on('close', () => { if (!res.complete) finish(new Error('La conexión con el motor se cerró antes de terminar.')); });
      res.on('error', finish);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new Error('El motor no respondió a tiempo.')));
    req.on('error', (err) => finish(Object.assign(new Error(['ENOTFOUND', 'EAI_AGAIN'].includes(err.code) ? 'Sin conexión con deiza.org.'
      : ['CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED'].includes(err.code) ? 'La fecha y hora de este equipo no son correctas: ponlas en automático para conectar con deiza.org.'
        : err.message), { code: err.code })));
    req.end(payload);
  });
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('ABORTED'));
    const onAbort = () => { clearTimeout(timer); reject(new Error('ABORTED')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const RETRY_MS = [2000, 3000, 5000, 8000, 12000, 15000, 20000, 25000, 30000, 30000, 30000, 30000].map(ms => Math.round(ms * Number(process.env.DEIZA_RETRY_SCALE || 1)));
const TRANSIENT = /timeout|tiempo|cerró antes|interrumpid|aborted|reset|socket|upstream|502|503|504|conexión|no est[aá] disponible|unavailable|temporarily/i;

const isOutage = (err) => !err.nonRetryable && !FATAL.has(String(err.message || '')) && Boolean(err.retryable || err.status === 429 || err.status >= 500
  || TRANSIENT.test(String(err.message || '')) || /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/.test(String(err.code || '')));

/** Retries what is temporary. A cut answer comes back as `finishReason: 'incomplete'`, never replayed. */
async function streamWithRetry(auth, params, { onRetry, onCut } = {}) {
  for (let attempt = 0, leaks = 0; ; attempt++) {
    try { return await streamCompletion(auth, leaks ? { ...params, temperature: 0.2 + 0.25 * leaks } : params); } catch (err) {
      const msg = String(err.message || '');
      if (params.signal?.aborted || FATAL.has(msg)) throw err;
      if (err.leaked) { if (++leaks > 4) throw new Error('El modelo ha dado varias respuestas ilegibles seguidas. Vuelve a pedirlo.'); params.onLeak?.(); continue; }
      if (err.partial) { onCut?.(); return err.partial; }
      if (!isOutage(err) || attempt >= RETRY_MS.length) throw err;
      onRetry?.(attempt + 1, RETRY_MS.length);
      await pause(RETRY_MS[attempt], params.signal);
    }
  }
}

module.exports = { streamCompletion, streamWithRetry, isOutage, pause, completionsUrl, parseQuota, FATAL };
