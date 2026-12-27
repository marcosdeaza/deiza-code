/**
 * DEIZA CODE — Reading the web: HTML to Markdown and structured extraction.
 *
 * Two ways to read a page:
 *   static    plain HTTP + htmlToMarkdown / staticExtract (fast, no browser)
 *   rendered  a real browser runs PAGE_EXTRACTOR inside the page (JavaScript sites, CSS selectors)
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', copy: '©', reg: '®', euro: '€', middot: '·', bull: '•', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', times: '×',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü', ccedil: 'ç', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', iexcl: '¡', iquest: '¿' };
function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code) => {
    if (code[0] === '#') {
      const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      try { return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''; } catch { return ''; }
    }
    return ENTITIES[code] ?? all;
  });
}
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : '';
};
const stripTags = (s) => decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const absolute = (href, base) => { try { return new URL(href, base).toString(); } catch { return ''; } };
const withoutNoise = (html) => String(html || '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<(script|style|noscript|template|svg|iframe|canvas)\b[\s\S]*?<\/\1\s*>/gi, '');

/** The part of the page that carries the content: main/article when the page marks it. */
function mainHtml(html) {
  const clean = withoutNoise(html);
  for (const tag of ['main', 'article']) {
    const from = clean.search(new RegExp(`<${tag}\\b`, 'i'));
    const to = clean.toLowerCase().lastIndexOf(`</${tag}>`);
    if (from >= 0 && to > from && stripTags(clean.slice(from, to)).length > 400) return clean.slice(from, to);
  }
  const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(clean);
  return (body ? body[1] : clean).replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, '');
}

function tableRows(tableHtml) {
  return [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)(?=<\/tr>|<tr\b|$)/gi)]
    .map(r => [...r[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)(?=<\/t[hd]>|<t[hd]\b|$)/gi)].map(c => stripTags(c[1])))
    .filter(r => r.some(Boolean));
}
function rowsToMarkdown(rows) {
  if (!rows.length) return '';
  const width = Math.max(...rows.map(r => r.length));
  const line = (r) => `| ${Array.from({ length: width }, (_, i) => String(r[i] || '').replace(/\|/g, '\\|')).join(' | ')} |`;
  return [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n');
}

function htmlToMarkdown(html, baseUrl = '') {
  const kept = [];
  const keep = (text) => { kept.push(text); return `\u0000${kept.length - 1}\u0000`; };
  let s = mainHtml(html);
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => keep(`\n\n\`\`\`\n${decodeEntities(c.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/\n+$/, '')}\n\`\`\`\n\n`));
  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, c) => keep(`\n\n${rowsToMarkdown(tableRows(c))}\n\n`));
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => keep(`\`${stripTags(c)}\``));
  s = s.replace(/\s+/g, ' ');
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, a, c) => {
    const text = stripTags(c);
    const href = attr(` ${a}`, 'href');
    if (!text) return ' ';
    return /^(#|javascript:)/i.test(href) || !href ? text : `[${text}](${absolute(href, baseUrl) || href})`;
  });
  s = s.replace(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, t, c) => `\n\n${'#'.repeat(Number(t[1]))} ${c.trim()}\n\n`);
  s = s.replace(/<li\b[^>]*>/gi, '\n- ').replace(/<br\s*\/?>/gi, '\n').replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  s = s.replace(/<\/?(p|div|section|article|header|ul|ol|blockquote|figure|figcaption|dl|dt|dd|form|fieldset|hr)\b[^>]*>/gi, '\n');
  s = decodeEntities(s.replace(/<[^>]+>/g, ''));
  s = s.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').replace(/\*\*\s*\*\*/g, '');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]).replace(/\n{3,}/g, '\n\n').trim();
}

function pageMeta(html) {
  const meta = {};
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (title) meta.title = stripTags(title[1]);
  for (const tag of String(html).match(/<meta\b[^>]*>/gi) || []) {
    const name = (attr(tag, 'property') || attr(tag, 'name')).toLowerCase();
    if (/^(description|author|keywords|og:(title|description|image|type|site_name)|article:published_time|product:price:amount|product:price:currency)$/.test(name) && !meta[name]) meta[name] = attr(tag, 'content').slice(0, 500);
  }
  return meta;
}
function jsonLd(html) {
  const out = [];
  for (const m of String(html).matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { out.push(JSON.parse(m[1].trim())); } catch { /* broken markup */ }
    if (out.length >= 10) break;
  }
  return out;
}

/** What a page offers without running its JavaScript. */
function staticExtract(html, url, what = ['markdown']) {
  const out = { url, ...pageMeta(html) };
  if (what.includes('markdown')) out.markdown = htmlToMarkdown(html, url);
  if (what.includes('links')) {
    const seen = new Map();
    for (const m of withoutNoise(html).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const href = absolute(attr(` ${m[1]}`, 'href'), url);
      if (/^https?:/.test(href) && !seen.has(href)) seen.set(href, stripTags(m[2]).slice(0, 160));
    }
    out.links = [...seen].slice(0, 400).map(([href, text]) => ({ url: href, text }));
  }
  if (what.includes('images')) {
    const seen = new Map();
    for (const tag of withoutNoise(html).match(/<img\b[^>]*>/gi) || []) {
      const src = absolute(attr(tag, 'src') || attr(tag, 'data-src'), url);
      if (/^https?:/.test(src) && !seen.has(src)) seen.set(src, attr(tag, 'alt').slice(0, 160));
    }
    out.images = [...seen].slice(0, 200).map(([src, alt]) => ({ url: src, alt }));
  }
  if (what.includes('tables')) out.tables = [...withoutNoise(html).matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].slice(0, 20).map(t => tableRows(t[1]).slice(0, 500));
  if (what.includes('structured')) out.structured = jsonLd(html);
  return out;
}

/** True when the HTML is an empty shell that only a browser can fill in. */
function needsBrowser(html) {
  const text = stripTags(withoutNoise(html));
  return text.length < 250 && /<script\b/i.test(html);
}

/**
 * Runs inside the page (Chromium). `rows` + `fields` turn a repeated block into records:
 *   rows: '.product', fields: { name: 'h2', price: '.price', link: 'a@href' }
 */
function pageExtractor(opts) {
  const abs = (v) => { try { return new URL(v, document.baseURI).href; } catch { return v; } };
  const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const pick = (root, spec) => {
    const at = String(spec).lastIndexOf('@');
    const attribute = at >= 0 ? spec.slice(at + 1) : '';
    const selector = at >= 0 ? spec.slice(0, at) : spec;
    const el = selector ? root.querySelector(selector) : root;
    if (!el) return null;
    if (attribute) { const v = el.getAttribute(attribute); return v && /^(href|src)$/.test(attribute) ? abs(v) : v; }
    return clean(el.innerText || el.textContent);
  };
  const out = { url: location.href, title: document.title };
  const description = document.querySelector('meta[name="description"],meta[property="og:description"]');
  if (description) out.description = description.content;
  try {
    if (opts.rows) {
      const nodes = [...document.querySelectorAll(opts.rows)];
      out.matched = nodes.length;
      out.records = nodes.slice(0, opts.limit || 500).map(n => (opts.fields && Object.keys(opts.fields).length
        ? Object.fromEntries(Object.entries(opts.fields).map(([k, v]) => [k, pick(n, v)])) : clean(n.innerText).slice(0, 2000)));
    } else if (opts.fields && Object.keys(opts.fields).length) {
      out.fields = Object.fromEntries(Object.entries(opts.fields).map(([k, v]) => [k, pick(document, v)]));
    }
  } catch (err) { out.error = `Selector no válido: ${err.message}`; }
  out.html = opts.html ? document.documentElement.outerHTML.slice(0, 3000000) : '';
  if (opts.next) {
    try { const n = document.querySelector(opts.next); out.next = n ? abs(n.getAttribute('href') || '') : ''; } catch { out.next = ''; }
  }
  return out;
}
const PAGE_EXTRACTOR = `(${pageExtractor.toString()})`;

module.exports = { htmlToMarkdown, staticExtract, pageMeta, needsBrowser, PAGE_EXTRACTOR, decodeEntities, stripTags };
