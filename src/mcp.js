/**
 * DEIZA CODE — External tools through MCP servers (stdio).
 *
 * ~/.deiza/mcp.json:  { "mcpServers": { "github": { "command": "npx", "args": ["-y", "…"], "env": { } } } }
 * Only the user's own file is read. A project cannot bring servers with it: they run commands on this
 * computer before anyone has looked at the repository.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const START_MS = 25000;
const CALL_MS = 120000;
const clean = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');

class McpServer {
  constructor(name, spec) { this.name = name; this.spec = spec; this.seq = 0; this.waiting = new Map(); this.tools = []; this.error = ''; }

  async start() {
    const win = process.platform === 'win32';
    this.child = spawn(this.spec.command, (this.spec.args || []).map(String), { env: { ...process.env, ...(this.spec.env || {}) }, cwd: this.spec.cwd || os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: win });
    const fail = (why) => { this.dead = true; for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(new Error(why)); } this.waiting.clear(); };
    this.child.on('error', (err) => fail(err.message));
    this.child.on('exit', () => fail(`El servidor ${this.name} se cerró.`));
    this.child.stdin.on('error', () => {});
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      buffer += d;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && msg.method) this.write({ jsonrpc: '2.0', id: msg.id, ...(msg.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Not supported' } }) });
        const w = this.waiting.get(msg.id);
        if (!w || msg.method) continue;
        this.waiting.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.error) w.reject(new Error(msg.error.message || 'Error')); else w.resolve(msg.result || {});
      }
    });
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'deiza-code', version: '3' } }, START_MS);
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    let cursor;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, START_MS);
      this.tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor && this.tools.length < 200);
  }

  write(msg) { try { this.child.stdin.write(`${JSON.stringify(msg)}\n`); } catch { /* closed */ } }

  request(method, params, timeout = CALL_MS, signal) {
    if (this.dead) return Promise.reject(new Error(`El servidor ${this.name} no está en marcha.`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${this.name} no respondió a tiempo.`)); }, timeout);
      this.waiting.set(id, { resolve, reject, timer });
      signal?.addEventListener('abort', () => { if (this.waiting.delete(id)) { clearTimeout(timer); this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }); reject(new Error('Acción detenida.')); } }, { once: true });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  stop() { try { this.child.kill(); } catch { /* gone */ } }
}

function readConfig(file = path.join(os.homedir(), '.deiza', 'mcp.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers || {}; } catch { return {}; }
}

function createMcp(config = readConfig()) {
  const servers = Object.entries(config).filter(([, s]) => s && s.command && s.disabled !== true).slice(0, 12).map(([n, s]) => new McpServer(n, s));
  const byTool = new Map();
  let ready = null;
  return {
    count: servers.length,
    start() {
      if (!ready) ready = Promise.all(servers.map(s => s.start().catch((err) => { s.error = err.message; s.stop(); }))).then(() => {
        for (const s of servers) if (!s.error) for (const t of s.tools) byTool.set(`mcp_${clean(s.name)}_${clean(t.name)}`.slice(0, 64), { server: s, tool: t });
      });
      return ready;
    },
    definitions: () => [...byTool].map(([name, { server, tool }]) => ({ name, description: `[${server.name}] ${String(tool.description || tool.name).slice(0, 1000)}`, parameters: tool.inputSchema || { type: 'object', properties: {} } })),
    has: (name) => byTool.has(name),
    readOnly: (name) => byTool.get(name)?.tool.annotations?.readOnlyHint === true,
    status: () => servers.map(s => ({ name: s.name, tools: s.tools.length, error: s.error })),
    async call(name, args, signal) {
      const hit = byTool.get(name);
      try {
        const r = await hit.server.request('tools/call', { name: hit.tool.name, arguments: args || {} }, CALL_MS, signal);
        const text = (r.content || []).map(c => (c.type === 'text' ? c.text : c.type === 'resource' ? c.resource?.text || c.resource?.uri || '' : '')).filter(Boolean).join('\n');
        const image = (r.content || []).find(c => c.type === 'image');
        if (r.isError) return { error: text || 'La herramienta devolvió un error.' };
        return { content: text || (r.structuredContent ? JSON.stringify(r.structuredContent) : ''), ...(image ? { data_url: `data:${image.mimeType};base64,${image.data}` } : {}) };
      } catch (err) { return { error: err.message }; }
    },
    stop() { for (const s of servers) s.stop(); },
  };
}

module.exports = { createMcp, readConfig };
