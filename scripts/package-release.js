/**
 * Release files for deiza.org/downloads, in dist/downloads:
 *   node scripts/package-release.js "Notas de la versión" [--min 3.0.0]
 * Clients below min_version cannot go on without updating.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { VERSION } = require('../src/config');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'dist/downloads');
const notes = process.argv[2];
if (!notes || notes.startsWith('--')) { console.error('Uso: node scripts/package-release.js "Notas de la versión" [--min x.y.z]'); process.exit(1); }
const at = process.argv.indexOf('--min');
const min = at > 0 ? process.argv[at + 1] : VERSION;

fs.rmSync(OUT, { recursive: true, force: true });
execFileSync(process.execPath, ['scripts/bundle.js', '--flavor', 'closed', '--out', 'dist/downloads/deiza-code.js'], { cwd: ROOT, stdio: 'inherit' });
const bundle = fs.readFileSync(path.join(OUT, 'deiza-code.js'));
const sha256 = crypto.createHash('sha256').update(bundle).digest('hex');
const url = 'https://deiza.org/downloads/deiza-code.js';
fs.writeFileSync(path.join(OUT, 'version.json'), `${JSON.stringify({ version: VERSION, release_date: new Date().toISOString().slice(0, 10), min_version: min, notes, sha256, bytes: bundle.length, platforms: { darwin: url, linux: url, win32: url } }, null, 2)}\n`);

const stage = path.join(ROOT, 'dist/.staging');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.writeFileSync(path.join(stage, 'deiza-code.js'), bundle, { mode: 0o755 });
fs.writeFileSync(path.join(stage, 'LEEME.txt'), 'Deiza Code. Necesita Node.js 18 o posterior.\nhttps://deiza.org/code\n');
fs.writeFileSync(path.join(stage, 'deiza'), '#!/bin/sh\nexec node "$(dirname "$0")/deiza-code.js" "$@"\n', { mode: 0o755 });
fs.writeFileSync(path.join(stage, 'deiza.cmd'), '@echo off\r\nnode "%~dp0deiza-code.js" %*\r\n');
const run = (cmd, args) => execFileSync(cmd, args, { cwd: stage, stdio: 'inherit' });
run('zip', ['-q', path.join(OUT, 'deiza-code-windows.zip'), 'deiza.cmd', 'deiza-code.js', 'LEEME.txt']);
run('zip', ['-q', path.join(OUT, 'deiza-code-darwin.zip'), 'deiza', 'deiza-code.js', 'LEEME.txt']);
run('tar', ['-czf', path.join(OUT, 'deiza-code-linux.tar.gz'), 'deiza', 'deiza-code.js', 'LEEME.txt']);
fs.rmSync(stage, { recursive: true, force: true });
console.log(`Deiza Code ${VERSION} · mínima ${min} · ${sha256.slice(0, 12)}… en dist/downloads`);
