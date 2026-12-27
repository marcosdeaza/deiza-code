process.env.DEIZA_RETRY_SCALE = '0.01';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mockServer } = require('./mock');
const { createEngine } = require('../src/engine');

const project = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deiza-engine-'))); process.chdir(d); return d; };
async function play(script, msg = {}, opts = {}) {
  const server = await mockServer(script);
  const events = [];
  const engine = createEngine({ post: (ev) => { events.push(ev); opts.onEvent?.(ev, engine); }, ...opts.engine });
  const result = await engine.run({ turnId: 't1', input: 'haz algo', auth: { origin: server.url, apiKey: 'dz_test' }, ...msg });
  await server.close();
  return { events, result, requests: server.requests, engine, of: (t) => events.filter(e => e.t === t), end: events.at(-1) };
}

test('un saludo se contesta con una sola llamada y sin herramientas', async () => {
  project();
  const r = await play([{ content: '¡Hola! ¿Qué tal?' }], { input: 'hola' });
  assert.equal(r.requests.length, 1);
  assert.equal(r.of('text').map(e => e.delta).join(''), '¡Hola! ¿Qué tal?');
  assert.equal(r.end.stopReason, 'done');
  assert.equal(r.requests[0].body.model, 'deiza-su-27');
});

test('en la carpeta personal no se escanea el disco ni se pide carpeta', async () => {
  process.chdir(os.homedir());
  const r = await play([{ content: 'Hola.' }], { input: 'hola' });
  const sys = r.requests[0].body.messages[0].content;
  assert.match(sys, /the whole computer/);
  assert.match(sys, /Never ask them to choose or open one/);
  assert.doesNotMatch(sys, /Files \(partial\)/);
});

test('escribe, edita y deja con qué deshacer', async () => {
  const dir = project();
  fs.writeFileSync('a.txt', 'uno\ndos\n');
  const r = await play([
    { tools: [['edit_file', { path: 'a.txt', old_string: 'dos', new_string: 'precio $& $1' }], ['write_file', { path: 'src/b.js', content: 'let b = 1;\n' }]] },
    { content: 'Hecho.' },
  ]);
  assert.equal(fs.readFileSync('a.txt', 'utf8'), 'uno\nprecio $& $1\n');
  const files = r.of('snapshot')[0].files;
  assert.deepEqual(files.map(f => [path.relative(dir, f.path), f.existed]), [['a.txt', true], [path.join('src', 'b.js'), false]]);
  assert.equal(files[0].content, 'uno\ndos\n');
  assert.equal(r.end.revertible, true);
  assert.equal(r.of('tool_end')[0].detail.diff.added, 1);
  assert.equal(r.requests.length, 2, 'sin llamada extra de revisión cuando todo ha ido bien');
});

test('las lecturas de una misma respuesta van en paralelo y sus resultados en orden', async () => {
  project();
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(`${n}.txt`, n);
  const r = await play([{ tools: ['a', 'b', 'c'].map(n => ['read_file', { path: `${n}.txt` }]) }, { content: 'Listo.' }]);
  const order = r.events.filter(e => /^tool_(start|end)$/.test(e.t)).map(e => e.t);
  assert.deepEqual(order.slice(0, 3), ['tool_start', 'tool_start', 'tool_start']);
  const tools = r.requests[1].body.messages.filter(m => m.role === 'tool');
  assert.deepEqual(tools.map(t => JSON.parse(t.content).content), ['1 | a', '1 | b', '1 | c']);
});

test('set_workdir mueve la sesión y las rutas relativas', async () => {
  const dir = project();
  const r = await play([{ tools: [['set_workdir', { path: 'web', create: true }]] }, { tools: [['write_file', { path: 'index.html', content: 'x' }]] }, { content: 'Listo.' }]);
  assert.equal(r.of('cwd')[0].folder, path.join(dir, 'web'));
  assert.ok(fs.existsSync(path.join(dir, 'web/index.html')));
});

test('fuera de la carpeta, y en rutas delicadas, siempre se pide permiso', async () => {
  const dir = project();
  const out = path.join(os.tmpdir(), `deiza-fuera-${process.pid}.txt`);
  const r = await play([{ tools: [['write_file', { path: out, content: 'x' }]] }, { content: 'Vale, no lo hago.' }], {}, { onEvent: (ev, e) => ev.t === 'approval' && setImmediate(() => e.approve({ id: ev.id, approved: false })) });
  assert.equal(r.of('approval')[0].outside, true);
  assert.equal(fs.existsSync(out), false);
  const s = await play([{ tools: [['write_file', { path: path.join(dir, '.ssh/authorized_keys'), content: 'x' }]] }, { content: 'Vale.' }], {}, { onEvent: (ev, e) => ev.t === 'approval' && setImmediate(() => e.approve({ id: ev.id, approved: false })) });
  assert.equal(s.of('approval').length, 1);
});

test('modo plan: no escribe ni cuela comandos encadenados', async () => {
  project();
  const r = await play([{ tools: [['write_file', { path: 'x', content: 'x' }], ['run_command', { command: 'git status; touch colado' }], ['run_command', { command: 'ls > colado' }], ['run_command', { command: 'ls' }]] }, { content: 'Este es el plan.' }], { mode: 'plan' });
  assert.deepEqual(fs.readdirSync('.'), []);
  assert.deepEqual(r.of('tool_end').map(e => e.status), ['skipped', 'skipped', 'skipped', 'ok']);
});

test('modo supervisado: pide permiso, enseña el cambio y «aplicar todo» vale para el resto', async () => {
  project();
  const r = await play([{ tools: [['write_file', { path: 'a', content: '1' }], ['write_file', { path: 'b', content: '2' }]] }, { content: 'Hecho.' }], { mode: 'copilot' }, { onEvent: (ev, e) => ev.t === 'approval' && setImmediate(() => e.approve({ id: ev.id, approved: true, always: true })) });
  assert.equal(r.of('approval').length, 1);
  assert.equal(r.of('approval')[0].diff.added, 1);
  assert.ok(fs.existsSync('b'));
});

test('una respuesta cortada no ejecuta nada y se retoma', async () => {
  project();
  const r = await play([{ tools: [['write_file', { path: 'a', content: '1' }]], cut: true }, { content: 'Ya está.' }], { input: 'cuéntame algo' });
  assert.equal(fs.existsSync('a'), false);
  assert.equal(r.end.stopReason, 'done');
});

test('un modelo retirado y una versión vieja se explican, no se reintentan', async () => {
  project();
  const r = await play([{ status: 404, body: { error: { code: 'model_retired', message: 'Este modelo ya no está disponible.' } } }]);
  assert.deepEqual([r.of('error')[0].code, r.of('error')[0].message, r.requests.length], ['retired', 'Este modelo ya no está disponible.', 1]);
  const u = await play([{ status: 426, body: { error: { code: 'update_required', message: 'Actualiza Deiza.' } } }]);
  assert.equal(u.of('error')[0].code, 'update');
});

test('subagente: tiene herramientas de lectura, no puede escribir y devuelve su informe', async () => {
  project();
  fs.writeFileSync('dato.txt', '42');
  const r = await play([
    { tools: [['invoke_subagent', { task: 'Lee dato.txt', role: 'Explorador' }]] },
    (b) => { assert.ok(b.tools.some(t => t.function.name === 'read_file')); assert.ok(!b.tools.some(t => ['write_file', 'invoke_subagent'].includes(t.function.name))); return { tools: [['read_file', { path: 'dato.txt' }], ['run_command', { command: 'touch no' }]] }; },
    { content: 'El dato es 42.' },
    { content: 'Es 42.' },
  ]);
  assert.equal(r.of('tool_end')[0].detail.report, 'El dato es 42.');
  assert.equal(fs.existsSync('no'), false);
});

test('las skills se anuncian, se cargan bajo demanda y se invocan con /nombre', async () => {
  const dir = project();
  fs.mkdirSync(path.join(dir, '.deiza/skills/saludo'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.deiza/skills/saludo/SKILL.md'), '---\nname: saludo\ndescription: Saludar bien\n---\nDi buenas.');
  const r = await play([{ tools: [['use_skill', { name: 'saludo' }]] }, { content: 'Buenas.' }]);
  assert.match(r.requests[0].body.messages[0].content, /- saludo: Saludar bien/);
  assert.match(r.requests[1].body.messages.at(-1).content || r.requests[1].body.messages.at(-2).content, /Di buenas|Acciones/);
  const s = await play([{ content: 'ok' }], { input: '/saludo a Marcos' });
  assert.match(s.requests[0].body.messages.at(-1).content, /^a Marcos[\s\S]*Di buenas\./);
});

test('detener corta la petición y el comando en marcha', async () => {
  project();
  const t0 = Date.now();
  const r = await play([{ tools: [['run_command', { command: 'sleep 30' }]] }], {}, { onEvent: (ev, e) => ev.t === 'tool_start' && setTimeout(() => e.abort(), 200) });
  assert.equal(r.end.stopReason, 'aborted');
  assert.ok(Date.now() - t0 < 6000);
});

test('un mensaje escrito mientras trabaja se lee en el siguiente paso', async () => {
  project();
  const r = await play([{ tools: [['run_command', { command: 'echo hola' }]] }, { content: 'Hecho, en azul.' }], {}, { onEvent: (ev, e) => ev.t === 'tool_start' && e.steer({ id: 's1', text: 'que sea azul' }) });
  assert.deepEqual(r.of('steer_read')[0].ids, ['s1']);
  assert.match(JSON.stringify(r.requests[1].body.messages), /que sea azul/);
});

test('repetir la misma acción se corta', async () => {
  project();
  fs.writeFileSync('a', '1');
  const r = await play(Array.from({ length: 12 }, () => ({ tools: [['read_file', { path: 'a' }]] })));
  assert.equal(r.end.stopReason, 'stuck');
  assert.ok(r.requests.length <= 7);
});

test('compacta con un resumen del modelo y conserva lo reciente', async () => {
  project();
  const server = await mockServer([{ content: `Objetivo: una web de gatos. ${'Detalle importante. '.repeat(20)}` }]);
  const engine = createEngine({ post: () => {} });
  const messages = [{ role: 'system', content: 's' }];
  for (let i = 0; i < 20; i++) messages.push({ role: 'user', content: `pregunta ${i}` }, { role: 'assistant', content: `respuesta ${i}` });
  const r = await engine.compact({ origin: server.url, apiKey: 'k' }, messages);
  await server.close();
  assert.equal(r.compacted, true);
  assert.match(messages[1].content, /web de gatos/);
  assert.equal(messages.at(-1).content, 'respuesta 19');
  assert.ok(messages.length < 12);
});

test('puede encargar trabajo a otro equipo del usuario, y solo si hay alguno', async () => {
  project();
  const asked = [];
  const engine = { delegate: async (a) => { asked.push(a); return { report: 'nginx está bien' }; } };
  const r = await play([{ tools: [['work_on_device', { device: 'vps', task: 'mira nginx' }]] }, { content: 'Todo bien allí.' }], { devices: [{ name: 'vps', platform: 'linux' }] }, { engine });
  assert.deepEqual(asked, [{ device: 'vps', task: 'mira nginx' }]);
  assert.equal(r.of('tool_end')[0].detail.report, 'nginx está bien');
  const none = await play([{ content: 'ok' }], {}, { engine });
  assert.ok(!none.requests[0].body.tools.some(t => t.function.name === 'work_on_device'));
});

const review = (status, next_action = '') => ({ tools: [['task_completion_review', { status, rationale: 'porque sí', next_action }]] });

test('infinito: repasa siempre lo hecho y sigue hasta que de verdad está', async () => {
  const dir = project();
  const r = await play([
    { tools: [['write_file', { path: 'a.txt', content: 'uno' }]] }, { content: 'Hecho.' }, review('continue', 'Falta b.txt'),
    { tools: [['write_file', { path: 'b.txt', content: 'dos' }]] }, { content: 'Ahora sí.' }, review('completed'),
  ], { input: 'crea a.txt y b.txt', effort: 'infinite' });
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
  assert.equal(r.end.stopReason, 'done');
  assert.equal(r.requests.length, 6);
  assert.equal(r.requests[0].body.reasoning_effort, 'high');
  assert.match(r.requests[0].body.messages[0].content, /Effort: INFINITE/);
});

test('infinito: un saludo no se repasa', async () => {
  project();
  const r = await play([{ content: '¡Hola!' }], { input: 'hola', effort: 'infinite' });
  assert.equal(r.requests.length, 1);
});

test('infinito: aguanta un corte largo; los demás niveles se rinden y lo cuentan', async () => {
  const down = Array.from({ length: 15 }, () => ({ status: 503, body: { error: { message: 'upstream' } } }));
  project();
  const r = await play([...down, { content: 'Ya he vuelto.' }], { input: 'hola', effort: 'infinite' });
  assert.equal(r.end.stopReason, 'done');
  const s = await play([...down, { content: 'Ya he vuelto.' }], { input: 'hola', effort: 'ultra' });
  assert.equal(s.end.stopReason, 'error');
});

test('«max», el nombre antiguo, es Ultra', async () => {
  project();
  const r = await play([{ content: 'Hola.' }], { input: 'hola', effort: 'max' });
  assert.match(r.requests[0].body.messages[0].content, /Effort: ULTRA/);
});

test('el historial llega al modelo tal cual: nada inventado después de una herramienta, y con su razonamiento', async () => {
  project();
  const r = await play([{ reasoning: 'miro la carpeta', tools: [['list_dir', {}]] }, { content: 'Listo.' }]);
  const sent = r.requests[1].body.messages;
  assert.equal(sent.at(-1).role, 'tool');
  assert.equal(sent.at(-2).reasoning_content, 'miro la carpeta');
  assert.ok(!sent.some(m => /interrumpidas/.test(m.content || '')));
});

test('las marcas internas del modelo ni se ven ni se guardan: se vuelve a pedir', async () => {
  project();
  const r = await play([{ content: 'Ahora las pruebas.</think></think>\n<parameter name="command">npm test</parameter>' }, { content: 'Usa la etiqueta `<think>` así:\n```\n<think>hola</think>\n```\ny 3 < 5.' }], { input: 'hola' });
  const text = r.of('text').map(e => e.delta).join('');
  assert.doesNotMatch(text, /<\/think><\/think>|<parameter/);
  assert.match(text, /`<think>` así/);
  assert.match(text, /3 < 5\.$/);
  assert.equal(r.requests.length, 2);
  assert.equal(r.end.stopReason, 'done');
});

test('una sesión estropeada por la 3.0.1 se limpia al seguir', async () => {
  project();
  const messages = [{ role: 'system', content: 'x' }, { role: 'user', content: 'a' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '[]' }, { role: 'assistant', content: 'Acciones finalizadas o interrumpidas.' }, { role: 'assistant', content: 'Hecho.</tool_call></think></think>' }];
  const r = await play([{ content: 'Sigo.' }], { input: 'sigue', messages });
  const sent = JSON.stringify(r.requests[0].body.messages);
  assert.doesNotMatch(sent, /interrumpidas|<\/think>/);
  assert.match(sent, /Hecho\./);
});
