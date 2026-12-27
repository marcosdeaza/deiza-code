/**
 * DEIZA CODE — Terminal screen: finished output scrolls up as usual, and a live area stays at the
 * bottom (what is happening, the text box, menus). Only that area is ever redrawn.
 */
const readline = require('readline');
const { C, width, charWidth, truncate } = require('./ui');

const SPIN = ['✿', '❀', '✿', '❁'];

class Tui {
  constructor({ onSubmit, onKey, complete, footer, placeholder }) {
    Object.assign(this, { onSubmit, onKey, complete, footer, placeholder });
    this.value = ''; this.cursor = 0;
    this.history = []; this.historyAt = -1; this.stash = '';
    this.status = null; this.partial = ''; this.live = [];
    this.menu = null; this.ask = null;
    this.above = 0;           // rows between the top of the live area and the cursor
    this.pasting = false; this.pastes = [];
    this.running = false; this.frame = 0;
    this.out = process.stdout;
    this.key = this.key.bind(this);
    this.resize = () => { this.out.write('\x1b[J'); this.draw(); };
  }
  get cols() { return Math.max(20, this.out.columns || 80); }

  start() {
    if (this.running) return;
    this.running = true;
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', this.key);
    this.out.on('resize', this.resize);
    this.out.write('\x1b[?2004h');
    this.timer = setInterval(() => { if (this.status) { this.frame++; this.draw(); } }, 160);
    this.draw();
  }
  stop() {
    if (!this.running) return;
    this.clear();
    this.running = false;
    clearInterval(this.timer);
    process.stdin.off('keypress', this.key);
    this.out.off('resize', this.resize);
    this.out.write('\x1b[?2004l\x1b[?25h');
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  clear() { if (this.running) this.out.write(`${this.above ? `\x1b[${this.above}A` : ''}\r\x1b[J`); this.above = 0; }
  /** Lines that stay in the scrollback. */
  print(...lines) {
    const text = lines.flat().join('\n');
    if (!this.running) { this.out.write(`${text}\n`); return; }
    this.out.write('\x1b[?2026h');
    this.clear();
    this.out.write(`${text.replace(/\n/g, '\r\n')}\r\n`);
    this.draw(true);
    this.out.write('\x1b[?2026l');
  }
  setStatus(s) { if (!s && this.status) this.elapsed = Date.now() - this.status.since; this.status = s ? { since: Date.now(), ...s } : null; this.draw(); }
  setPartial(text) { this.partial = text; this.draw(); }
  setLive(lines) { this.live = lines; this.draw(); }

  /** The text box as screen rows, and where the cursor falls. */
  box() {
    const max = this.cols - 3;
    const rows = [''];
    let row = 0, col = 0, n = 0, at = 0;
    const text = this.value;
    if (this.cursor === 0) { row = 0; col = 0; }
    for (const ch of text) {
      if (ch === '\n') { rows.push(''); n = 0; } else {
        const w = charWidth(ch.codePointAt(0));
        if (n + w > max) { rows.push(''); n = 0; }
        rows[rows.length - 1] += ch === '\t' ? ' ' : ch;
        n += w;
      }
      at += ch.length;
      if (at === this.cursor) { row = rows.length - 1; col = n; }
    }
    const limit = Math.max(4, Math.floor((this.out.rows || 24) / 2));
    let from = 0;
    if (rows.length > limit) { from = Math.min(Math.max(0, row - limit + 1), rows.length - limit); }
    return { rows: rows.slice(from, from + limit), row: row - from, col, empty: !text };
  }

  draw(cleared = false) {
    if (!this.running) return;
    const cols = this.cols;
    const lines = [];
    if (this.partial) {
      const all = [];
      let rest = this.partial;
      while (rest && all.length < 6) { let take = '', n = 0; for (const ch of rest) { const w = charWidth(ch.codePointAt(0)); if (n + w > cols - 4) break; take += ch; n += w; } if (!take) break; all.push(`  ${take}`); rest = rest.slice(take.length); }
      lines.push(...all);
    }
    for (const l of this.live) lines.push(truncate(l, cols - 1));
    if (this.status) {
      const secs = Math.floor((Date.now() - this.status.since) / 1000);
      const extra = [secs >= 2 ? `${secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min ${secs % 60} s`}` : '', this.status.extra || '', 'Esc para parar'].filter(Boolean).join(' · ');
      lines.push('', truncate(`${C.rose}${SPIN[this.frame >> 1 & 3]}${C.reset} ${this.status.text}… ${C.faint}${extra}${C.reset}`, cols - 1));
    }
    let cursorRow, cursorCol;
    if (this.ask) {
      lines.push('', ...this.ask.lines(cols));
      cursorRow = lines.length - 1; cursorCol = 0;
    } else {
      const rule = `${C.faint}${'─'.repeat(cols - 1)}${C.reset}`;
      const b = this.box();
      lines.push('', rule);
      cursorRow = lines.length + b.row;
      cursorCol = 2 + b.col;
      b.rows.forEach((r, i) => lines.push(`${i === 0 ? `${C.rose}❯${C.reset} ` : '  '}${b.empty && i === 0 ? `${C.faint}${truncate(this.placeholder(), cols - 4)}${C.reset}` : r}`));
      lines.push(rule);
      if (this.menu && this.menu.items.length) {
        const { items, at } = this.menu;
        const size = 8;
        const from = Math.min(Math.max(0, at - size + 3), Math.max(0, items.length - size));
        const pad = Math.min(30, Math.max(...items.map(i => width(i.label))) + 2);
        items.slice(from, from + size).forEach((it, i) => { const on = from + i === at; lines.push(truncate(`${on ? `${C.rose}❯ ` : '  '}${on ? C.bold : ''}${it.label}${C.reset}${' '.repeat(Math.max(1, pad - width(it.label)))}${C.faint}${it.help || ''}${C.reset}`, cols - 1)); });
      } else {
        const [left, right] = this.footer();
        lines.push(`${truncate(left, cols - 1)}${width(left) + width(right) + 2 < cols ? `${' '.repeat(cols - 1 - width(left) - width(right))}${right}` : ''}`);
      }
    }
    const max = (this.out.rows || 24) - 1;
    const cut = Math.max(0, lines.length - max);       // never taller than the screen: it could not be erased
    const shown = lines.slice(cut);
    cursorRow = Math.max(0, cursorRow - cut);
    const erase = cleared ? '' : `${this.above ? `\x1b[${this.above}A` : ''}\r\x1b[J`;
    const up = shown.length - 1 - cursorRow;
    this.out.write(`\x1b[?25l${erase}${shown.join('\r\n')}${up ? `\x1b[${up}A` : ''}\r${cursorCol ? `\x1b[${cursorCol}C` : ''}${this.ask ? '' : '\x1b[?25h'}`);
    this.above = cursorRow;
  }

  /** A question with options. Resolves to the value, or null with Esc. */
  select({ title, options, help }) {
    return new Promise((resolve) => {
      let at = Math.max(0, options.findIndex(o => o.current));
      const size = 10;
      const done = (v) => { this.ask = null; this.draw(); resolve(v); };
      this.ask = {
        lines: (cols) => {
          const from = Math.min(Math.max(0, at - size + 3), Math.max(0, options.length - size));
          const pad = Math.min(48, Math.max(...options.map(o => width(o.label))) + 2);
          return [...(title ? [truncate(`${C.bold}${title}${C.reset}`, cols - 1)] : []),
            ...options.slice(from, from + size).map((o, i) => { const on = from + i === at; return truncate(`${on ? `${C.rose}❯${C.reset} ${C.bold}` : '  '}${options.length < 10 ? `${from + i + 1}. ` : ''}${o.label}${C.reset}${o.help ? `${' '.repeat(Math.max(1, pad - width(o.label)))}${C.faint}${o.help}` : ''}${C.reset}`, cols - 1); }),
            `${C.faint}${help || 'Flechas y Enter · Esc para cancelar'}${C.reset}`];
        },
        key: (str, key) => {
          if (key.name === 'up') at = (at + options.length - 1) % options.length;
          else if (key.name === 'down' || key.name === 'tab') at = (at + 1) % options.length;
          else if (key.name === 'return') return done(options[at].value);
          else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return done(null);
          else if (options.length < 10 && /^[1-9]$/.test(str || '') && options[Number(str) - 1]) return done(options[Number(str) - 1].value);
          this.draw();
        },
      };
      this.draw();
    });
  }

  set(value, cursor = value.length) { this.value = value; this.cursor = cursor; this.refreshMenu(); this.draw(); }
  insert(text) { this.set(this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor), this.cursor + text.length); }
  async refreshMenu() {
    const token = this.menuToken = {};
    const items = this.pasting ? [] : await this.complete(this.value, this.cursor);
    if (token !== this.menuToken) return;
    const had = Boolean(this.menu);
    this.menu = items && items.length ? { items, at: 0 } : null;
    if (had || this.menu) this.draw();
  }
  accept(run) {
    const it = this.menu.items[this.menu.at];
    this.menuToken = {};
    this.menu = null;
    this.value = this.value.slice(0, it.from) + it.insert + this.value.slice(this.cursor);
    this.cursor = it.from + it.insert.length;
    if (run && it.run) this.submit(); else this.set(this.value, this.cursor);
  }
  submit() {
    const text = this.value.replace(/\[Texto pegado (\d+), \d+ líneas\]/g, (all, n) => this.pastes[Number(n) - 1] ?? all).trim();
    if (!text) return;
    if (this.history[this.history.length - 1] !== this.value) this.history.push(this.value);
    if (this.history.length > 500) this.history.shift();
    this.historyAt = -1;
    this.menuToken = {};
    this.value = ''; this.cursor = 0; this.menu = null; this.pastes = [];
    this.draw();
    this.onSubmit(text);
  }
  prev() { let i = this.cursor - 1; if (i > 0 && /[\udc00-\udfff]/.test(this.value[i])) i--; return Math.max(0, i); }
  next() { let i = this.cursor + 1; if (i < this.value.length && /[\udc00-\udfff]/.test(this.value[i])) i++; return Math.min(this.value.length, i); }
  wordLeft() { return this.value.slice(0, this.cursor).replace(/\S+\s*$/, '').length; }
  wordRight() { const m = /^\s*\S+/.exec(this.value.slice(this.cursor)); return this.cursor + (m ? m[0].length : 0); }

  key(str, key = {}) {
    if (key.name === 'paste-start') { this.pasting = true; this.pasted = ''; return; }
    if (key.name === 'paste-end') {
      this.pasting = false;
      const text = (this.pasted || '').replace(/\r\n?/g, '\n');
      if (this.ask || !text) return;
      const lines = text.split('\n').length;
      if (lines > 6 || text.length > 1200) { this.pastes.push(text); this.insert(`[Texto pegado ${this.pastes.length}, ${lines} líneas]`); } else this.insert(text);
      return;
    }
    if (this.pasting) { this.pasted += str || key.sequence || ''; return; }
    if (this.ask) { this.ask.key(str, key); return; }
    if (this.onKey(str, key)) return;
    const { name, ctrl, meta, shift } = key;
    if (this.menu) {
      if (name === 'up' || name === 'down') { const n = this.menu.items.length; this.menu.at = (this.menu.at + (name === 'up' ? n - 1 : 1)) % n; return this.draw(); }
      if (name === 'tab' && !shift) return this.accept(false);
      if (name === 'return' && !meta && !shift) return this.accept(true);
      if (name === 'escape') { this.menuToken = {}; this.menu = null; return this.draw(); }
    }
    if (name === 'return' && !meta && !shift) {
      if (this.value[this.cursor - 1] === '\\') { this.value = this.value.slice(0, this.cursor - 1) + this.value.slice(this.cursor); this.cursor--; return this.insert('\n'); }
      return this.submit();
    }
    if (name === 'return' || name === 'enter' || (ctrl && name === 'j')) return this.insert('\n');
    if (name === 'backspace' || (ctrl && name === 'h')) { const to = meta || (ctrl && name !== 'h') ? this.wordLeft() : this.prev(); return this.set(this.value.slice(0, to) + this.value.slice(this.cursor), to); }
    if (ctrl && name === 'w') { const to = this.wordLeft(); return this.set(this.value.slice(0, to) + this.value.slice(this.cursor), to); }
    if (name === 'delete') return this.set(this.value.slice(0, this.cursor) + this.value.slice(this.next()), this.cursor);
    if (ctrl && name === 'u') return this.set(this.value.slice(this.cursor), 0);
    if (ctrl && name === 'k') return this.set(this.value.slice(0, this.cursor), this.cursor);
    if (name === 'left') { this.cursor = ctrl || meta ? this.wordLeft() : this.prev(); return this.draw(); }
    if (name === 'right') { this.cursor = ctrl || meta ? this.wordRight() : this.next(); return this.draw(); }
    if (meta && name === 'b') { this.cursor = this.wordLeft(); return this.draw(); }
    if (meta && name === 'f') { this.cursor = this.wordRight(); return this.draw(); }
    const lineStart = this.value.lastIndexOf('\n', this.cursor - 1) + 1;
    const nl = this.value.indexOf('\n', this.cursor);
    const lineEnd = nl < 0 ? this.value.length : nl;
    if (name === 'home' || (ctrl && name === 'a')) { this.cursor = lineStart; return this.draw(); }
    if (name === 'end' || (ctrl && name === 'e')) { this.cursor = lineEnd; return this.draw(); }
    if (name === 'up' || name === 'down') {
      const col = this.cursor - lineStart;
      if (name === 'up' && lineStart > 0) { const s = this.value.lastIndexOf('\n', lineStart - 2) + 1; this.cursor = Math.min(s + col, lineStart - 1); return this.draw(); }
      if (name === 'down' && nl >= 0) { const e = this.value.indexOf('\n', nl + 1); this.cursor = Math.min(nl + 1 + col, e < 0 ? this.value.length : e); return this.draw(); }
      const total = this.history.length;
      if (name === 'up') { if (!total || this.historyAt === 0) return; if (this.historyAt < 0) { this.stash = this.value; this.historyAt = total; } this.historyAt--; } else { if (this.historyAt < 0) return; this.historyAt++; if (this.historyAt >= total) { this.historyAt = -1; return this.set(this.stash); } }
      return this.set(this.history[this.historyAt]);
    }
    if (str && !ctrl && !meta && !/^[\x00-\x08\x0b-\x1f\x7f]/.test(str)) this.insert(str);
  }
}

module.exports = { Tui };
