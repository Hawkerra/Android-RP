// Browser test for fitting a character to an ongoing story. Needs tests/mock-server.mjs on :8765.
const { chromium } = require('/opt/node-tools/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, '.out');
const lastOf = (k) => JSON.parse(fs.readFileSync(path.join(OUT, `last-${k}.json`)));
const CHROME = fs.existsSync('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome') ? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' : undefined;

(async () => {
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
  const go = (h) => p.evaluate((h) => { location.hash = h; }, h);
  const chat = (id) => p.evaluate(async (id) => { const { db } = await import('./js/db.js'); return db.get('chats', id); }, id);
  const mkChar = async (name, desc, scen = '') => { await go('/characters'); await p.click('.fab'); await p.fill('[data-bind=name]', name); await p.fill('[data-bind=description]', desc); if (scen) await p.fill('[data-bind=scenario]', scen); await p.fill('[data-bind=first_mes]', `${name} is here.`); await p.waitForTimeout(450); };
  let chatId, bramId;

  await p.goto('http://localhost:8765/#/settings');
  await step('setup + story under way', async () => {
    await p.fill('[data-cbind=baseUrl]', 'http://localhost:8765/v1'); await p.selectOption('[data-cbind=provider]', 'openai');
    await p.selectOption('[data-bind="continuity.mode"]', 'off'); await p.selectOption('[data-bind="tracker.mode"]', 'off'); await p.waitForTimeout(400);
    // A Helper AI connection that can't answer: rewriting characters must go to the main connection instead.
    await p.click('[data-act=addConn]'); await p.waitForTimeout(300);
    const helper = p.locator('.conn').last();
    await helper.locator('[data-cbind=name]').fill('Dead helper'); await helper.locator('[data-cbind=baseUrl]').fill('http://localhost:9/v1'); await p.waitForTimeout(400);
    await go('/chats'); await go('/settings'); await p.waitForSelector('[data-bind="helper.connectionId"]');
    await p.selectOption('[data-bind="helper.connectionId"]', { label: 'Dead helper' }); await p.waitForTimeout(400);
    await mkChar('Aria', 'Aria is a scout.');
    await mkChar('Bram', "Bram is a gruff blacksmith. {{user}} is Bram's younger brother.", '{{user}} comes home after years away.');
    bramId = (await p.evaluate(() => location.hash)).split('/')[2];
    await go('/chats'); await p.click('.fab'); await p.click('.sheet .pick >> text=Aria'); await p.click('.sheet [data-x="1"]'); await p.waitForSelector('#input');
    chatId = (await p.evaluate(() => location.hash)).split('/')[2];
    await p.fill('#input', 'We reach the town gates.'); await p.click('#sendBtn'); await p.waitForSelector('.msg.char >> text=Hello from'); await idle();
  });
  await step('adding a character mid-story offers the fit and finds the assumptions', async () => {
    await go(`/chat/${chatId}/settings`); await p.click('[data-act=add]'); await p.click('.sheet .pick >> text=Bram'); await p.click('.sheet [data-x="1"]');
    await p.waitForSelector('.sheet >> text=Fit Bram to this story');
    await p.waitForSelector(".sheet .claim >> text=You are Bram's younger brother");
    await p.screenshot({ path: path.join(OUT, 'fit-claims.png') });
  });
  await step('fit without keeping: assumptions removed, card untouched', async () => {
    await p.click('.sheet [data-x=fit]'); await p.waitForSelector('.sheet [data-d]');
    const fitReq = lastOf('fit').messages[1].content;
    if (!fitReq.includes('We reach the town gates.') || !fitReq.includes('{{user}} is called User')) throw new Error('story context missing');
    if (!/## KEEP[^\n]*\n\n\(nothing\)/.test(fitReq)) throw new Error('keep list not empty');
    if ((await p.inputValue('.sheet [data-d]')).includes('younger brother')) throw new Error('assumption kept');
    await p.screenshot({ path: path.join(OUT, 'fit-result.png') });
    await p.click('.sheet [data-x=save]'); await p.waitForSelector('.badge >> text=Fitted to story');
    const c = await chat(chatId);
    if (!c.fits[bramId]) throw new Error('fit not saved');
    const card = await p.evaluate(async (id) => { const { db } = await import('./js/db.js'); return db.get('characters', id); }, bramId);
    if (!card.description.includes('younger brother')) throw new Error('card was modified');
  });
  await step('prompt uses the fitted version, plus an entrance', async () => {
    await go('/chat/' + chatId); await p.waitForSelector('.speakers');
    await p.click('.speaker >> text=Bram'); await p.waitForSelector('.msg.char >> text=Hello from Bram'); await idle();
    const msgs = lastOf('req').messages; const all = msgs.map((m) => m.content).join('\n');
    if (all.includes('younger brother') || all.includes('comes home after years away')) throw new Error('card assumptions leaked into prompt');
    if (!all.includes('Bram is a gruff blacksmith.') || !all.includes('Bram runs the forge')) throw new Error('fitted text missing');
    if (!msgs.at(-1).content.includes("This is Bram's first appearance in this story")) throw new Error('no entrance note');
  });
  await step('second turn: no entrance note', async () => {
    await p.click('.speaker >> text=Bram'); await p.waitForFunction(() => document.querySelectorAll('.msg.char').length >= 3); await idle();
    if (lastOf('req').messages.at(-1).content.includes('first appearance')) throw new Error('entrance repeated');
  });
  await step('refit keeping an item', async () => {
    await go(`/chat/${chatId}/settings`); await p.click(`[data-act=fit][data-id="${bramId}"]`); await p.click('.menu-item >> text=Refit');
    await p.waitForSelector('.sheet .claim'); await p.check('.sheet [data-keep="0"]');
    await p.click('.sheet [data-x=fit]'); await p.waitForSelector('.sheet [data-d]');
    if (!(await p.inputValue('.sheet [data-d]')).includes("younger brother")) throw new Error('kept item dropped');
    await p.click('.sheet [data-x=save]'); await p.waitForTimeout(300);
    const c = await chat(chatId);
    if (!c.fits[bramId].keep.includes("You are Bram's younger brother")) throw new Error('keep not stored');
  });
  await step('world adaptation builds on the fitted version', async () => {
    await p.evaluate(() => fetch('/__reset'));
    await go('/worlds'); await p.click('.fab'); await p.fill('[data-bind=name]', 'Ashlands'); await p.fill('[data-bind=everyone]', 'grey skin'); await p.waitForTimeout(500);
    await go(`/chat/${chatId}/settings`); await p.selectOption('#worldSel', { label: 'Ashlands' });
    await until(async (id) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return Object.keys(c.adaptations || {}).length >= 2; }, chatId);
    const c = await chat(chatId);
    if (!c.adaptations[bramId]) throw new Error('no adaptation for Bram: ' + JSON.stringify(Object.fromEntries(Object.entries(c.adaptations).map(([k, v]) => [k, v.text.slice(0, 50)]))) + ' cast=' + JSON.stringify(c.characterIds) + ' bram=' + bramId);
    if (c.adaptations[bramId].text !== "Bram is a gruff blacksmith. {{user}} is Bram's younger brother. [ADAPTED: grey skin]") throw new Error('adaptation not built on fit: ' + c.adaptations[bramId].text);
    const { peak } = await p.evaluate(() => fetch('/__stats').then((r) => r.json()));
    if (peak.adapt !== 1) throw new Error(`adaptations ran in parallel (peak ${peak.adapt})`);
  });
  await step('remove fit returns to the card', async () => {
    await p.selectOption('#worldSel', ''); await p.waitForTimeout(300);
    await p.click(`[data-act=fit][data-id="${bramId}"]`); await p.click('.menu-item >> text=Remove fit');
    await until(async ([id, b]) => { const { db } = await import('./js/db.js'); const c = await db.get('chats', id); return !c.fits[b]; }, [chatId, bramId]);
    await go('/chat/' + chatId); await p.waitForSelector('.speakers'); await p.click('.speaker >> text=Bram'); await p.waitForFunction(() => document.querySelectorAll('.msg.char').length >= 4); await idle();
    if (!lastOf('req').messages[0].content.includes('comes home after years away')) throw new Error('card not back in use');
  });
  await step('setting clashes: describe a change or keep as is', async () => {
    await mkChar('Elara', 'Elara is the princess of the fantasy kingdom of Eldoria. She casts spells.');
    const elaraId = (await p.evaluate(() => location.hash)).split('/')[2];
    await go(`/chat/${chatId}/settings`); await p.fill('[data-bind=world]', 'Modern-day Seattle, 2026.'); await p.waitForTimeout(500);
    await p.click('[data-act=add]'); await p.click('.sheet .pick >> text=Elara'); await p.click('.sheet [data-x="1"]');
    await p.waitForSelector('.sheet .conflict >> text=fantasy kingdom of Eldoria');
    const analyze = lastOf('analyze').messages[1].content;
    if (!analyze.includes('Modern-day Seattle')) throw new Error('analysis lacks the story');
    if ((await p.getAttribute('.sheet [data-cnote="0"]', 'placeholder')) !== 'e.g. heiress to a powerful family') throw new Error('no suggestion hint');
    await p.fill('.sheet [data-cnote="0"]', "Her 'kingdom' is her family's tech company");
    await p.check('.sheet [data-ckeep="1"]');
    if (!(await p.isDisabled('.sheet [data-cnote="1"]'))) throw new Error('kept clash still editable');
    await p.screenshot({ path: path.join(OUT, 'fit-conflicts.png') });
    await p.click('.sheet [data-x=fit]'); await p.waitForSelector('.sheet [data-d]');
    const d = await p.inputValue('.sheet [data-d]');
    if (!d.includes("CHANGE as the player describes: Her 'kingdom' is her family's tech company")) throw new Error('change note not passed: ' + d);
    if (!/She casts spells[^→]*→ KEEP exactly as written/.test(d)) throw new Error('keep not passed: ' + d);
    await p.click('.sheet [data-x=save]'); await p.waitForTimeout(300);
    // refit starts from the saved decisions
    await p.click(`[data-act=fit][data-id="${elaraId}"]`); await p.click('.menu-item >> text=Refit');
    await p.waitForSelector('.sheet .conflict');
    if ((await p.inputValue('.sheet [data-cnote="0"]')) !== "Her 'kingdom' is her family's tech company") throw new Error('note not remembered');
    if (!(await p.isChecked('.sheet [data-ckeep="1"]'))) throw new Error('keep not remembered');
    await p.click('.sheet [data-x=asis]');
  });
  console.log(errs.length ? 'page errors: ' + errs.join(' | ') : 'no page errors');
  await b.close();
  process.exit(failed || errs.length ? 1 : 0);
})();
