process.env.DEIZA_RETRY_SCALE = '0.01';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { mockServer } = require('./mock');
const { normalizeModel, RETIRED_MESSAGE } = require('../src/config');
const { Tools, applyEdit, globRegex } = require('../src/tools');
const { createMarkdown, wrap, width, truncate } = require('../src/ui');
const { loadSkills } = require('../src/skills');

const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `deiza-${name}-`)));
const bundle = path.join(tmp('bundle'), 'deiza-code.js');
const run = (args, opts = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [bundle, ...args], { ...opts, env: { ...process.env, DEIZA_NO_UPDATE: '1', ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; });
  c.stdin.end(opts.input || '');
  c.on('close', code => resolve({ code, out, err }));
});
test.before(() => { const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/bundle.js'), '--flavor', 'closed', '--out', bundle], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); });

test('solo existe Sū-27: cualquier otro nombre dice que ya no está disponible', () => {
  for (const ok of ['su-27', 'Sū-27', 'deiza-su-27', 'sukhoi', '']) assert.equal(normalizeModel(ok), 'deiza-su-27');
  for (const old of ['liquid', 'deiza-solid-5.5', 'gas', 'plasma', 'lyra', 'gpt-4']) assert.throws(() => normalizeModel(old), new Error(RETIRED_MESSAGE));
});

test('una configuración antigua pasa sola a Sū-27', async () => {
  const home = tmp('home');
  fs.mkdirSync(path.join(home, '.deiza'));
  fs.writeFileSync(path.join(home, '.deiza/config.json'), JSON.stringify({ apiKey: 'dz_x', model: 'deiza-solid', gasEffort: 'high' }));
  const server = await mockServer([{ content: 'Hola desde Sū.' }]);
  const r = await run(['-p', 'hola'], { cwd: home, env: { HOME: home, DEIZA_API_URL: server.url } });
  await server.close();
  assert.deepEqual([r.code, r.out.trim(), server.requests[0].body.model], [0, 'Hola desde Sū.', 'deiza-su-27']);
  const old = await run(['--solid'], { env: { HOME: home } });
  assert.equal(old.code, 1);
  assert.match(old.err, /ya no está disponible/);
});

test('-p en una tubería: lee la entrada, separa pasos de respuesta y --json da un evento por línea', async () => {
  const home = tmp('home');
  const env = { HOME: home, DEIZA_API_KEY: 'dz_x' };
  let server = await mockServer([{ tools: [['run_command', { command: 'echo uno' }]] }, { content: 'Listo.' }]);
  const r = await run(['-p', 'mira'], { cwd: home, input: 'texto de la tubería', env: { ...env, DEIZA_API_URL: server.url } });
  await server.close();
  assert.equal(r.out.trim(), 'Listo.');
  assert.match(r.err, /Terminal echo uno/);
  assert.match(server.requests[0].body.messages.at(-1).content, /mira\n\ntexto de la tubería/);
  server = await mockServer([{ content: 'Sí.' }]);
  const j = await run(['-p', 'mira', '--json'], { cwd: home, env: { ...env, DEIZA_API_URL: server.url } });
  await server.close();
  const events = j.out.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events.at(-1).t, 'turn_end');
});

test('la actualización es obligatoria, se comprueba con su sha256 y nunca deja el archivo a medias', async () => {
  const dir = tmp('update');
  const file = path.join(dir, 'deiza-code');
  const next = '#!/usr/bin/env node\n/* DEIZA CODE BUNDLE 9.0.0 */\nconsole.log("nueva", process.argv.slice(2).join(" "));\n';
  let sha256 = crypto.createHash('sha256').update(next).digest('hex');
  const server = http.createServer((q, r) => r.end(q.url.includes('version.json') ? JSON.stringify({ version: '9.0.0', min_version: '9.0.0', sha256 }) : next));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const env = { ...process.env, DEIZA_UPDATE_BASE: `http://127.0.0.1:${server.address().port}`, HOME: dir };
  delete env.DEIZA_NO_UPDATE;
  const go = () => new Promise((resolve) => { const c = spawn(process.execPath, [file, 'hola'], { env }); let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; }); c.stdin.end(); c.on('close', code => resolve({ code, out })); });
  fs.copyFileSync(bundle, file);
  const good = sha256;
  sha256 = 'f'.repeat(64);
  const bad = await go();
  assert.equal(bad.code, 1);
  assert.match(bad.out, /no coincide[\s\S]*hay que actualizarla/);
  assert.ok(fs.readFileSync(file).equals(fs.readFileSync(bundle)));
  sha256 = good;
  const ok = await go();
  server.close();
  assert.match(ok.out, /Actualizando Deiza Code a la 9\.0\.0[\s\S]*nueva hola/);
  assert.deepEqual(fs.readdirSync(dir).filter(n => n !== '.deiza'), ['deiza-code']);
});

test('editar: exacto, con saltos de Windows, tolerante con espacios finales y claro cuando no encuentra', () => {
  assert.equal(applyEdit('a\r\nb\r\n', 'a\nb', 'x\ny').content, 'x\r\ny\r\n');
  assert.equal(applyEdit('uno  \ndos\ntres', 'uno\ndos', 'x').content, 'x\ntres');
  assert.match(applyEdit('a a', 'a', 'b').error, /2 veces/);
  assert.equal(applyEdit('a a', 'a', '$&$&', true).content, '$&$& $&$&');
  assert.match(applyEdit('a', 'z', 'b').error, /No se encontró/);
});

test('buscar archivos y texto, leer por tramos', async () => {
  const dir = tmp('buscar');
  process.chdir(dir);
  fs.mkdirSync('src/ui', { recursive: true }); fs.mkdirSync('node_modules/x', { recursive: true });
  fs.writeFileSync('src/ui/Boton.tsx', 'export const Boton = 1;\n'); fs.writeFileSync('node_modules/x/Boton.tsx', 'no');
  assert.deepEqual((await Tools.find_files({ pattern: 'boton' })).files, [path.join('src', 'ui', 'Boton.tsx')]);
  assert.equal((await Tools.find_files({ pattern: 'src/**/*.{ts,tsx}' })).total, 1);
  assert.equal((await Tools.search_files({ query: 'BOTON', file_glob: '*.tsx' })).matches[0].line, 1);
  assert.ok(globRegex('**/*.js').test('a.js') && !globRegex('*.js').test('b/a.js'));
  fs.writeFileSync('largo.txt', Array.from({ length: 5000 }, (_, i) => `l${i + 1}`).join('\n'));
  const r = await Tools.read_file({ path: 'largo.txt' });
  assert.deepEqual([r.showing_range, r.total_lines], [[1, 2000], 5000]);
  assert.match(r.note, /2001/);
});

test('procesos en segundo plano: arrancar, leer lo nuevo y parar', async () => {
  const { startBackground } = require('../src/tools');
  const j = await startBackground('echo listo; sleep 60', process.cwd());
  assert.equal(j.running, true);
  assert.match(j.output, /listo/);
  assert.equal((await Tools.command_output({ id: j.id })).output, '(sin salida nueva)');
  assert.equal((await Tools.command_stop({ id: j.id })).status, 'stopped');
});

test('CSV exportado: comillas, y sin fórmulas que se ejecuten al abrirlo', async () => {
  const dir = tmp('csv');
  process.chdir(dir);
  const renderPage = async () => ({ url: 'https://x.es', title: 't', matched: 2, records: [{ n: '=HYPERLINK("x")', p: '-5,20' }, { n: 'a, "b"', p: '1' }] });
  await Tools.scrape_page({ url: 'https://x.es', rows: '.r', fields: { n: 'a', p: 'b' }, save_to: 'd.csv' }, { renderPage });
  assert.equal(fs.readFileSync('d.csv', 'utf8'), '﻿n,p\n"\'=HYPERLINK(""x"")","-5,20"\n"a, ""b""",1\n');
});

test('terminal: anchos, cortes y Markdown a trozos', () => {
  assert.equal(width('Sū 日本 \x1b[31mx\x1b[0m'), 9);
  assert.ok(width(truncate('una frase bastante larga', 10)) <= 10);
  assert.ok(wrap('palabra '.repeat(30), 40).every(l => width(l) <= 40));
  const lines = [];
  const md = createMarkdown(l => lines.push(l), () => 60);
  for (const c of '# Tít\n- a\n| x | y |\n|---|---|\n| 1 | 2 |\n```js\nlet a\n```\nfin') md.push(c);
  md.end();
  const plain = lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(plain, /^Tít\n• a\nx +│ y\s*\n─+┼─+\n1 +│ 2\s*\n╭ js\n│ let a\n╰\nfin$/);
});

test('las skills incluidas están completas', () => {
  const all = loadSkills();
  for (const id of ['navegador', 'scrape', 'probar-web', 'diseno-web', 'depurar', 'revisar', 'commit', 'servidor']) assert.ok(all.get(id) && all.get(id).instructions.length > 200, id);
});
