/**
 * Capu, la mascota de Deiza Code, en la terminal: un capullo de rosa hecho bloque, pintado con
 * medios bloques (8 columnas × 5 filas).
 */
const CAPU_RGB = { X: [192, 74, 86], x: [154, 55, 67], R: [240, 154, 166], L: [148, 176, 124] };

const CAPU_POSES = {
  idle: [
    'XX......',
    'XXX.XX..',
    'XXXXXXXx',
    'XXXXXXXx',
    'XX.XX.Xx',
    'XX.XX.Xx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    '.X....X.',
  ],
  blink: [
    'XX......',
    'XXX.XX..',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XX.XX.Xx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    '.X....X.',
  ],
  look: [
    'XX......',
    'XXX.XX..',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXX.XX.x',
    'XXX.XX.x',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    '.X....X.',
  ],
  bloom: [
    'X.R..R.X',
    'XRRRRRRX',
    'XXXXXXXx',
    'XXXXXXXx',
    'XX.XX.Xx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    '.X....X.',
  ],
  wilt: [
    '........',
    'XXX.X...',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XX.XX.Xx',
    'XXXXXXXx',
    'XXXXXXXx',
    'XXXXXXXx',
    '.X....X.',
  ],
};

const colorOk = () => process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';

function capuLines(pose = 'idle') {
  const rows = CAPU_POSES[pose] || CAPU_POSES.idle;
  const color = colorOk();
  const out = [];
  for (let y = 0; y < rows.length; y += 2) {
    let line = '';
    for (let x = 0; x < rows[y].length; x++) {
      const a = rows[y][x] === '.' ? null : rows[y][x];
      const b = rows[y + 1] && rows[y + 1][x] !== '.' ? rows[y + 1][x] : null;
      if (!color) { line += a && b ? '█' : a ? '▀' : b ? '▄' : ' '; continue; }
      const fg = (c) => `\x1b[38;2;${CAPU_RGB[c].join(';')}m`;
      if (!a && !b) line += '\x1b[0m ';
      else if (a && b) line += a === b ? `\x1b[0m${fg(a)}█` : `${fg(a)}\x1b[48;2;${CAPU_RGB[b].join(';')}m▀`;
      else line += `\x1b[0m${fg(a || b)}${a ? '▀' : '▄'}`;
    }
    out.push(color ? `${line}\x1b[0m` : line);
  }
  return out;
}

/** Capu on the left, up to five lines of text on the right. */
function capuBeside(textLines, pose = 'idle', indent = '  ') {
  const art = capuLines(pose);
  return Array.from({ length: Math.max(art.length, textLines.length) }, (_, i) => `${indent}${art[i] || ' '.repeat(8)}   ${textLines[i] || ''}`);
}

module.exports = { CAPU_POSES, capuLines, capuBeside };
