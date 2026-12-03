// Serves www/ and a fake OpenAI-compatible API for the browser tests.
// Usage: node tests/mock-server.mjs [port]   (logs each request to tests/.out/last-<kind>.json)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'www');
const out = path.join(here, '.out');
fs.mkdirSync(out, { recursive: true });
const port = +(process.argv[2] || 8765);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/json', '.png': 'image/png' };

/** Decides what the fake model says, by what kind of request it is. */
function reply(j) {
  const sys = j.messages[0].content;
  const finalUser = [...j.messages].reverse().find((m) => m.role === 'user')?.content || '';
  if (sys.includes("adapt a roleplay character's description")) {
    const desc = (finalUser.split('Description:\n')[1] || '').split('\n\nWrite the adapted description.')[0];
    const traits = (finalUser.match(/Everyone in this world has:\n([^\n]+)/) || [])[1] || '';
    return ['adapt', `${desc} [ADAPTED: ${traits}]`];
  }
  if (sys.includes('continuity editor')) return ['check', JSON.stringify({ issues: [] })];
  if (sys.includes('running scene notes')) return ['tracker', JSON.stringify({ scene: { location: '', time: '', present: [], situation: '' }, entries: [] })];
  const who = (j.messages.map((m) => m.content).join('\n').match(/Write the next reply only as ([^.]+)\./) || [])[1] || 'solo';
  return ['req', `*nods* "Hello from ${who}". Turn ${j.messages.length}.`];
}

http.createServer((req, res) => {
  if (req.url.startsWith('/v1/models')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'mock-a' }, { id: 'mock-b' }] })); }
  if (req.url.startsWith('/v1/chat/completions')) {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const j = JSON.parse(b);
      const [kind, text] = reply(j);
      fs.writeFileSync(path.join(out, `last-${kind}.json`), JSON.stringify(j, null, 2));
      fs.appendFileSync(path.join(out, 'requests.log'), kind + '\n');
      if (!j.stream) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); }
      res.setHeader('content-type', 'text/event-stream');
      const parts = text.match(/.{1,8}/gs) || [];
      let i = 0;
      const t = setInterval(() => {
        if (i < parts.length) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] })}\n\n`);
        else { res.write('data: [DONE]\n\n'); res.end(); clearInterval(t); }
      }, 10);
    });
    return;
  }
  let p = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  if (p.endsWith('/')) p += 'index.html';
  fs.readFile(p, (e, d) => {
    if (e) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', types[path.extname(p)] || 'application/octet-stream');
    res.end(d);
  });
}).listen(port, () => console.log(`mock server on http://localhost:${port}`));
