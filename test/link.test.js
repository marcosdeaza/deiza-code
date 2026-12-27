process.env.DEIZA_RETRY_SCALE = '0.01';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deiza-home-')));
process.env.HOME = home;
process.env.DEIZA_HOME = path.join(home, '.deiza');
const { seal, open, linkKeys, newSecret, parseLink, request } = require('../src/link');
const { createRemote } = require('../src/remote');
const { createAgent, connect, readDevice } = require('../src/agent');

const RELAY = process.env.DEIZA_RELAY || '/srv/apps/deiza/relay/server.js';
const until = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('no llegó a tiempo'); await new Promise(r => setTimeout(r, 40)); } };

test('un sobre solo se abre con su clave, en su dirección y sin tocar', () => {
  const k = linkKeys(newSecret());
  const env = seal(k.toDevice, k.id, { hola: 'ñ' });
  assert.deepEqual(open(k.toDevice, env), { hola: 'ñ' });
  assert.throws(() => open(k.toApp, env));
  assert.throws(() => open(linkKeys(newSecret()).toDevice, env));
  assert.throws(() => open(k.toDevice, { ...env, c: `A${env.c.slice(1)}` }));
  const s = newSecret();
  assert.deepEqual(parseLink(`  curl … -- ABCD2345.${s}\n`), { code: 'ABCD2345', secret: s });
  assert.equal(parseLink('ABCD2345'), null);
});

test('de punta a punta: enlazar, trabajar, pedir permiso, perder la conexión, repetir y desenlazar', { skip: !fs.existsSync(RELAY) }, async (t) => {
  // a stand-in for deiza.org: account, keys and model
  const answers = [];
  const modelKeys = [];
  let revoked = 0;
  const backend = http.createServer((req, res) => {
    let b = '';
    req.on('data', c => { b += c; });
    req.on('end', () => {
      const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const who = req.headers['x-auth-token'] || req.headers.authorization;
      if (req.url === '/api/code/usage') return who === 'tok-a' ? json({ email: 'a@x.es', plan: 'signet' }) : who === 'tok-b' ? json({ email: 'b@x.es', plan: 'free' }) : json({}, 401);
      if (req.url === '/api/code/keys') return json({ raw_key: 'dz_equipo', key: { id: 7 } }, 201);
      if (req.url === '/api/code/keys/7') { revoked++; return json({ ok: true }); }
      if (req.url.endsWith('/chat/completions')) {
        modelKeys.push(req.headers.authorization);
        const next = answers.shift() || { content: 'Fin.' };
        res.setHeader('Content-Type', 'text/event-stream');
        const delta = next.tools ? { tool_calls: next.tools.map(([n, a], i) => ({ index: i, id: `c${Date.now()}${i}`, function: { name: n, arguments: JSON.stringify(a) } })) } : { content: next.content };
        return setTimeout(() => res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: next.tools ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`), next.delay || 0);
      }
      json({}, 404);
    });
  });
  await new Promise(r => backend.listen(0, '127.0.0.1', r));
  const backendUrl = `http://127.0.0.1:${backend.address().port}`;
  const relayPort = 20000 + Math.floor(Math.random() * 20000);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const relay = spawn(process.execPath, [RELAY], { env: { ...process.env, PORT: relayPort, BACKEND: backendUrl, DATA_DIR: data }, stdio: 'inherit' });
  // one address for both, as Caddy does
  const front = http.createServer((req, res) => {
    const port = req.url.startsWith('/api/code/link') ? relayPort : backend.address().port;
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { res.statusCode = 502; res.end(); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  await new Promise(r => front.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${front.address().port}`;
  const events = [];
  const make = (token, saved = {}) => createRemote({ base, headers: () => ({ 'X-Auth-Token': token }), store: { get: () => saved, set: (v) => Object.assign(saved, v) }, onEvent: (d, m) => events.push(m) });
  const savedA = {};
  const app = make('tok-a', savedA);
  let agent;
  t.after(async () => { app.close(); agent?.close(); relay.kill(); for (const s of [front, backend]) { s.closeAllConnections(); s.close(); } });
  await until(() => request(base, 'GET', '/health').catch(() => null));

  // pairing
  const pair = await app.pair();
  const device = await connect(`curl … | bash -s -- ${pair.link}`, { base, name: 'vps-prueba', service: false, say: () => {} });
  assert.equal(device.apiKey, 'dz_equipo');
  assert.equal((await pair.check()).name, 'vps-prueba');
  await assert.rejects(connect(pair.link, { base, service: false, say: () => {} }), /caducado o ya se usó/);
  assert.equal(fs.statSync(path.join(home, '.deiza/device.json')).mode & 0o077, 0);
  assert.ok(!fs.readFileSync(path.join(data, 'devices.json'), 'utf8').includes(device.token.split('.')[1]), 'el servidor no guarda el token');

  const worker = path.join(__dirname, 'worker-entry.js');
  const startAgent = () => { agent = createAgent(readDevice(), { workerArgs: [worker, []] }); agent.run().catch(() => {}); };
  startAgent();
  await until(async () => (await app.devices())[0].online);

  // files
  const work = path.join(home, 'web');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'hola');
  assert.equal((await app.rpc(device.id, 'read', { folder: '~/web', rel: 'a.txt' })).content, 'hola');
  assert.equal((await app.rpc(device.id, 'read', { folder: '~/web', rel: '../../etc/passwd' })).error, 'outside');

  // a turn, with an attachment
  answers.push({ tools: [['write_file', { path: 'nuevo.txt', content: 'desde lejos' }]] }, { content: 'Creado.' });
  await app.run(device.id, { sid: 'sesion1', folder: work, msg: { turnId: 'turn_1', mode: 'build', input: 'crea nuevo.txt' }, files: [{ name: '../../malo.txt', data: Buffer.from('x').toString('base64') }] });
  await until(() => events.find(e => e.ev && e.ev.t === 'turn_end'));
  assert.equal(fs.readFileSync(path.join(work, 'nuevo.txt'), 'utf8'), 'desde lejos');
  assert.equal(modelKeys[0], 'Bearer dz_equipo');
  assert.ok(!fs.existsSync(path.join(home, 'malo.txt')));
  const seqs = events.filter(e => e.k === 'ev').map(e => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));

  // approval on the other side
  events.length = 0;
  answers.push({ tools: [['run_command', { command: 'echo permitido > ok.txt' }]] }, { content: 'Hecho.' });
  await app.run(device.id, { sid: 'sesion1', folder: work, msg: { turnId: 'turn_2', mode: 'copilot', input: 'hazlo' } });
  const ap = await until(() => events.find(e => e.ev && e.ev.t === 'approval'));
  assert.ok(!fs.existsSync(path.join(work, 'ok.txt')));
  await app.post(device.id, 'sesion1', { type: 'approval', id: ap.ev.id, approved: true });
  await until(() => events.find(e => e.ev && e.ev.t === 'turn_end'));
  assert.ok(fs.existsSync(path.join(work, 'ok.txt')));

  // the app closes mid-turn, opens again and catches up
  events.length = 0;
  answers.push({ content: 'Tarda un poco.', delay: 1200 });
  await app.run(device.id, { sid: 'sesion1', folder: work, msg: { turnId: 'turn_3', input: 'x' } });
  await until(() => events.length);
  app.close();
  const again = make('tok-a', savedA);
  t.after(() => again.close());
  await new Promise(r => setTimeout(r, 1500));
  events.length = 0;
  await again.sync(device.id, 'sesion1', 0);
  await until(() => events.find(e => e.ev && e.ev.t === 'turn_end' && e.ev.turnId === 'turn_3'));
  assert.ok(events.some(e => e.ev && e.ev.t === 'text'));

  // a replayed or forged order does nothing
  const k = linkKeys(savedA.links[device.id]);
  const before = agent.sessions.get('sesion1').seq;
  const old = { k: 'run', client: savedA.client, boot: agent.boot, seq: 5, sid: 'sesion1', folder: work, msg: { turnId: 'x', input: 'mal' } };
  await request(base, 'POST', `/devices/${device.id}/messages`, { headers: { 'X-Auth-Token': 'tok-a' }, body: { items: [{ env: seal(k.toDevice, k.id, old) }, { env: seal(linkKeys(newSecret()).toDevice, k.id, { ...old, seq: Date.now() + 1e6 }) }] } });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(agent.sessions.get('sesion1').seq, before);

  // another account sees nothing
  const other = make('tok-b');
  assert.deepEqual(await other.devices(), []);
  await assert.rejects(request(base, 'POST', `/devices/${device.id}/messages`, { headers: { 'X-Auth-Token': 'tok-b' }, body: { items: [] } }), /no existe/);
  await assert.rejects(request(base, 'GET', '/devices', {}), /Inicia sesión/);

  // the agent restarts: the app finds the new one by itself
  agent.close();
  startAgent();
  await new Promise(r => setTimeout(r, 200));
  assert.equal((await again.rpc(device.id, 'info')).name, 'vps-prueba');

  // unlink
  await again.remove(device.id);
  assert.equal(revoked, 1);
  assert.deepEqual(await again.devices(), []);
});
