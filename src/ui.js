/**
 * DEIZA CODE — Terminal look: colours, text width, Markdown, diffs and action lines.
 */
const NO_COLOR = Boolean(process.env.NO_COLOR) || process.env.TERM === 'dumb';
const sgr = (code) => (NO_COLOR ? '' : `\x1b[${code}m`);
const rgb = (r, g, b) => sgr(`38;2;${r};${g};${b}`);
const bg = (r, g, b) => sgr(`48;2;${r};${g};${b}`);
const C = {
  reset: sgr('0'), bold: sgr('1'), dim: sgr('2'), italic: sgr('3'), underline: sgr('4'), inverse: sgr('7'),
  rose: rgb(209, 106, 120), gray: rgb(146, 142, 138), faint: rgb(108, 104, 100), green: rgb(122, 176, 132), red: rgb(214, 108, 108), amber: rgb(208, 162, 92), blue: rgb(126, 164, 200),
  addBg: bg(28, 48, 34), delBg: bg(58, 30, 32),
};

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const strip = (s) => String(s).replace(ANSI, '');
function charWidth(cp) {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || cp === 0x200b || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff)) return 0;
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd) ? 2 : 1;
}
const width = (s) => { let n = 0; for (const ch of strip(s)) n += charWidth(ch.codePointAt(0)); return n; };

/** Cuts to a visible width without breaking colours. */
function truncate(s, max) {
  if (width(s) <= max) return s;
  let out = '', n = 0;
  for (const part of String(s).split(/(\x1b\[[0-9;?]*[A-Za-z])/)) {
    if (part.startsWith('\x1b')) { out += part; continue; }
    for (const ch of part) { const w = charWidth(ch.codePointAt(0)); if (n + w > max - 1) return `${out}…${C.reset}`; out += ch; n += w; }
  }
  return out;
}

/** Word wrap that keeps the active colours across lines. */
function wrap(text, max, indent = '') {
  const limit = Math.max(8, max - width(indent));
  const out = [];
  for (const raw of String(text).split('\n')) {
    let line = '', n = 0, active = '';
    for (const word of raw.split(/(\s+)/)) {
      const w = width(word);
      if (n + w > limit && n > 0) {
        if (/^\s+$/.test(word)) continue;
        out.push(line.trimEnd() + (active ? C.reset : ''));
        line = active; n = 0;
      }
      if (w > limit) {
        for (const ch of word) { const cw = charWidth(ch.codePointAt(0)); if (n + cw > limit) { out.push(line); line = active; n = 0; } line += ch; n += cw; }
        continue;
      }
      for (const code of word.match(/\x1b\[[0-9;]*m/g) || []) active = code === '\x1b[0m' ? '' : active + code;
      line += word; n += w;
    }
    out.push(line);
  }
  return out.map((l, i) => (i ? indent : '') + l);
}

const link = (label, url) => (NO_COLOR || !process.stdout.isTTY ? (label === url ? url : `${label} (${url})`) : `\x1b]8;;${url}\x07${C.blue}${label}${C.reset}\x1b]8;;\x07`);
function inline(text) {
  const kept = [];
  const keep = (s) => { kept.push(s); return `\u0001${kept.length - 1}\u0001`; };
  return String(text)
    .replace(/`([^`]+)`/g, (_, c) => keep(`${C.rose}${c}${C.reset}`))
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, l, u) => keep(link(l, u)))
    .replace(/\*\*([^*]+)\*\*/g, `${C.bold}$1${C.reset}`).replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=[\s).,;:!?]|$)/g, `$1${C.italic}$2${C.reset}`)
    .replace(/\u0001(\d+)\u0001/g, (_, i) => kept[Number(i)]);
}

function table(rows, max) {
  const cells = rows.map(r => r.replace(/^\s*\||\|\s*$/g, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|')));
  const body = cells.filter(r => !r.every(c => /^:?-{2,}:?$/.test(c)));
  if (!body.length) return [];
  const cols = Math.max(...body.map(r => r.length));
  const widths = Array.from({ length: cols }, (_, i) => Math.max(3, ...body.map(r => width(inline(r[i] || '')))));
  const room = max - (cols - 1) * 3;
  while (widths.reduce((a, b) => a + b, 0) > room && Math.max(...widths) > 8) widths[widths.indexOf(Math.max(...widths))]--;
  return body.flatMap((r, ri) => {
    const wrapped = widths.map((w, i) => wrap(inline(r[i] || ''), w));
    const h = Math.max(...wrapped.map(x => x.length));
    const out = [];
    for (let l = 0; l < h; l++) out.push(widths.map((w, i) => { const t = (wrapped[i] || [])[l] || ''; return `${ri ? '' : C.bold}${t}${C.reset}${' '.repeat(Math.max(0, w - width(t)))}`; }).join(`${C.faint} │ ${C.reset}`));
    if (!ri) out.push(`${C.faint}${widths.map(w => '─'.repeat(w)).join('─┼─')}${C.reset}`);
    return out;
  });
}

/** Markdown as it streams: whole lines come out finished, the last one stays in `tail()`. */
function createMarkdown(emit, getWidth) {
  let buffer = '', fence = false, rows = [];
  const flushTable = () => { if (rows.length) { table(rows, getWidth()).forEach(emit); rows = []; } };
  function line(raw) {
    const l = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(l)) { flushTable(); fence = !fence; if (fence) { const lang = l.trim().slice(3).trim(); emit(`${C.faint}╭ ${lang}${C.reset}`); } else emit(`${C.faint}╰${C.reset}`); return; }
    if (fence) { for (const part of wrap(l, getWidth() - 2)) emit(`${C.faint}│${C.reset} ${part}`); return; }
    if (/^\s*\|.*\|\s*$/.test(l)) { rows.push(l); return; }
    flushTable();
    let m;
    if (!l.trim()) return emit('');
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) return wrap(`${C.bold}${inline(m[2])}${C.reset}`, getWidth()).forEach(emit);
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) return emit(`${C.faint}${'─'.repeat(Math.min(40, getWidth()))}${C.reset}`);
    if ((m = /^(\s*)[-*+]\s+(?:\[( |x|X)\]\s+)?(.*)$/.exec(l))) { const pad = ' '.repeat(Math.min(8, m[1].length)); return wrap(`${pad}${C.rose}${m[2] === undefined ? '•' : m[2] === ' ' ? '☐' : '☑'}${C.reset} ${inline(m[3])}`, getWidth(), `${pad}  `).forEach(emit); }
    if ((m = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(l))) { const pad = ' '.repeat(Math.min(8, m[1].length)); return wrap(`${pad}${C.rose}${m[2]}.${C.reset} ${inline(m[3])}`, getWidth(), `${pad}${' '.repeat(m[2].length + 2)}`).forEach(emit); }
    if ((m = /^\s*>\s?(.*)$/.exec(l))) return wrap(`${C.gray}${inline(m[1])}${C.reset}`, getWidth() - 2).forEach(x => emit(`${C.faint}▏${C.reset} ${x}`));
    wrap(inline(l.trimStart()), getWidth()).forEach(emit);
  }
  return {
    push(chunk) { buffer += chunk; const lines = buffer.split('\n'); buffer = lines.pop(); lines.forEach(line); },
    tail: () => (rows.length && !buffer ? '' : buffer),
    end() { if (buffer) line(buffer); buffer = ''; flushTable(); fence = false; },
  };
}

function diffLines(diff, max, limit = 40) {
  const out = [];
  let shown = 0;
  const total = diff.hunks.reduce((n, h) => n + h.lines.length, 0);
  diff.hunks.forEach((hunk, i) => {
    let o = hunk.oldStart, n = hunk.newStart;
    if (i && shown < limit) out.push(`${C.faint}      ⋮${C.reset}`);
    for (const [t, text] of hunk.lines) {
      const no = t === '-' ? o : n;
      if (t !== '+') o++;
      if (t !== '-') n++;
      if (shown++ >= limit) continue;
      const color = t === '+' ? C.addBg : t === '-' ? C.delBg : '';
      const body = truncate(String(text).replace(/\t/g, '  '), max - 9);
      out.push(`${color}${C.faint}${String(no).padStart(5)} ${C.reset}${color}${t === '+' ? C.green : t === '-' ? C.red : C.gray}${t} ${body}${color ? ' '.repeat(Math.max(0, max - 8 - width(body))) : ''}${C.reset}`);
    }
  });
  if (total > limit) out.push(`${C.faint}      … ${total - limit} líneas más${C.reset}`);
  return out;
}

const VERBS = {
  read_file: 'Leer', write_file: 'Escribir', append_file: 'Añadir', edit_file: 'Editar', run_command: 'Terminal', list_dir: 'Explorar', search_files: 'Buscar', find_files: 'Buscar archivos', set_workdir: 'Ir a',
  command_output: 'Ver salida', command_stop: 'Parar', delete_path: 'Borrar', move_path: 'Mover', fetch_url: 'Leer web', scrape_page: 'Extraer datos', web_search: 'Buscar en la web', image_search: 'Buscar fotos', download_file: 'Descargar',
  invoke_subagent: 'Subagente', work_on_device: 'En otro equipo', view_image: 'Ver imagen', update_plan: 'Plan', use_skill: 'Skill',
  browser_open: 'Abrir página', browser_tabs: 'Ver pestañas', browser_snapshot: 'Leer página', browser_screenshot: 'Capturar página', browser_click: 'Pulsar', browser_type: 'Escribir en la página', browser_hover: 'Señalar', browser_drag: 'Arrastrar', browser_key: 'Tecla', browser_scroll: 'Desplazar', browser_history: 'Navegar', browser_board_move: 'Mover pieza', browser_close: 'Cerrar pestaña',
  desktop_apps: 'Ver aplicaciones', desktop_screenshot: 'Capturar pantalla', desktop_focus: 'Abrir aplicación', desktop_click: 'Pulsar', desktop_drag: 'Arrastrar', desktop_mouse_move: 'Mover puntero', desktop_type: 'Escribir', desktop_key: 'Tecla', desktop_scroll: 'Desplazar',
};
const verbOf = (name) => VERBS[name] || String(name || '').replace(/^mcp_/, '').replace(/_/g, ' ');

/** The finished action, as it stays in the scrollback. */
function actionLines(item, max) {
  const bad = ['error', 'timeout', 'blocked'].includes(item.status);
  const dot = item.status === 'ok' ? C.green : bad ? C.red : C.amber;
  const diff = item.detail && item.detail.diff;
  const verb = item.name === 'write_file' && diff && diff.isNew ? 'Crear' : verbOf(item.name);
  const summary = diff && !diff.isNew ? `${C.green}+${diff.added}${C.reset} ${C.red}−${diff.removed}${C.reset}` : item.summary ? `${bad ? C.red : C.faint}${item.summary.split('\n')[0]}${C.reset}` : '';
  const target = String(item.target || '').split('\n')[0];
  const head = `${dot}●${C.reset} ${C.bold}${verb}${C.reset} ${C.gray}`;
  const room = max - width(head) - (summary ? Math.min(40, width(summary)) + 3 : 0);
  const out = [truncate(`${head}${truncate(target, Math.max(10, room))}${C.reset}${summary ? `  ${summary}` : ''}`, max)];
  if (diff && diff.hunks.length) out.push(...diffLines(diff, max - 2).map(l => `  ${l}`));
  const d = item.detail || {};
  if ((d.stdout || d.stderr) && item.name !== 'command_output') {
    const lines = `${d.stdout || ''}${d.stdout && d.stderr ? '\n' : ''}${d.stderr || ''}`.trimEnd().split('\n');
    const keep = bad ? 12 : 4;
    if (lines.length > keep) out.push(`  ${C.faint}… ${lines.length - keep} líneas antes (Ctrl+O para verlas)${C.reset}`);
    out.push(...lines.slice(-keep).map(l => `  ${C.faint}${truncate(strip(l).replace(/\t/g, '  '), max - 3)}${C.reset}`));
  }
  return out;
}

const planLines = (steps) => steps.map(s => `  ${s.status === 'done' ? `${C.green}✓${C.reset} ${C.faint}${s.title}` : s.status === 'in_progress' ? `${C.rose}▸${C.reset} ${C.bold}${s.title}` : s.status === 'skipped' ? `${C.faint}– ${s.title}` : `${C.faint}○${C.reset} ${s.title}`}${C.reset}`);

const formatDuration = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`; };
const formatTokens = (n) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 10000 ? 1 : 0).replace('.', ',')}K` : `${(n / 1e6).toFixed(1).replace('.', ',')}M`);

const MODE_LABEL = { build: 'Autónomo', copilot: 'Con permiso', plan: 'Plan' };
const MODE_HELP = { build: 'hace todo el trabajo y solo pregunta en lo delicado', copilot: 'enseña cada cambio y comando y espera tu permiso', plan: 'solo lee y propone' };

module.exports = { C, strip, width, charWidth, truncate, wrap, inline, createMarkdown, diffLines, actionLines, planLines, verbOf, VERBS, formatDuration, formatTokens, MODE_LABEL, MODE_HELP };
