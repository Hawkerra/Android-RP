// Smoke test of core chat features. Needs tests/mock-server.mjs running on :8765.
const { chromium } = require('/opt/node-tools/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, '.out');
const lastReq = () => JSON.parse(fs.readFileSync(path.join(OUT, 'last-req.json')));
const CHROME = fs.existsSync('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome') ? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' : undefined;

(async () => {
  const b = await chromium.launch({ executablePath: CHROME });
  const p = await (await b.newContext({ viewport: { width: 400, height: 820 } })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  let failed = 0;
  const step = async (name, fn) => {
    try { await fn(); console.log('OK  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message.split('\n')[0]); await p.screenshot({ path: path.join(OUT, `fail-${name.replace(/\W+/g, '_')}.png`) }); }
  };
  const idle = () => p.waitForFunction(() => document.querySelector('#sendBtn svg rect') === null);
  const go = (h) => p.evaluate((h) => { location.hash = h; }, h);
  const mkChar = async (name, greet) => { await go('/characters'); await p.click('.fab'); await p.fill('[data-bind=name]', name); await p.fill('[data-bind=description]', `${name} is a test character.`); await p.fill('[data-bind=first_mes]', greet); await p.waitForTimeout(450); };

  await p.goto('http://localhost:8765/#/settings');
  await step('setup', async () => {
    await p.fill('[data-cbind=baseUrl]', 'http://localhost:8765/v1'); await p.selectOption('[data-cbind=provider]', 'openai');
    await p.selectOption('[data-bind="continuity.mode"]', 'off'); await p.selectOption('[data-bind="tracker.mode"]', 'off'); await p.waitForTimeout(400);
    await mkChar('Aria', 'Hi {{user}}.'); await mkChar('Bram', 'Bram grunts.');
  });
  await step('solo chat, swipe', async () => {
    await go('/chats'); await p.click('.fab'); await p.click('.sheet .pick >> text=Aria'); await p.click('.sheet [data-x="1"]');
    await p.waitForSelector('.msg.char >> text=Hi User.');
    await p.fill('#input', 'hello'); await p.click('#sendBtn'); await p.waitForSelector('.msg.char >> text=Hello from solo'); await idle();
    await p.locator('.msg.char').last().locator('[data-act=swipeR]').click(); await p.waitForSelector('.swipes >> text=2/2'); await idle();
  });
  await step('director applies once', async () => {
    await p.click('#dirBtn'); await p.fill('#dirText', 'Thunder rolls');
    await p.fill('#input', 'go on'); await p.click('#sendBtn'); await p.waitForFunction(() => document.querySelectorAll('.msg.char').length >= 3); await idle();
    if (!lastReq().messages.at(-1).content.includes("Director's note for this reply: Thunder rolls")) throw new Error('note missing');
    if (await p.inputValue('#dirText') !== '') throw new Error('not cleared');
  });
  await step('empty send = hidden continue note', async () => {
    await p.click('#sendBtn'); await p.waitForFunction(() => document.querySelectorAll('.msg.char').length >= 4); await idle();
    if (!lastReq().messages.some((m) => m.role === 'user' && m.content.startsWith('[OOC:'))) throw new Error('no OOC note');
    if (await p.locator('.msg.user').count() !== 2) throw new Error('note shown in chat');
  });
  await step('write for me fills the box', async () => {
    await p.fill('#input', 'wave'); await p.click('#impBtn');
    await p.waitForFunction(() => document.querySelector('#impBtn').textContent === '✍' && document.querySelector('#input').value.length > 0);
    if (!lastReq().messages.at(-1).content.includes("Write User's next post now")) throw new Error('wrong instruction');
  });
  await step('group chat round robin', async () => {
    await go('/chats'); await p.click('.fab'); await p.click('.sheet .pick >> text=Aria'); await p.click('.sheet .pick >> text=Bram'); await p.click('.sheet [data-x="1"]');
    await p.click('.top .title span'); await p.selectOption('[data-bind=groupMode]', 'round'); await p.waitForTimeout(400); await p.click('[data-act=back]');
    await p.fill('#input', 'everyone'); await p.click('#sendBtn');
    await p.waitForSelector('.msg.char >> text=Hello from Aria'); await p.waitForSelector('.msg.char >> text=Hello from Bram'); await idle();
  });
  console.log(errs.length ? 'page errors: ' + errs.join(' | ') : 'no page errors');
  await b.close();
  process.exit(failed || errs.length ? 1 : 0);
})();
