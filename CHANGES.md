# ChatForge — changes & code map

Two parts:

1. **Change log:** what changed in each version, which files were changed or added, and where that code is.
2. **Where things are:** every feature and the lines it occupies, so anything can be found later.

Line numbers in this file are kept current automatically: `node tools/codemap.mjs` rewrites every range after each change, including ranges in older entries when the code has moved. Each range carries a hidden tag naming the code section it points at, so they never drift.

---

## Change log

Newest first. "Build #N" is the number on the GitHub release (Releases → latest).

### Build #22 — 2026-12-15 — Change log & code map

This document and the tooling that keeps it accurate. No change to how the app behaves.

- **Added** `CHANGES.md`: this file.
- **Added** `tools/codemap.mjs`: rewrites the line numbers in this file from the code's section headers. It runs `--check` to fail if anything is out of date or missing. Whole file: lines 1–96 <!--loc:tools/codemap.mjs-->.
- **Added** `CLAUDE.md`: standing instructions that every change gets an entry here and the line numbers get refreshed.
- **Changed** `www/js/native.js`: section headers added (HTTP, Saving files, Back button, Physical keyboard detection). Code unchanged.
- **Changed** `www/js/ui.js`: section headers added. Code unchanged.
- **Changed** `www/js/app.js`: `#region` markers around the greeting generator, lorebook editor, persona split, chat background and Director display, so they can be located. Code unchanged.
- **Changed** `.github/workflows/build-apk.yml`: commits that only touch documentation, tests or tools no longer rebuild the APK. The trigger is at lines 3–13 <!--loc:.github/workflows/build-apk.yml#region:Build triggers-->.

### Build #21 — 2026-12-13 — Hide the on-screen keyboard while a physical keyboard is connected

- **Added** `android/app/src/main/java/com/chatforge/app/HardwareKeyboardPlugin.java`: native plugin that reports whether a physical keyboard is connected, and when that changes. Whole file: lines 1–81 <!--loc:android/app/src/main/java/com/chatforge/app/HardwareKeyboardPlugin.java-->.
- **Changed** `android/app/src/main/java/com/chatforge/app/MainActivity.java`: registers the plugin, at line 9 <!--loc:android/app/src/main/java/com/chatforge/app/MainActivity.java@registerPlugin(HardwareKeyboardPlugin.class)-->.
- **Changed** `www/js/native.js`: `watchHardwareKeyboard()` is at lines 104–118 <!--loc:www/js/native.js#Physical keyboard detection-->.
- **Changed** `www/js/app.js`:
  - hiding and restoring the on-screen keyboard is at lines 106–151 <!--loc:www/js/app.js#physical keyboard-->
  - the Settings → Typing panel starts at line 462 <!--loc:www/js/app.js@<h2>Typing</h2>-->
  - startup hook is at line 2689 <!--loc:www/js/app.js@  initPhysicalKeyboard();-->
- **Changed** `www/js/db.js`: the `softKeyboard` setting default is at line 88 <!--loc:www/js/db.js@softKeyboard: 'auto'-->.
- **Added** `tests/keyboard.e2e.cjs`: browser test. Whole file: lines 1–83 <!--loc:tests/keyboard.e2e.cjs-->.

---

## Where things are

### App shell
- Startup: `www/js/app.js` lines 2670–2711 <!--loc:www/js/app.js#BOOT-->
- Screens & navigation (routing): `www/js/app.js` lines 153–196 <!--loc:www/js/app.js#routing-->
- Home tabs (Chats / Characters / Personas / Worlds / Settings): `www/js/app.js` lines 198–418 <!--loc:www/js/app.js#HOME-->
- Saving data (helpers): `www/js/app.js` lines 44–104 <!--loc:www/js/app.js#persistence helpers-->
- Database, defaults & data shapes: `www/js/db.js` lines 1–166 <!--loc:www/js/db.js-->
  - settings defaults & upgrades: lines 50–119 <!--loc:www/js/db.js#Settings-->
  - new character / lorebook / chat / persona / world / message: lines 121–166 <!--loc:www/js/db.js#Model factories-->
- Page & PWA files: `www/index.html` lines 1–16 <!--loc:www/index.html-->, `www/sw.js` lines 1–10 <!--loc:www/sw.js-->, `www/manifest.webmanifest` lines 1–12 <!--loc:www/manifest.webmanifest-->

### Android & native bridges
- Android app entry (registers native plugins): `android/app/src/main/java/com/chatforge/app/MainActivity.java` lines 1–12 <!--loc:android/app/src/main/java/com/chatforge/app/MainActivity.java-->
- Physical keyboard plugin: `android/app/src/main/java/com/chatforge/app/HardwareKeyboardPlugin.java` lines 1–81 <!--loc:android/app/src/main/java/com/chatforge/app/HardwareKeyboardPlugin.java-->
- Network requests (falls back to native HTTP for CORS): `www/js/native.js` lines 7–64 <!--loc:www/js/native.js#HTTP (with native fallback for CORS)-->
- Saving / sharing files: `www/js/native.js` lines 66–93 <!--loc:www/js/native.js#Saving files-->
- Hardware back button: `www/js/native.js` lines 95–102 <!--loc:www/js/native.js#Back button-->
- Capacitor config: `capacitor.config.json` lines 1–11 <!--loc:capacitor.config.json-->
- APK build (GitHub Actions): `.github/workflows/build-apk.yml` lines 1–61 <!--loc:.github/workflows/build-apk.yml-->

### Chat
- Chat screen (messages, composer, swipes, message menu): `www/js/app.js` lines 1742–2668 <!--loc:www/js/app.js#CHAT-->
- Sending, replies, regenerate, continue: `www/js/app.js` lines 2140–2234 <!--loc:www/js/app.js#generation flow-->
- Starting a new chat: `www/js/app.js` lines 282–354 <!--loc:www/js/app.js#new chat-->
- Chat settings screen: `www/js/app.js` lines 2591–2668 <!--loc:www/js/app.js#chat settings-->
- Prompt assembly (system prompt, persona, history, Director note, hidden continue note): `www/js/engine.js` lines 93–289 <!--loc:www/js/engine.js#Prompt building-->
- Talking to the AI API (streaming, model list): `www/js/engine.js` lines 291–375 <!--loc:www/js/engine.js#Generation-->
- Who speaks next in group chats: `www/js/engine.js` lines 377–401 <!--loc:www/js/engine.js#Group turn selection-->
- Opening post guidance: `www/js/app.js` lines 2236–2326 <!--loc:www/js/app.js#opening post-->
- Director display: `www/js/app.js` lines 1907–1917 <!--loc:www/js/app.js#region:Director display-->. Director styles: `www/css/app.css` lines 283–292 <!--loc:www/css/app.css#director-->
- Chat background image: `www/js/app.js` lines 1868–1895 <!--loc:www/js/app.js#region:Chat background-->. Styles: `www/css/app.css` lines 245–266 <!--loc:www/css/app.css#chat background-->
- Rewrite part of a post: `www/js/app.js` lines 1969–2095 <!--loc:www/js/app.js#rewrite part of a post-->
- Write for me (impersonate): `www/js/app.js` lines 2097–2138 <!--loc:www/js/app.js#write for me (impersonate)-->
- Prompts for rewrite & write for me: `www/js/engine.js` lines 626–660 <!--loc:www/js/engine.js#Impersonate & partial rewrite-->

### Continuity check
- Running checks, review & fixes: `www/js/app.js` lines 2328–2366 <!--loc:www/js/app.js#continuity check-->
- Checker prompt & parsing: `www/js/engine.js` lines 403–498 <!--loc:www/js/engine.js#Continuity check-->
- Styles: `www/css/app.css` lines 268–281 <!--loc:www/css/app.css#continuity check-->

### Scene tracker
- Updating the notes: `www/js/app.js` lines 2368–2497 <!--loc:www/js/app.js#scene tracker-->
- Tracker screen: `www/js/app.js` lines 2499–2589 <!--loc:www/js/app.js#scene tracker view-->
- Tracker prompt, merging & what's sent to the bot: `www/js/engine.js` lines 520–624 <!--loc:www/js/engine.js#Scene tracker-->
- Styles: `www/css/app.css` lines 294–303 <!--loc:www/css/app.css#scene tracker-->

### Characters
- Character editor: `www/js/app.js` lines 1315–1490 <!--loc:www/js/app.js#CHARACTER EDITOR-->
- Greeting generator: `www/js/app.js` lines 1402–1488 <!--loc:www/js/app.js#region:Greeting generator-->
- Creating & importing characters / lorebooks: `www/js/app.js` lines 356–418 <!--loc:www/js/app.js#character / lorebook creation & import-->
- Card formats (Tavern V1/V2/V3, JSON): `www/js/cards.js` lines 93–191 <!--loc:www/js/cards.js#Format conversion-->
- PNG card reading & writing: `www/js/cards.js` lines 6–91 <!--loc:www/js/cards.js#PNG tEXt chunk helpers-->
- Importing files: `www/js/cards.js` lines 240–257 <!--loc:www/js/cards.js#File import-->
- Avatars & images: `www/js/cards.js` lines 193–238 <!--loc:www/js/cards.js#Images-->

### Fit to story
- Panel, analysis and saved fits: `www/js/app.js` lines 927–1084 <!--loc:www/js/app.js#fit a character to the story-->
- Prompts (card analysis, setting clashes, rewrite): `www/js/engine.js` lines 699–785 <!--loc:www/js/engine.js#Fit a card to an ongoing story-->
- Styles: `www/css/app.css` lines 331–339 <!--loc:www/css/app.css#fit to story-->

### Worlds
- Adaptations, cast for each chat, world editor: `www/js/app.js` lines 1086–1313 <!--loc:www/js/app.js#WORLDS-->
  - Worlds tab (library): lines 1223–1313 <!--loc:www/js/app.js#worlds library (Worlds tab)-->
- Adaptation prompt & world rules: `www/js/engine.js` lines 662–697 <!--loc:www/js/engine.js#Worlds-->
- Styles: `www/css/app.css` lines 317–329 <!--loc:www/css/app.css#worlds-->

### Lorebooks
- Lorebook editor: `www/js/app.js` lines 1496–1603 <!--loc:www/js/app.js#region:Lorebook editor-->
- Keyword matching & activation: `www/js/engine.js` lines 20–91 <!--loc:www/js/engine.js#Lorebooks-->

### Personas
- Personas tab, editor, folders, import: `www/js/app.js` lines 644–1084 <!--loc:www/js/app.js#PERSONAS-->
- Split with AI: `www/js/app.js` lines 873–906 <!--loc:www/js/app.js#region:Persona split-->. Prompt: `www/js/engine.js` lines 500–518 <!--loc:www/js/engine.js#Persona splitting-->
- Import from Chub: `www/js/cards.js` lines 388–423 <!--loc:www/js/cards.js#Chub account: personas-->
- Styles: `www/css/app.css` lines 228–243 <!--loc:www/css/app.css#personas-->

### Bot browser (Chub & Botbooru)
- Browser screen: `www/js/app.js` lines 1605–1740 <!--loc:www/js/app.js#CHUB BROWSER-->
- Chub search & import: `www/js/cards.js` lines 259–345 <!--loc:www/js/cards.js#Chub.ai-->
- Merging results from several sites: `www/js/cards.js` lines 347–386 <!--loc:www/js/cards.js#Multi-site bot browsing-->
- Botbooru: `www/js/botbooru.js` lines 1–59 <!--loc:www/js/botbooru.js-->

### Settings
- Settings screen (connections, generation, prompts, Helper AI, backups…): `www/js/app.js` lines 420–642 <!--loc:www/js/app.js#SETTINGS-->
- Physical keyboard handling: `www/js/app.js` lines 106–151 <!--loc:www/js/app.js#physical keyboard-->

### Shared UI
- Escaping & message formatting: `www/js/ui.js` lines 3–32 <!--loc:www/js/ui.js#DOM & formatting-->
- Toasts, sheets, menus, dialogs: `www/js/ui.js` lines 34–119 <!--loc:www/js/ui.js#Toasts, sheets & dialogs-->
- Icons: `www/js/ui.js` lines 135–157 <!--loc:www/js/ui.js#Icons-->
- Base styles: `www/css/app.css` lines 1–339 <!--loc:www/css/app.css-->

### Tests
- Fake AI server for tests: `tests/mock-server.mjs` lines 1–86 <!--loc:tests/mock-server.mjs-->
- Core chat: `tests/core.e2e.cjs` lines 1–58 <!--loc:tests/core.e2e.cjs-->
- Worlds: `tests/worlds.e2e.cjs` lines 1–142 <!--loc:tests/worlds.e2e.cjs-->
- Fit to story: `tests/fit.e2e.cjs` lines 1–135 <!--loc:tests/fit.e2e.cjs-->
- Physical keyboard: `tests/keyboard.e2e.cjs` lines 1–83 <!--loc:tests/keyboard.e2e.cjs-->
