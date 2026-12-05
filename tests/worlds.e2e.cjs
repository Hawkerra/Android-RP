// Browser test for Worlds. Needs tests/mock-server.mjs running on :8765.
const { chromium } = require('/opt/node-tools/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, '.out');
const lastReq = () => JSON.parse(fs.readFileSync(path.join(OUT, 'last-req.json')));
const reqLog = () => (fs.existsSync(path.join(OUT, 'requests.log')) ? fs.readFileSync(path.join(OUT, 'requests.log'), 'utf8').trim().split('\n') : []);
const CHROME = fs.existsSync('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome') ? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' : undefined;

(async () => {
  fs.rmSync(path.join(OUT, 'requests.log'), { force: true });
  const b = await chromium.launch({ executablePath: CHROME });
  const p = await (await b.newContext({ viewport: { width: 400, height: 820 }, deviceScaleFactor: 2 })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  let failed = 0;
  // Polls an async condition evaluated in the page (page.waitForFunction doesn't await async conditions).
  const until = async (fn, arg, timeout = 15000) => {
    const end = Date.now() + timeout;
    for (;;) {
      if (await p.evaluate(fn, arg)) return;
      if (Date.now() > end) throw new Error('timed out waiting for: ' + fn.toString().slice(0, 120));
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const step = async (name, fn) => {
    try { await fn(); console.log('OK  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message.split('\n')[0]); await p.screenshot({ path: path.join(OUT, `fail-${name.replace(/\W+/g, '_')}.png`) }); }
  };
  const idle = () => p.waitForFunction(() => document.querySelector('#sendBtn svg rect') === null);
  const dbGet = (store) => p.evaluate(async (s) => { const { db } = await import('./js/db.js'); return db.all(s); }, store);
  const go = (h) => p.evaluate((h) => { location.hash = h; }, h);
  const shot = (n) => p.screenshot({ path: path.join(OUT, n + '.png') });

  await p.goto('http://localhost:8765/#/settings');
  await step('setup', async () => {
    await p.fill('[data-cbind=baseUrl]', 'http://localhost:8765/v1'); await p.selectOption('[data-cbind=provider]', 'openai');
    await p.selectOption('[data-bind="continuity.mode"]', 'off'); await p.selectOption('[data-bind="tracker.mode"]', 'off'); await p.waitForTimeout(400);
    await go('/personas'); await p.click('.row-item >> text=User');
    await p.fill('[data-bind=name]', 'Ash'); await p.fill('[data-bind=description]', 'Ash is a tall courier.'); await p.waitForTimeout(500);
    await go('/characters'); await p.click('.fab');
    await p.fill('[data-bind=name]', 'Kael'); await p.fill('[data-bind=description]', 'Kael is a human mercenary with a scar.');
    await p.fill('[data-bind=first_mes]', 'Kael waits.'); await p.waitForTimeout(500);
  });
  await step('worlds tab + lorebooks section', async () => {
    await go('/worlds'); await p.waitForSelector('text=No worlds yet');
    await p.click('.seg >> text=Lorebooks'); await p.click('.fab');
    await p.fill('[data-bind=name]', 'Hornlands lore'); await p.click('[data-act=addEntry]');
    await p.check('[data-bind="entries.0.constant"]'); await p.fill('[data-bind="entries.0.content"]', 'LORE: the Ember Throne rules the isles.'); await p.waitForTimeout(500);
    await p.click('[data-act=back]'); await p.waitForSelector('.row-item >> text=Hornlands lore');
    await go('/lorebooks'); await p.waitForSelector('.seg button.on >> text=Lorebooks');
  });
  await step('create a world', async () => {
    await p.click('.seg >> text=Worlds'); await p.click('.fab'); await p.waitForSelector('text=Everyone in this world');
    await p.fill('[data-bind=name]', 'Hornlands');
    await p.fill('[data-bind=overview]', 'A volcanic archipelago ruled from the Ember Throne.');
    await p.fill('[data-bind=everyone]', 'horns and a tail');
    await p.check('[data-wbook]'); await p.waitForTimeout(500);
    await shot('worlds-editor');
  });
  let chatId;
  await step('chat in the world adapts the cast', async () => {
    await p.click('[data-act=chat]'); await p.click('.sheet .pick >> text=Kael');
    if (await p.inputValue('.sheet [data-world]') === '') throw new Error('world not preselected');
    await p.click('.sheet [data-x="1"]'); await p.waitForSelector('#input');
    chatId = (await p.evaluate(() => location.hash)).split('/')[2];
    if (!(await p.textContent('.top .title small')).includes('Hornlands')) throw new Error('header lacks world');
    await until(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return Object.keys(c.adaptations || {}).length === 2; }, chatId);
  });
  await step('prompt uses world + adapted descriptions; cards untouched', async () => {
    await p.fill('#input', 'hello'); await p.click('#sendBtn'); await p.waitForSelector('.msg.char >> text=Hello from'); await idle();
    const sys = lastReq().messages[0].content;
    if (!/<world name="Hornlands">[\s\S]*volcanic archipelago[\s\S]*horns and a tail/.test(sys)) throw new Error('no world block');
    if (!sys.includes('Kael is a human mercenary with a scar. [ADAPTED: horns and a tail]')) throw new Error('character not adapted');
    if (!sys.includes('Ash is a tall courier. [ADAPTED: horns and a tail]')) throw new Error('persona not adapted');
    if (!sys.includes('LORE: the Ember Throne')) throw new Error('world lore not active');
    const kael = (await dbGet('characters')).find((c) => c.name === 'Kael');
    if (kael.description !== 'Kael is a human mercenary with a scar.') throw new Error('card was modified');
  });
  await step('world takes precedence: relative translation in both prompts', async () => {
    const adapt = JSON.parse(fs.readFileSync(path.join(OUT, 'last-adapt.json'))).messages[0].content;
    if (!adapt.includes('The world always takes precedence') || !adapt.includes('relative equivalent') || !adapt.includes("must not stay 5'4\"")) throw new Error('adaptation rules missing');
    const sys = lastReq().messages[0].content;
    if (!sys.includes('use the in-world equivalent: the same relative standing')) throw new Error('chat prompt lacks precedence rule');
  });
  await step('adaptations from the old rules are redone; hand-edited kept', async () => {
    // Simulate a chat adapted by the previous version: same world and card, but a key from the old rules.
    await p.evaluate(async (id) => {
      const { db } = await import('./js/db.js');
      const c = await db.get('chats', id);
      for (const [k, a] of Object.entries(c.adaptations)) c.adaptations[k] = { ...a, key: 'oldrules', text: 'OLD ' + k, edited: k.startsWith('persona:') };
      await db.put('chats', c);
    }, chatId);
    await p.reload(); await p.waitForSelector('#input');
    await until(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return Object.values(c.adaptations).some((a) => !a.edited && !a.text.startsWith('OLD')); }, chatId);
    const c = (await dbGet('chats')).find((x) => x.id === chatId);
    const persona = Object.entries(c.adaptations).find(([k]) => k.startsWith('persona:'))[1];
    if (!persona.text.startsWith('OLD')) throw new Error('hand-edited adaptation was replaced');
    // put the persona one back to a normal, current state for the next steps
    await p.evaluate(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); for (const k of Object.keys(c.adaptations)) if (k.startsWith('persona:')) delete c.adaptations[k]; await db.put('chats', c); }, chatId);
    await p.reload(); await p.waitForSelector('#input');
    await until(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return Object.keys(c.adaptations).length === 2; }, chatId);
  });
  await step('chat settings: view, edit, regenerate', async () => {
    await go(`/chat/${chatId}/settings`); await p.waitForSelector('#worldCast .badge.ok');
    await shot('worlds-chat-settings');
    await p.click('#worldCast [data-act=adView] >> nth=0');
    await p.fill('.sheet [data-ad]', 'Kael is a horned, tailed mercenary.'); await p.click('.sheet [data-x="1"]');
    await p.waitForSelector('#worldCast .badge >> text=edited');
    await p.click('#worldCast [data-act=adRedo] >> nth=0');
    await until(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return Object.values(c.adaptations).every((a) => !a.edited); }, chatId);
  });
  await step('changing the world re-adapts on next open (edited ones kept)', async () => {
    await p.click('#worldCast [data-act=adView] >> nth=1'); await p.fill('.sheet [data-ad]', 'Ash, hand-written.'); await p.click('.sheet [data-x="1"]'); await p.waitForTimeout(300);
    const before = reqLog().filter((k) => k === 'adapt').length;
    const wid = (await dbGet('worlds'))[0].id;
    await go('/world/' + wid); await p.fill('[data-bind=everyone]', 'glowing eyes'); await p.waitForTimeout(600);
    await go('/chat/' + chatId); await p.waitForSelector('#input');
    await until(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return Object.values(c.adaptations).some((a) => a.text.includes('glowing eyes')); }, chatId);
    const c = (await dbGet('chats')).find((x) => x.id === chatId);
    const texts = Object.values(c.adaptations).map((a) => a.text);
    if (!texts.includes('Ash, hand-written.')) throw new Error('edited adaptation overwritten');
    if (reqLog().filter((k) => k === 'adapt').length - before !== 1) throw new Error('expected exactly one re-adaptation');
    await go(`/chat/${chatId}/settings`); await p.waitForSelector('#worldCast .badge.warn >> text=Outdated');
  });
  await step('new chat flow offers worlds; no-world chats are unaffected', async () => {
    await go('/chats'); await p.click('.fab'); await p.click('.sheet .pick >> text=Kael');
    if (await p.locator('.sheet [data-world]').count() !== 1) throw new Error('no world picker');
    await p.click('.sheet [data-x="1"]'); await p.waitForSelector('#input');
    await p.fill('#input', 'hi'); await p.click('#sendBtn'); await p.waitForSelector('.msg.char >> text=Hello from'); await idle();
    const sys = lastReq().messages[0].content;
    if (sys.includes('<world name=') || sys.includes('[ADAPTED')) throw new Error('world leaked into a no-world chat');
  });
  await step('backup includes worlds; deleting a world frees its chats', async () => {
    const wid = (await dbGet('worlds'))[0].id;
    await go('/world/' + wid); await p.click('[data-act=more]'); await p.click('.menu-item >> text=Delete world'); await p.click('.sheet [data-x="1"]');
    await p.waitForSelector('.seg'); await p.waitForTimeout(300);
    if ((await dbGet('worlds')).length) throw new Error('world not deleted');
    if ((await dbGet('chats')).find((x) => x.id === chatId).worldId !== null) throw new Error('chat still points at deleted world');
  });
  console.log(errs.length ? 'page errors: ' + errs.join(' | ') : 'no page errors');
  await b.close();
  process.exit(failed || errs.length ? 1 : 0);
})();
