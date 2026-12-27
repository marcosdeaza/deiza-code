/**
 * DEIZA CODE — The driving side of the link: used by Deiza for desktop to work on other machines.
 * createRemote({ base, headers, store, onEvent, onDevices })
 *   store.get() / store.set(obj)  → { client, links: { [deviceId]: secret } }, kept encrypted by the app
 */
const crypto = require('crypto');
const { newSecret, linkKeys, seal, open, request, createOutbox, poll } = require('./link');

function createRemote({ base, headers, store, onEvent = () => {}, onDevices = () => {} }) {
  const state = store.get() || {};
  if (!state.client) { state.client = `app_${crypto.randomBytes(9).toString('base64url')}`; store.set(state); }
  state.links = state.links || {};
  const channels = new Map();     // deviceId -> { keys, boot, seq, ready, outbox, info }
  const calls = new Map();        // rid -> { resolve, reject, timer }
  let devices = [];
  let stop = null;

  const call = (method, pathname, opts = {}) => request(base, method, pathname, { ...opts, headers: { ...headers(), ...(opts.headers || {}) } });

  function channel(id) {
    let c = channels.get(id);
    if (c) return c;
    if (!state.links[id]) throw Object.assign(new Error('Este equipo se enlazó desde otro ordenador. Para usarlo también aquí, genera un enlace nuevo y ejecútalo en él.'), { code: 'no_key' });
    c = { keys: linkKeys(state.links[id]), boot: '', seq: 0, waiting: null, info: null };
    c.fail = null;
    c.outbox = createOutbox((batch) => call('POST', `/devices/${id}/messages`, { body: { items: batch.map(b => ({ env: b.env })) }, timeout: 60000 }), { onError: (err) => c.fail && c.fail(err) });
    channels.set(id, c);
    return c;
  }
  const raw = (c, value) => c.outbox.push({ env: seal(c.keys.toDevice, c.keys.id, { ...value, client: state.client }) });

  /** The device proves it has the key and says which run of the agent this is. */
  function hello(id, force) {
    const c = channel(id);
    if (c.boot && !force) return Promise.resolve(c);
    if (c.waiting) return c.waiting;
    c.nonce = crypto.randomBytes(9).toString('base64url');
    c.waiting = new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(new Error('Ese equipo no responde. Comprueba que está encendido y con conexión.')), 15000);
      function done(err) { clearTimeout(timer); c.waiting = null; c.greeted = null; c.fail = null; if (err) reject(err); else resolve(c); }
      c.greeted = done;
      c.fail = done;
      raw(c, { k: 'hello', nonce: c.nonce });
    });
    return c.waiting;
  }
  async function post(id, value) {
    start();
    const c = await hello(id);
    c.seq = Math.max(c.seq + 1, Date.now());      // keeps growing across restarts of the app
    raw(c, { ...value, boot: c.boot, seq: c.seq });
    return c;
  }
  async function rpc(id, method, args, retry = true) {
    const rid = crypto.randomBytes(9).toString('base64url');
    const answer = new Promise((resolve, reject) => calls.set(rid, { resolve, reject, timer: setTimeout(() => { calls.delete(rid); reject(new Error('Ese equipo no responde.')); }, 25000) }));
    answer.catch(() => {});
    await post(id, { k: 'rpc', rid, method, args });
    const r = await answer;
    if (r === 'reboot' && retry) { await hello(id, true); return rpc(id, method, args, false); }
    return r;
  }

  function receive(item) {
    const c = channels.get(item.device) || (state.links[item.device] ? channel(item.device) : null);
    if (!c || !item.env || item.env.k !== c.keys.id) return;
    let m;
    try { m = open(c.keys.toApp, item.env); } catch { return; }
    if (m.k === 'hello') { if (m.nonce !== c.nonce) return; c.boot = m.boot; c.info = m.info; c.running = m.running || []; c.greeted?.(); return; }
    if (m.k === 'reboot') { c.boot = ''; const w = m.rid && calls.get(m.rid); if (w) { calls.delete(m.rid); clearTimeout(w.timer); w.resolve('reboot'); } else onEvent(item.device, m); return; }
    if (m.k === 'rpc') { const w = calls.get(m.rid); if (w) { calls.delete(m.rid); clearTimeout(w.timer); w.resolve(m.result); } return; }
    onEvent(item.device, m);
  }

  function start() {
    if (stop) return;
    stop = new AbortController();
    const mine = stop;
    poll(() => call('GET', `/inbox?client=${state.client}&wait=50`, { timeout: 70000, signal: mine.signal }), items => items.forEach(receive), { signal: mine.signal })
      .catch(() => {}).finally(() => { if (stop === mine) stop = null; });
  }

  return {
    start,
    async devices() {
      const r = await call('GET', '/devices');
      devices = (r.devices || []).map(d => ({ ...d, linked: Boolean(state.links[d.id]) }));
      for (const id of Object.keys(state.links)) if (!devices.some(d => d.id === id)) { delete state.links[id]; channels.delete(id); store.set(state); }
      onDevices(devices);
      return devices;
    },
    known: () => devices,
    /** A link to run on the other machine. `check()` says whether it was used. */
    async pair() {
      const secret = newSecret();
      const { code, expires_in } = await call('POST', '/pair');
      return {
        link: `${code}.${secret}`, expires: Date.now() + expires_in * 1000,
        async check() {
          const r = await call('GET', `/pair/${code}`);
          if (r.device) { state.links[r.device.id] = secret; channels.delete(r.device.id); store.set(state); }
          return r.device;
        },
        cancel: () => call('DELETE', `/pair/${code}`).catch(() => {}),
      };
    },
    rename: (id, name) => call('PATCH', `/devices/${id}`, { body: { name } }),
    async remove(id) { await call('DELETE', `/devices/${id}`); delete state.links[id]; channels.delete(id); store.set(state); },
    rpc,
    run: (id, { sid, folder, msg, files }) => post(id, { k: 'run', sid, folder, msg, files }),
    post: (id, sid, msg) => post(id, { k: 'post', sid, msg }),
    sync: (id, sid, after) => post(id, { k: 'sync', sid, after }),
    hello: (id) => hello(id, true),
    close() { stop?.abort(); stop = null; },
  };
}

module.exports = { createRemote };
