/** A scripted OpenAI-compatible server: each request takes the next answer (or runs a function). */
const http = require('node:http');

async function mockServer(script = []) {
  const requests = [];
  const rounds = [...script];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      requests.push({ url: req.url, headers: req.headers, body: json });
      let next = rounds.length ? rounds.shift() : { content: 'Terminado.' };
      if (typeof next === 'function') next = next(json);
      if (next.status) { res.statusCode = next.status; res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(next.body || {})); }
      res.setHeader('Content-Type', 'text/event-stream');
      const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
      if (next.reasoning) send({ reasoning_content: next.reasoning });
      if (next.content) for (const part of next.content.match(/[\s\S]{1,12}/g)) send({ content: part });
      if (next.tools) send({ tool_calls: next.tools.map(([name, args], i) => ({ index: i, id: `c${requests.length}_${i}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) } })) });
      if (next.cut) { res.destroy(); return; }
      const finish = () => { send({}, next.finish || (next.tools ? 'tool_calls' : 'stop')); res.end('data: [DONE]\n\n'); };
      if (next.delay) setTimeout(finish, next.delay); else finish();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, rounds, close: () => { server.closeAllConnections(); return new Promise(r => server.close(r)); } };
}

module.exports = { mockServer };
