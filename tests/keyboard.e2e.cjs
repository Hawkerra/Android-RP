// Browser test for hiding the on-screen keyboard while a physical keyboard is connected.
// Fakes the native HardwareKeyboard plugin. Needs tests/mock-server.mjs on :8765.
const { chromium } = require('/opt/node-tools/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, '.out');
const CHROME = fs.existsSync('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome') ? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome' : undefined;

(async () => {
  const b = await chromium.launch({ executablePath: CHROME });
  let failed = 0;
  const errs = [];
  const run = async (label, fakeNative, body) => {
    const ctx = await b.newContext({ viewport: { width: 400, height: 820 } });
    if (fakeNative) {
      await ctx.addInitScript(() => {
        window.__kb = false;
        window.Capacitor = {
          isNativePlatform: () => true,
          Plugins: { HardwareKeyboard: { status: async () => ({ connected: window.__kb }), addListener: (n, cb) => { window.__kbChange = (c) => { window.__kb = c; cb({ connected: c }); }; } } },
        };
      });
    }
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errs.push(e.message));
    const step = async (name, fn) => {
      try { await fn(p); console.log('OK  ', `${label}: ${name}`); } catch (e) { failed++; console.log('FAIL', `${label}: ${name}`, '-', e.message.split('\n')[0]); await p.screenshot({ path: path.join(OUT, `fail-kb-${name.replace(/\W+/g, '_')}.png`) }); }
    };
    await p.goto('http://localhost:8765/#/settings'); await p.waitForSelector('[data-bind=softKeyboard]');
    await body(step, p);
    await ctx.close();
  };
  const im = (p, sel) => p.getAttribute(sel, 'inputmode');
  const go = (p, h) => p.evaluate((h) => { location.hash = h; }, h);

  await run('native', true, async (step, p) => {
    await step('no keyboard: fields untouched', async () => {
      if (await im(p, '[data-cbind=baseUrl]') !== 'url') throw new Error('url inputmode lost');
      if (await im(p, '[data-bind="persona.name"], [data-cbind=name]') === 'none') throw new Error('hidden without keyboard');
    });
    await step('keyboard connects: every text field hidden, incl. new ones', async () => {
      await p.evaluate(() => window.__kbChange(true));
      if (await im(p, '[data-cbind=baseUrl]') !== 'none') throw new Error('existing field not hidden');
      await go(p, '/characters'); await p.click('.fab'); await p.waitForSelector('[data-bind=description]');
      if (await im(p, '[data-bind=description]') !== 'none') throw new Error('new screen field not hidden');
      await go(p, '/chats'); await p.click('.fab'); await p.waitForSelector('.sheet [data-f]');
      if (await im(p, '.sheet [data-f]') !== 'none') throw new Error('sheet field not hidden');
      await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelectorAll('.sheet-wrap').forEach((w) => w.click()));
    });
    await step('checkboxes and sliders are left alone', async () => {
      await go(p, '/settings'); await p.waitForSelector('[data-bind="gen.stream"]');
      if (await im(p, '[data-bind="gen.stream"]') !== null || await im(p, '[data-bind="gen.temperature"]') !== null) throw new Error('non-text input touched');
    });
    await step('setting "Always show it" restores the keyboard', async () => {
      await p.selectOption('[data-bind=softKeyboard]', 'show');
      if (await im(p, '[data-cbind=baseUrl]') !== 'url') throw new Error('url inputmode not restored');
      if (await im(p, '[data-cbind=apiKey]') !== null) throw new Error('field still hidden');
      await p.selectOption('[data-bind=softKeyboard]', 'auto');
      if (await im(p, '[data-cbind=baseUrl]') !== 'none') throw new Error('not re-hidden');
    });
    await step('keyboard disconnects: everything restored', async () => {
      await p.evaluate(() => window.__kbChange(false));
      if (await im(p, '[data-cbind=baseUrl]') !== 'url') throw new Error('url inputmode not restored');
      if (await im(p, '[data-cbind=apiKey]') !== null) throw new Error('field still hidden');
    });
    await step('setting is saved', async () => {
      await p.selectOption('[data-bind=softKeyboard]', 'show'); await p.waitForTimeout(500); await p.reload(); await p.waitForSelector('[data-bind=softKeyboard]');
      if (await p.inputValue('[data-bind=softKeyboard]') !== 'show') throw new Error('not persisted');
    });
  });

  await run('browser', false, async (step, p) => {
    await step('a real key press switches to physical-keyboard mode', async () => {
      if (await im(p, '[data-cbind=baseUrl]') !== 'url') throw new Error('hidden too early');
      await p.click('[data-cbind=name]'); await p.keyboard.press('a');
      if (await im(p, '[data-cbind=baseUrl]') !== 'none') throw new Error('fallback did not detect keyboard');
    });
  });

  console.log(errs.length ? 'page errors: ' + errs.join(' | ') : 'no page errors');
  await b.close();
  process.exit(failed || errs.length ? 1 : 0);
})();
