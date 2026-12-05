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
  if (sys.includes('find two kinds of problems')) {
    const card = finalUser.split('## CHARACTER CARD')[1] || '';
    const claims = card.includes('younger brother') ? [{ summary: "You are Bram's younger brother", quote: "{{user}} is Bram's younger brother." }] : [];
    const conflicts = card.includes('kingdom') && finalUser.includes('Seattle') ? [
      { summary: 'She rules the fantasy kingdom of Eldoria, but the story is set in modern-day Seattle', quote: 'princess of the fantasy kingdom of Eldoria', suggestion: 'heiress to a powerful family' },
      { summary: 'She casts spells', quote: 'casts spells', suggestion: 'a talent for persuasion' },
    ] : [];
    return ['analyze', JSON.stringify({ claims, conflicts })];
  }
  if (sys.includes('join a story that is already under way')) {
    const keep = (finalUser.split('## KEEP (leave exactly as written)')[1] || '').split('## CHARACTER CARD')[0];
    const settings = (finalUser.split('## SETTING DETAILS')[1] || '').split('## CHARACTER CARD')[0].trim();
    if (finalUser.includes('Name: Elara')) return ['fit', JSON.stringify({ description: `Elara, fitted. DECISIONS: ${settings.replace(/\n/g, ' ')}`, personality: '', scenario: '' })];
    const desc = 'Bram is a gruff blacksmith.' + (keep.includes('younger brother') ? " {{user}} is Bram's younger brother." : '');
    return ['fit', JSON.stringify({ description: desc, personality: 'Gruff but kind.', scenario: 'Bram runs the forge in the town where the story is.' })];
  }
  if (sys.includes('continuity editor')) return ['check', JSON.stringify({ issues: [] })];
  if (sys.includes('running scene notes')) return ['tracker', JSON.stringify({ scene: { location: '', time: '', present: [], situation: '' }, entries: [] })];
  const who = (j.messages.map((m) => m.content).join('\n').match(/Write the next reply only as ([^.]+)\./) || [])[1] || 'solo';
  return ['req', `*nods* "Hello from ${who}". Turn ${j.messages.length}.`];
}

// Peak number of requests of each kind in flight at once (GET /__stats), to catch parallel calls.
const inFlight = {};
const peak = {};

http.createServer((req, res) => {
  if (req.url === '/__stats') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ peak })); }
  if (req.url === '/__reset') { for (const k of Object.keys(peak)) delete peak[k]; return res.end('ok'); }
  if (req.url.startsWith('/v1/models')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'mock-a' }, { id: 'mock-b' }] })); }
  if (req.url.startsWith('/v1/chat/completions')) {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const j = JSON.parse(b);
      const [kind, text] = reply(j);
      fs.writeFileSync(path.join(out, `last-${kind}.json`), JSON.stringify(j, null, 2));
      fs.appendFileSync(path.join(out, 'requests.log'), kind + '\n');
      inFlight[kind] = (inFlight[kind] || 0) + 1;
      peak[kind] = Math.max(peak[kind] || 0, inFlight[kind]);
      res.on('close', () => { inFlight[kind]--; });
      if (!j.stream) {
        // a short delay so overlapping requests would actually overlap
        return setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); }, 150);
      }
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
