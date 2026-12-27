/**
 * DEIZA CODE — One session in its own process: the engine on one side, messages on the other.
 * Used by the remote agent (child process) and by Deiza for desktop (utility process).
 *   in:  run · steer · approval · abort · computer_result
 *   out: engine events, plus computer_request / computer_cancel when the host drives the browser
 */
const { createEngine } = require('./engine');
const { createBrowser, BROWSER_TOOL_NAMES } = require('./browser');
const { COMPUTER_TOOL_DEFINITIONS } = require('./computer-tools');
const { createMcp } = require('./mcp');

function startWorker({ send, onMessage, surface = 'remote', hostBrowser = false }) {
  const pending = new Map();
  let seq = 0;
  /** Browser and desktop actions done by the host process. Aborts and timeouts never strand the turn. */
  function askHost(name, args, { signal, timeout = 60000 } = {}) {
    if (signal?.aborted) return Promise.resolve({ error: 'Acción detenida.', aborted: true });
    const requestId = `computer_${process.pid}_${++seq}`;
    return new Promise((resolve) => {
      const finish = (result) => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result && typeof result === 'object' ? result : { error: 'La acción no devolvió un resultado válido.' });
      };
      const cancel = (result) => { send({ t: 'computer_cancel', requestId }); finish(result); };
      const onAbort = () => cancel({ error: 'Acción detenida.', aborted: true });
      const timer = setTimeout(() => cancel({ error: 'La acción agotó el tiempo de espera. Lee el estado actual antes de reintentar.', timed_out: true }), timeout);
      pending.set(requestId, finish);
      signal?.addEventListener('abort', onAbort, { once: true });
      send({ t: 'computer_request', requestId, name, args });
    });
  }
  const own = hostBrowser ? null : createBrowser();
  const mcp = createMcp();
  const engine = createEngine({
    post: send, surface,
    computer: hostBrowser ? askHost : (name, args, { signal } = {}) => own.run(name, args, signal),
    computerTools: hostBrowser ? COMPUTER_TOOL_DEFINITIONS.map(t => t.name) : BROWSER_TOOL_NAMES,
    renderPage: hostBrowser ? (opts, signal) => askHost('render_page', opts, { signal }) : own.renderPage,
    mcp: mcp.count ? mcp : null,
    delegate: hostBrowser ? (args, signal) => askHost('work_on_device', args, { signal, timeout: 4 * 60 * 60 * 1000 }) : null,
  });
  onMessage((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'computer_result') pending.get(msg.requestId)?.(msg.result);
    else if (msg.type === 'run') engine.run(msg);
    else if (msg.type === 'steer') engine.steer(msg);
    else if (msg.type === 'approval') engine.approve(msg);
    else if (msg.type === 'abort') engine.abort();
    else if (msg.type === 'close') { close(); process.exit(0); }
  });
  function close() { engine.close(); own?.close(); }
  process.once('exit', close);
  send({ t: 'ready', cwd: process.cwd() });
  return { engine, close };
}

/** Entry point as a child process: `deiza __worker`. */
function childWorker() {
  startWorker({ surface: 'remote', send: (ev) => { try { process.send(ev); } catch { /* parent gone */ } }, onMessage: (fn) => process.on('message', fn) });
  process.on('disconnect', () => process.exit(0));
}

module.exports = { startWorker, childWorker };
