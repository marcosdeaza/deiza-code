/**
 * DEIZA CODE — Link between the user's computers.
 *
 * deiza.org only passes sealed envelopes along: the key travels inside the pairing link, from one of the
 * user's machines to the other, and never reaches the server.
 *   link     = <code>.<secret>      code: one use, ten minutes · secret: 32 random bytes
 *   envelope = { k: key id, n: nonce, c: AES-256-GCM(gzip(JSON)) }, with a different key per direction
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const API = '/api/code/link';
const MAX_PLAIN = 40 * 1024 * 1024;

const newSecret = () => crypto.randomBytes(32).toString('base64url');
function parseLink(text) {
  const m = /([A-Z0-9]{8})\.([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(String(text || '').trim());
  return m ? { code: m[1], secret: m[2] } : null;
}

function linkKeys(secret) {
  const raw = Buffer.from(secret, 'base64url');
  if (raw.length !== 32) throw new Error('Clave de enlace no válida.');
  const derive = (info) => Buffer.from(crypto.hkdfSync('sha256', raw, 'deiza-link-v1', info, 32));
  return { id: crypto.createHash('sha256').update('deiza-link-id').update(raw).digest('hex').slice(0, 16), toDevice: derive('to-device'), toApp: derive('to-app') };
}

function seal(key, kid, value) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(kid));
  const data = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(value))), c.final(), c.getAuthTag()]);
  return { k: kid, n: nonce.toString('base64url'), c: data.toString('base64url') };
}

function open(key, env) {
  const data = Buffer.from(String(env.c || ''), 'base64url');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(env.n || ''), 'base64url'));
  d.setAAD(Buffer.from(String(env.k || '')));
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  return JSON.parse(zlib.gunzipSync(plain, { maxOutputLength: MAX_PLAIN }).toString('utf8'));
}

function request(base, method, pathname, { headers = {}, body, timeout = 20000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(API + pathname, base);
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, timeout, signal, headers: { Accept: 'application/json', 'User-Agent': 'deiza-link/1', ...headers, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* not JSON */ }
        if (res.statusCode >= 400) return reject(Object.assign(new Error(data.message || `Error ${res.statusCode}`), { status: res.statusCode, code: data.error }));
        resolve(data);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Sin respuesta de deiza.org.')));
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

const wait = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });

/** Sends in order, one request at a time, joining what piles up meanwhile. `send(items)` posts a batch. */
function createOutbox(send, { onError } = {}) {
  let queue = [];
  let busy = false;
  let idle = [];
  async function flush() {
    if (busy) return;
    busy = true;
    let delay = 500;
    while (queue.length) {
      const batch = [];
      let size = 0;
      while (queue.length && batch.length < 200) {
        const len = queue[0].env.c.length;
        if (batch.length && size + len > 4 * 1024 * 1024) break;
        size += len;
        batch.push(queue.shift());
      }
      try { await send(batch); delay = 500; } catch (err) {
        if (err.status >= 400 && err.status < 500 && err.status !== 429) { onError?.(err); continue; }
        queue = [...batch, ...queue];
        if (queue.length > 5000) queue.splice(0, queue.length - 5000);
        await wait(delay);
        delay = Math.min(15000, delay * 2);
      }
    }
    busy = false;
    idle.splice(0).forEach(r => r());
  }
  return { push(item) { queue.push(item); flush(); }, drain: () => (busy ? new Promise(r => idle.push(r)) : Promise.resolve()) };
}

/** Long polling: calls onItems with each batch until the signal aborts. */
async function poll(fetchBatch, onItems, { signal, onState } = {}) {
  let delay = 1000;
  while (!signal.aborted) {
    try {
      const r = await fetchBatch();
      delay = 1000;
      onState?.(true);
      if (r.items && r.items.length) await onItems(r.items);
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 401 || err.status === 410) { onState?.(false, err); throw err; }
      onState?.(false, err);
      await wait(delay, signal);
      delay = Math.min(30000, delay * 2);
    }
  }
}

module.exports = { newSecret, parseLink, linkKeys, seal, open, request, createOutbox, poll, API };
