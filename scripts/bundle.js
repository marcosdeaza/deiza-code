/**
 * Packs the CLI into a single file, keeping each module in its own scope.
 *   node scripts/bundle.js [--flavor open|closed] [--out <file>]
 *   open   → GitHub edition: any OpenAI-compatible engine can be plugged in (default)
 *   closed → the one deiza.org installs: Sū-27 only
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const arg = (flag, fallback) => { const i = process.argv.indexOf(flag); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const FLAVOR = arg('--flavor', 'open') === 'closed' ? 'closed' : 'open';
const OUT = path.resolve(ROOT, arg('--out', 'dist/deiza-code.js'));

const modules = new Map();
function add(file) {
  const id = path.relative(ROOT, file).split(path.sep).join('/');
  if (modules.has(id)) return id;
  modules.set(id, '');
  const code = fs.readFileSync(file, 'utf8').replace(/^#!.*\n/, '')
    .replace(/require\((['"])(\.[^'"]+)\1\)/g, (_, q, rel) => `__require('${add(require.resolve(path.resolve(path.dirname(file), rel)))}')`);
  modules.set(id, code);
  return id;
}
const entry = add(path.join(ROOT, 'bin/deiza.js'));
const { VERSION } = require('../src/config');
const body = [...modules].map(([id, code]) => `__modules['${id}'] = function (module, exports, __require) {\n${code}\n};`).join('\n\n');
const out = `#!/usr/bin/env node
/* DEIZA CODE BUNDLE ${VERSION} (${FLAVOR}) · https://deiza.org/code · MIT */
'use strict';
const DEIZA_FLAVOR = '${FLAVOR}';
const __modules = Object.create(null);
const __cache = Object.create(null);
function __require(id) {
  if (__cache[id]) return __cache[id].exports;
  const module = __cache[id] = { exports: {} };
  __modules[id](module, module.exports, __require);
  return module.exports;
}

${body}

__require('${entry}');
`;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, out);
fs.chmodSync(OUT, 0o755);
const check = spawnSync(process.execPath, [OUT, '--version'], { encoding: 'utf8', env: { ...process.env, DEIZA_NO_UPDATE: '1' } });
if (check.status !== 0 || check.stdout.trim() !== `deiza-code ${VERSION}`) { console.error(`bundle roto:\n${check.stdout}${check.stderr}`); process.exit(1); }
console.log(`${path.relative(ROOT, OUT)} · ${FLAVOR} · ${modules.size} módulos · ${Math.round(out.length / 1024)} KB`);
