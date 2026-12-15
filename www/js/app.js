import {
  db, uid, loadSettings, saveSettings, newCharacter, newLorebook, newEntry, newChat, newMessage, newPersona, newWorld, msgText,
  CHUB_PRESETS, DEFAULT_PROMPTS,
} from './db.js';
import {
  importFile, exportCharacterPng, characterToCard, lorebookToJson, lorebookFromJson, blankAvatar, resizeImage,
  chubImportCharacter, chubImportLorebook, parseChubRef, browseSearch, importBrowseResult, BOT_SOURCES,
  chubListPersonas, chubPersonaAvatar,
} from './cards.js';
import {
  buildPrompt, generate, cleanReply, listModels, pickSpeakers, macros, estimateTokens,
  buildContinuityCheck, parseContinuity, locateQuote, PERSONA_SPLIT_PROMPT, parsePersonaSplit,
  emptyTracker, buildTrackerUpdate, parseTrackerUpdate, mergeTracker, openingInstruction,
  impersonateInstruction, rewriteInstruction, cleanRewrite, buildWorldAdaptation, adaptationKey, cleanAdaptation,
  buildFitAnalysis, parseFitAnalysis, buildStoryFit, parseStoryFit, trackerBlock,
} from './engine.js';
import { saveFile, onBack, isNative, watchHardwareKeyboard } from './native.js';
import {
  $, $$, esc, fmt, timeAgo, toast, sheet, menu, confirmBox, promptBox, pickFile, readAsDataUrl,
  autoGrow, debounce, closeTopModal, ICON,
} from './ui.js';

const app = document.getElementById('app');

const S = {
  settings: null,
  chars: {},
  books: {},
  chats: {},
  personas: {},
  worlds: {},
  worldSeg: 'worlds', // Worlds tab: 'worlds' or 'lorebooks'
  homeTab: 'chats',
  personaQuery: '',
  personaFolder: '*',   // '*' = all, '' = unfiled, otherwise a folder name
  abort: null,          // AbortController while generating
  genChatId: null,
  lastPrompt: null,
  openEntries: new Set(),
  editingMsg: null,
  chub: { warned: new Set(), query: '', tags: '', excludeTags: '', sort: 'download_count', page: 1, results: [], loading: false, done: false },
};

// ---------- persistence helpers ----------

const touch = (o) => { o.updated = Date.now(); return o; };
const saveChar = (c) => { S.chars[c.id] = touch(c); return db.put('characters', c); };
const saveBook = (b) => { S.books[b.id] = touch(b); return db.put('lorebooks', b); };
const saveChat = (c) => { S.chats[c.id] = touch(c); return db.put('chats', c); };
const savePersona = (p) => { S.personas[p.id] = touch(p); return db.put('personas', p); };
const saveWorld = (w) => { S.worlds[w.id] = touch(w); return db.put('worlds', w); };
const persistSettings = debounce(() => saveSettings(S.settings), 300);

const sortByUpdated = (o) => Object.values(o).sort((a, b) => b.updated - a.updated);
const avatarOf = (c) => c?.avatar || blankAvatar(c?.name || '?');
const defaultPersona = () => S.personas[S.settings.activePersonaId] || sortByUpdated(S.personas)[0] || newPersona();
/** The persona the user plays in a chat (chat override, else the default). */
const personaFor = (chat) => S.personas[chat?.personaId] || defaultPersona();
const personaAvatar = (p) => p?.avatar || blankAvatar(p?.name || 'U');
const activeConn = () => S.settings.connections.find((c) => c.id === S.settings.activeConnectionId) || S.settings.connections[0];
/** Connection for background jobs (continuity check, scene tracker, persona split). */
function helperConn() {
  const h = S.settings.helper;
  const base = S.settings.connections.find((c) => c.id === h.connectionId) || activeConn();
  return base && h.model ? { ...base, model: h.model } : base;
}
/** Low-temperature, non-streamed settings for helper jobs. */
const helperGen = (maxTokens) => ({ ...S.settings.gen, temperature: 0.2, top_p: 1, min_p: 0, repetition_penalty: 1, frequency_penalty: 0, presence_penalty: 0, max_tokens: maxTokens, stream: false });

function getPath(obj, path) { return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj); }
function setPath(obj, path, val) {
  const keys = path.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => (o[k] ??= {}), obj);
  target[last] = val;
}

/**
 * Two-way binds [data-bind] fields in `root` to `obj`.
 * data-type: num | bool | list (comma separated) ; onChange is called after each edit.
 */
function bindFields(root, obj, onChange) {
  for (const el of $$('[data-bind]', root)) {
    const path = el.dataset.bind;
    const type = el.dataset.type || (el.type === 'checkbox' ? 'bool' : el.type === 'number' || el.type === 'range' ? 'num' : 'text');
    const v = getPath(obj, path);
    if (type === 'bool') el.checked = !!v;
    else if (type === 'list') el.value = (v || []).join(', ');
    else el.value = v ?? '';
    const ev = el.tagName === 'SELECT' || type === 'bool' ? 'change' : 'input';
    el.addEventListener(ev, () => {
      let val = el.value;
      if (type === 'bool') val = el.checked;
      else if (type === 'num') val = el.value === '' ? 0 : Number(el.value);
      else if (type === 'list') val = el.value.split(',').map((s) => s.trim()).filter(Boolean);
      setPath(obj, path, val);
      const out = el.parentElement?.querySelector('output');
      if (out) out.textContent = val;
      if (el.tagName === 'TEXTAREA') autoGrow(el);
      onChange?.(path, val);
    });
    if (el.tagName === 'TEXTAREA' && !el.classList.contains('fixed')) requestAnimationFrame(() => autoGrow(el));
  }
}

// ---------- physical keyboard ----------

// While a physical keyboard is connected (and the setting allows), text fields get inputmode="none":
// Android then doesn't open its on-screen keyboard on tap, but typing on the physical one still works.
const TEXT_FIELDS = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=url], input[type=email], input[type=password], input[type=number]';
const kbState = { connected: false };

const hideSoftKeyboard = () => kbState.connected && S.settings?.softKeyboard !== 'show';

function applyKeyboardMode(root = document) {
  const hide = hideSoftKeyboard();
  for (const el of root.querySelectorAll ? root.querySelectorAll(TEXT_FIELDS) : []) {
    if (hide) {
      if (el.inputMode === 'none') continue;
      el.dataset.im = el.getAttribute('inputmode') ?? ''; // remember any original (e.g. url, numeric)
      el.inputMode = 'none';
    } else if (el.dataset.im !== undefined) {
      if (el.dataset.im) el.setAttribute('inputmode', el.dataset.im); else el.removeAttribute('inputmode');
      delete el.dataset.im;
    }
  }
}

function setPhysicalKeyboard(connected) {
  if (kbState.connected === connected) return;
  kbState.connected = connected;
  applyKeyboardMode();
  // If a field is focused when a keyboard connects, refocus it so the on-screen keyboard closes now.
  const a = document.activeElement;
  if (connected && hideSoftKeyboard() && a?.matches?.(TEXT_FIELDS)) { a.blur(); setTimeout(() => a.focus(), 50); }
}

function initPhysicalKeyboard() {
  // New screens and pop-up sheets are added all the time; mark their fields as they appear.
  new MutationObserver((muts) => {
    if (!hideSoftKeyboard()) return;
    for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) applyKeyboardMode(n.matches?.(TEXT_FIELDS) ? n.parentNode : n);
  }).observe(document.body, { childList: true, subtree: true });
  watchHardwareKeyboard(setPhysicalKeyboard).then((native) => {
    if (native) return;
    // Browser fallback: on-screen keyboards report key code 229 for typing; a real key code means a physical keyboard.
    document.addEventListener('keydown', (e) => {
      if (!kbState.connected && e.key && e.key.length === 1 && e.keyCode && e.keyCode !== 229 && !e.isComposing) setPhysicalKeyboard(true);
    }, true);
  });
}

// ---------- routing ----------

const HOME_TABS = ['chats', 'characters', 'personas', 'worlds', 'settings'];

const go = (h) => { location.hash = h; };
const parts = () => location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);

function route() {
  const [view, id, sub] = parts();
  app.onclick = null;
  app.className = '';
  window.scrollTo(0, 0);
  switch (view) {
    case 'chat':
      if (!S.chats[id]) return go('');
      if (sub === 'settings') return viewChatSettings(S.chats[id]);
      if (sub === 'tracker') return viewTracker(S.chats[id]);
      return viewChat(S.chats[id]);
    case 'char': return S.chars[id] ? viewCharEditor(S.chars[id]) : go('');
    case 'lore': return viewLoreEditor(id);
    case 'chub': return viewChub();
    case 'persona': return S.personas[id] ? viewPersonaEditor(S.personas[id]) : go('/personas');
    case 'world': return S.worlds[id] ? viewWorldEditor(S.worlds[id]) : go('/worlds');
    case 'lorebooks': S.worldSeg = 'lorebooks'; S.homeTab = 'worlds'; return viewHome(); // lorebooks live in the Worlds tab
    default:
      if (HOME_TABS.includes(view)) S.homeTab = view;
      return viewHome();
  }
}

function header({ title, back = true, actions = '', sub = '' }) {
  return `<header class="top">${back ? `<button class="icon-btn" data-act="back" aria-label="Back">${ICON.back}</button>` : ''}
    <div class="title">${title}${sub ? `<small>${sub}</small>` : ''}</div><div class="actions">${actions}</div></header>`;
}

function handleActs(map) {
  app.onclick = (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || !app.contains(el)) return;
    const act = el.dataset.act;
    if (act === 'back') return history.length > 1 ? history.back() : go('');
    map[act]?.(el, e);
  };
}

// =====================================================================
// HOME
// =====================================================================

function viewHome() {
  const tab = S.homeTab;
  const titles = { chats: 'Chats', characters: 'Characters', personas: 'Personas', worlds: 'Worlds', settings: 'Settings' };
  const actions = {
    chats: '',
    characters: `<button class="icon-btn" data-act="chub" aria-label="Browse bots">${ICON.search}</button><button class="icon-btn" data-act="importChar" aria-label="Import">${ICON.upload}</button>`,
    worlds: `<button class="icon-btn" data-act="${S.worldSeg === 'lorebooks' ? 'importBook' : 'importWorld'}" aria-label="Import">${ICON.upload}</button>`,
    personas: `<button class="icon-btn" data-act="folders" aria-label="Folders">${ICON.folder}</button><button class="icon-btn" data-act="importPersona" aria-label="Import">${ICON.upload}</button>`,
    settings: '',
  }[tab];
  const body = { chats: homeChats, characters: homeChars, personas: homePersonas, worlds: homeWorlds, settings: homeSettings }[tab]();
  const tabBtn = (t, icon) => `<button class="tab ${tab === t ? 'on' : ''}" data-act="tab" data-tab="${t}">${icon}<span>${titles[t]}</span></button>`;
  app.innerHTML = `${header({ title: titles[tab], back: false, actions })}
    <main class="scroll pad-bottom" id="main">${body}</main>
    ${tab !== 'settings' ? `<button class="fab" data-act="new" aria-label="New">${ICON.plus}</button>` : ''}
    <nav class="tabs">${tabBtn('chats', ICON.chat)}${tabBtn('characters', ICON.people)}${tabBtn('personas', ICON.mask)}${tabBtn('worlds', ICON.globe)}${tabBtn('settings', ICON.gear)}</nav>`;

  handleActs({
    tab: (el) => go('/' + el.dataset.tab),
    chub: () => go('/chub'),
    new: () => ({ chats: newChatFlow, characters: createCharacter, personas: createPersona, worlds: S.worldSeg === 'lorebooks' ? createBook : createWorld })[tab](),
    seg: (el) => { S.worldSeg = el.dataset.seg; viewHome(); },
    openWorld: (el) => go('/world/' + el.dataset.id),
    importWorld: importWorldFile,
    openChat: (el) => go('/chat/' + el.dataset.id),
    chatMenu: (el, e) => { e.stopPropagation(); chatMenu(S.chats[el.dataset.id]); },
    openChar: (el) => go('/char/' + el.dataset.id),
    openBook: (el) => go('/lore/' + el.dataset.id),
    importChar: importCharMenu,
    importBook: importBookMenu,
    ...personaActs,
    ...settingsActs,
  });
  if (tab === 'settings') wireSettings();
  if (tab === 'personas') wirePersonas();
}

function avStack(ids) {
  const cs = ids.map((id) => S.chars[id]).filter(Boolean).slice(0, 3);
  return `<div class="av-stack n${cs.length}">${cs.map((c) => `<img src="${avatarOf(c)}" alt="">`).join('') || `<img src="${blankAvatar('?')}" alt="">`}</div>`;
}

const chatTitle = (chat) => chat.title || chat.characterIds.map((id) => S.chars[id]?.name || '(deleted)').join(', ') || 'Empty chat';

function homeChats() {
  const chats = sortByUpdated(S.chats);
  if (!chats.length) {
    return emptyState('No chats yet', Object.keys(S.chars).length
      ? 'Tap + to start a chat with one or more characters.'
      : 'Create or import a character first, then start a chat.');
  }
  return `<div class="list">${chats.map((c) => {
    const last = c.messages[c.messages.length - 1];
    const snippet = last ? `${last.role === 'user' ? 'You: ' : last.name ? last.name + ': ' : ''}${msgText(last)}` : 'No messages';
    return `<div class="row-item" data-act="openChat" data-id="${c.id}">${avStack(c.characterIds)}
      <div class="grow"><div class="ri-title">${esc(chatTitle(c))}${c.characterIds.length > 1 ? '<span class="badge">group</span>' : ''}</div>
      <div class="ri-sub">${esc(snippet.slice(0, 120))}</div></div>
      <div class="ri-side"><span class="muted small">${timeAgo(c.updated)}</span><button class="icon-btn sm" data-act="chatMenu" data-id="${c.id}" aria-label="Options">${ICON.more}</button></div></div>`;
  }).join('')}</div>`;
}

function homeChars() {
  const chars = sortByUpdated(S.chars);
  if (!chars.length) return emptyState('No characters yet', 'Tap + to create one, ⬆ to import a card (PNG/JSON), or 🔍 to browse Chub.');
  return `<div class="grid">${chars.map((c) => `<div class="card" data-act="openChar" data-id="${c.id}">
    <img src="${avatarOf(c)}" alt=""><div class="card-body"><div class="card-title">${esc(c.name)}</div>
    <div class="card-sub">${esc((c.creator_notes || c.description).slice(0, 80))}</div></div></div>`).join('')}</div>`;
}

function homeBooks() {
  const books = sortByUpdated(S.books);
  if (!books.length) return emptyState('No lorebooks yet', 'Lorebooks inject world info into the prompt when their keywords come up. Tap + to make one or ⬆ to import.');
  const global = new Set(S.settings.globalLorebookIds);
  return `<div class="list">${books.map((b) => `<div class="row-item" data-act="openBook" data-id="${b.id}">
    <div class="book-ic">${ICON.book}</div><div class="grow"><div class="ri-title">${esc(b.name)}${global.has(b.id) ? '<span class="badge">global</span>' : ''}</div>
    <div class="ri-sub">${b.entries.length} entries${b.description ? ' · ' + esc(b.description.slice(0, 80)) : ''}</div></div></div>`).join('')}</div>`;
}

const emptyState = (t, s) => `<div class="empty"><h2>${esc(t)}</h2><p>${esc(s)}</p></div>`;

// ---------- new chat ----------

function pickCharacters(title, exclude = [], okLabel = 'Start chat', worldId = undefined) {
  const chars = sortByUpdated(S.chars).filter((c) => !exclude.includes(c.id));
  if (!chars.length) { toast('No characters available'); return Promise.resolve(null); }
  const order = [];
  return sheet(`<h3>${esc(title)}</h3><input class="input" placeholder="Filter…" data-f>
    <div class="pick-list">${chars.map((c) => `<label class="pick" data-name="${esc(c.name.toLowerCase())}"><input type="checkbox" value="${c.id}"><img src="${avatarOf(c)}" alt=""><span>${esc(c.name)}</span><b class="ord"></b></label>`).join('')}</div>
    <label class="check"><input type="checkbox" data-allg> Add greetings from every character</label>
    ${worldId !== undefined && Object.keys(S.worlds).length ? `<label>🌍 World (optional)${worldSelectHtml(worldId, 'data-world')}</label>` : ''}
    <div class="row end"><button class="btn ghost" data-x="0">Cancel</button><button class="btn primary" data-x="1">${esc(okLabel)}</button></div>`,
  (el, close) => {
    el.querySelector('[data-f]').addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      $$('.pick', el).forEach((p) => { p.style.display = p.dataset.name.includes(q) ? '' : 'none'; });
    });
    el.addEventListener('change', (e) => {
      if (!e.target.value || e.target.type !== 'checkbox' || e.target.hasAttribute('data-allg')) return;
      const i = order.indexOf(e.target.value);
      if (e.target.checked && i < 0) order.push(e.target.value);
      if (!e.target.checked && i >= 0) order.splice(i, 1);
      $$('.pick', el).forEach((p) => { const n = order.indexOf(p.querySelector('input').value); p.querySelector('.ord').textContent = n >= 0 && order.length > 1 ? n + 1 : ''; });
    });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-x]');
      if (!b) return;
      if (b.dataset.x === '0') return close(null);
      if (!order.length) return toast('Pick at least one character');
      close({ ids: [...order], allGreetings: el.querySelector('[data-allg]').checked, worldId: el.querySelector('[data-world]')?.value || null });
    });
  });
}

function greetingMessage(c, userName = defaultPersona().name) {
  if (!c.first_mes && !c.alternate_greetings.length) return null;
  const ctx = { char: c.name, user: userName };
  const swipes = [c.first_mes, ...c.alternate_greetings].filter(Boolean).map((t) => macros(t, ctx));
  return newMessage({ role: 'char', charId: c.id, name: c.name, swipes });
}

async function startChat(ids, allGreetings = false, worldId = null) {
  const chat = newChat({ characterIds: ids, worldId: S.worlds[worldId] ? worldId : null });
  for (const id of allGreetings ? ids : ids.slice(0, 1)) {
    const g = greetingMessage(S.chars[id]);
    if (g) chat.messages.push(g);
  }
  await saveChat(chat);
  go('/chat/' + chat.id);
  if (chat.worldId) adaptCast(chat); // background: fit the cast to the world
}

async function newChatFlow() {
  const r = await pickCharacters('New chat — pick characters', [], 'Start chat', null);
  if (r) startChat(r.ids, r.allGreetings, r.worldId);
}

function chatMenu(chat) {
  menu(chatTitle(chat), [
    { label: 'Rename', run: async () => { const t = await promptBox('Chat title', chat.title); if (t != null) { chat.title = t.trim(); await saveChat(chat); route(); } } },
    { label: 'Duplicate', run: async () => { const c = { ...structuredClone(chat), id: uid(), title: chatTitle(chat) + ' (copy)', created: Date.now() }; await saveChat(c); route(); } },
    { label: 'Export (JSON)', run: () => exportChat(chat) },
    { label: 'Delete', danger: true, run: async () => { if (await confirmBox('Delete this chat?', 'Delete', true)) { await db.del('chats', chat.id); delete S.chats[chat.id]; route(); } } },
  ]);
}

function exportChat(chat) {
  const out = {
    title: chatTitle(chat), created: chat.created,
    characters: chat.characterIds.map((id) => S.chars[id]?.name),
    messages: chat.messages.map((m) => ({ name: nameOf(m, chat), role: m.role, text: msgText(m), time: m.time })),
  };
  saveFile(`${chatTitle(chat).replace(/[^\w-]+/g, '_').slice(0, 40)}.json`, new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }));
}

// ---------- character / lorebook creation & import ----------

async function createCharacter() {
  const c = newCharacter();
  await saveChar(c);
  go('/char/' + c.id);
}

async function createBook() {
  const b = newLorebook();
  await saveBook(b);
  go('/lore/' + b.id);
}

async function importFiles(files) {
  let n = 0;
  for (const f of files) {
    try {
      const { kind, item } = await importFile(f);
      if (kind === 'character') await saveChar(item); else await saveBook(item);
      n++;
    } catch (e) { toast(`${f.name}: ${e.message}`, 4000); }
  }
  if (n) { toast(`Imported ${n} file${n > 1 ? 's' : ''}`); route(); }
}

function importCharMenu() {
  menu('Import character', [
    { label: 'From file (PNG card or JSON)', run: async () => importFiles(await pickFile('.png,.json,image/png,application/json', true)) },
    { label: 'From Chub URL', run: () => chubUrlImport() },
    { label: 'Browse bots online', run: () => go('/chub') },
  ]);
}

function importBookMenu() {
  menu('Import lorebook', [
    { label: 'From file (JSON)', run: async () => importFiles(await pickFile('.json,application/json', true)) },
    { label: 'From Chub URL', run: () => chubUrlImport('lorebooks') },
  ]);
}

async function chubUrlImport(defType = 'characters') {
  const v = await promptBox('Chub link or path', '', { placeholder: `https://chub.ai/${defType}/creator/name` });
  if (!v) return;
  const ref = parseChubRef(v.includes('/') && !/^https?:/.test(v) && defType === 'lorebooks' && !v.startsWith('lorebooks/') ? 'lorebooks/' + v : v);
  toast('Importing from Chub…', 10000);
  try {
    if (ref.type === 'lorebooks') {
      const b = await chubImportLorebook(ref.path, chubKey());
      await saveBook(b);
      toast(`Imported lorebook “${b.name}”`);
      go('/lore/' + b.id);
    } else {
      const c = await chubImportCharacter(ref.path, chubKey());
      await saveChar(c);
      toast(`Imported ${c.name}`);
      go('/char/' + c.id);
    }
  } catch (e) { toast(chubError(e), 5000); }
}

const chubKey = () => S.settings.chubApiKey || S.settings.connections.find((c) => c.provider === 'chub' && c.apiKey)?.apiKey || '';
const chubError = (e) => (e instanceof TypeError ? 'Network error reaching Chub (in a desktop browser this is usually CORS — it works in the Android app).' : e.message);

// =====================================================================
// SETTINGS
// =====================================================================

function homeSettings() {
  const s = S.settings;
  const conns = s.connections.map((c) => `<div class="conn ${c.id === s.activeConnectionId ? 'on' : ''}" data-cid="${c.id}">
    <div class="conn-head"><label class="radio"><input type="radio" name="activeConn" value="${c.id}" ${c.id === s.activeConnectionId ? 'checked' : ''}><b>${esc(c.name || 'Connection')}</b></label>
      <button class="icon-btn sm" data-act="delConn" data-id="${c.id}" aria-label="Delete">${ICON.trash}</button></div>
    <div class="fields">
      <label>Name<input class="input" data-cbind="name" value="${esc(c.name)}"></label>
      <label>Preset<select class="input" data-act-preset>${['<option value="">— apply a preset —</option>', ...CHUB_PRESETS.map((p, i) => `<option value="${i}">${esc(p.label)}</option>`)].join('')}</select></label>
      <label>Type<select class="input" data-cbind="provider"><option value="chub" ${c.provider === 'chub' ? 'selected' : ''}>Chub</option><option value="openai" ${c.provider !== 'chub' ? 'selected' : ''}>OpenAI-compatible</option></select></label>
      <label>API URL<input class="input" data-cbind="baseUrl" value="${esc(c.baseUrl)}" inputmode="url" autocapitalize="off" spellcheck="false"></label>
      <label>API key<div class="row"><input class="input grow" type="password" data-cbind="apiKey" value="${esc(c.apiKey)}" autocomplete="off" autocapitalize="off" spellcheck="false"><button class="btn ghost sm" data-act="toggleKey">Show</button></div></label>
      <label>Model<input class="input" data-cbind="model" value="${esc(c.model)}" autocapitalize="off" spellcheck="false" placeholder="e.g. soji, or tap Fetch models"></label>
      <div class="row"><button class="btn sm" data-act="fetchModels" data-id="${c.id}">Fetch models</button><button class="btn sm" data-act="testConn" data-id="${c.id}">Test</button></div>
    </div></div>`).join('');

  const books = sortByUpdated(S.books);
  const num = (path, label, min, max, step) => `<label class="slider">${label}<output>${getPath(s, path)}</output><input type="range" min="${min}" max="${max}" step="${step}" data-bind="${path}"></label>`;
  return `
  <section class="panel"><h2>API connection</h2>
    <p class="hint">Paste your Chub API key below (from chub.ai → Account → API Key), then tap Fetch models to pick from the models your Chub plan offers. You can also add any OpenAI-compatible endpoint (OpenRouter, a local KoboldCPP / text-gen-webui server, etc.).</p>
    ${conns}<button class="btn" data-act="addConn">${ICON.plus} Add connection</button></section>

  <section class="panel"><h2>Generation</h2>
    ${num('gen.temperature', 'Temperature', 0, 2, 0.05)}
    ${num('gen.max_tokens', 'Max response tokens', 50, 2000, 10)}
    ${num('gen.context_size', 'Context size (tokens)', 1024, 131072, 1024)}
    ${num('gen.top_p', 'Top P', 0, 1, 0.01)}
    ${num('gen.min_p', 'Min P (0 = off)', 0, 0.5, 0.01)}
    ${num('gen.repetition_penalty', 'Repetition penalty', 1, 1.5, 0.01)}
    ${num('gen.frequency_penalty', 'Frequency penalty', -2, 2, 0.05)}
    ${num('gen.presence_penalty', 'Presence penalty', -2, 2, 0.05)}
    <label class="check"><input type="checkbox" data-bind="gen.stream"> Stream responses</label></section>

  <section class="panel"><h2>Default persona</h2>
    <div class="row"><img class="persona-av" src="${personaAvatar(defaultPersona())}" alt=""><div class="grow"><b>${esc(defaultPersona().name)}</b>
      <div class="muted small">Used in new chats. Each chat can pick its own persona.</div></div>
      <button class="btn sm" data-act="tab" data-tab="personas">Manage</button></div></section>

  <section class="panel"><h2>Typing</h2>
    <label>On-screen keyboard<select class="input" data-bind="softKeyboard">
      <option value="auto">Hide it while a physical keyboard is connected</option>
      <option value="show">Always show it</option></select></label>
    <p class="hint">${kbState.connected ? '⌨️ A physical keyboard is connected right now.' : 'No physical keyboard detected right now.'}</p></section>

  <section class="panel"><h2>Chat background</h2>
    <label class="check"><input type="checkbox" data-bind="chatBg.enabled"> Show the character's image behind the chat</label>
    ${num('chatBg.blur', 'Blur', 0, 40, 1)}
    ${num('chatBg.dim', 'Darken', 0, 0.9, 0.05)}</section>

  <section class="panel"><h2>Continuity check</h2>
    <p class="hint">After each reply, a second request checks it against the chat so far and flags contradictions, like the bot claiming you did or said something you never did, with a suggested fix.</p>
    <label>When to check<select class="input" data-bind="continuity.mode">
      <option value="auto">Automatically after every reply</option>
      <option value="manual">Only when I ask (message menu → Check continuity)</option>
      <option value="off">Off</option></select></label>
  </section>

  <section class="panel"><h2>Scene tracker</h2>
    <p class="hint">Keeps notes for each chat on the current scene and on the side characters, places and objects that show up, so the bot doesn't lose track of them. Open it from the 🗺 button in a chat.</p>
    <label>When to update<select class="input" data-bind="tracker.mode">
      <option value="auto">Automatically after every reply</option>
      <option value="manual">Only when I tap Update</option>
      <option value="off">Off (and don't send notes to the bot)</option></select></label>
  </section>

  <section class="panel"><h2>Helper AI</h2>
    <p class="hint">Used for background jobs: continuity checks, the scene tracker and persona splitting. A cheaper or faster model works well here.</p>
    <label>Connection<select class="input" data-bind="helper.connectionId">
      <option value="">Same as chat</option>${s.connections.map((c) => `<option value="${c.id}">${esc(c.name || c.baseUrl)}</option>`).join('')}</select></label>
    <label>Model override<input class="input" data-bind="helper.model" placeholder="Leave empty to use the connection's model" autocapitalize="off" spellcheck="false"></label>
  </section>

  <section class="panel"><h2>Prompts</h2>
    <p class="hint">Macros: {{char}}, {{user}}, {{members}}, {{time}}, {{date}}, {{random:a,b,c}}, {{roll:2d6}}. In a character's own system prompt or post-history override, {{original}} inserts the matching prompt from here.</p>
    <label>Main system prompt<textarea class="input" rows="4" data-bind="prompts.main"></textarea></label>
    <label>Group chat instruction<textarea class="input" rows="3" data-bind="prompts.group"></textarea></label>
    <label>Post-history instruction (jailbreak / style)<textarea class="input" rows="2" data-bind="prompts.postHistory"></textarea></label>
    <label>"Write for me" prompt<span class="hint">Used instead of the main prompt when ✍ writes a post as you.</span><textarea class="input" rows="3" data-bind="prompts.impersonate"></textarea></label>
    <label>Hidden "continue" note<span class="hint">Sent invisibly when you send an empty message (or the next character in a group takes a turn), so the bot carries on without input from you. Never shown in the chat.</span><textarea class="input" rows="3" data-bind="prompts.continueNudge"></textarea></label>
    <button class="btn ghost sm" data-act="resetPrompts">Reset prompts to default</button></section>

  <section class="panel"><h2>Chub</h2>
    <label>Chub API key for browsing / importing<input class="input" type="password" data-bind="chubApiKey" placeholder="Leave empty to reuse your Chub connection key" autocomplete="off"></label>
    <label class="check"><input type="checkbox" data-bind="showNsfw"> Show NSFW results when browsing</label></section>

  <section class="panel"><h2>Botbooru</h2>
    <label>Site address<input class="input" data-bind="botbooruUrl" inputmode="url" autocapitalize="off" spellcheck="false"></label>
    <p class="hint">Searched alongside Chub in the bot browser. Only change this if Botbooru moves to a new address.</p></section>

  <section class="panel"><h2>Global lorebooks</h2><p class="hint">Active in every chat.</p>
    ${books.length ? books.map((b) => `<label class="check"><input type="checkbox" data-globalbook value="${b.id}" ${s.globalLorebookIds.includes(b.id) ? 'checked' : ''}> ${esc(b.name)}</label>`).join('') : '<p class="muted">No lorebooks yet.</p>'}</section>

  <section class="panel"><h2>Data</h2>
    <div class="row wrap"><button class="btn" data-act="backup">Export backup</button><button class="btn" data-act="restore">Import backup</button><button class="btn danger" data-act="wipe">Erase everything</button></div>
    <p class="hint">Everything is stored only on this device.${isNative ? '' : ' (Running in browser mode.)'}</p></section>
  <p class="muted center small">ChatForge 1.0</p>`;
}

function wireSettings() {
  const s = S.settings;
  const main = $('#main');
  bindFields(main, s, (path) => { persistSettings(); if (path === 'softKeyboard') applyKeyboardMode(); });
  main.addEventListener('input', (e) => {
    const el = e.target.closest('[data-cbind]');
    if (!el) return;
    const conn = s.connections.find((c) => c.id === el.closest('[data-cid]').dataset.cid);
    conn[el.dataset.cbind] = el.value.trim();
    if (el.dataset.cbind === 'name') el.closest('.conn').querySelector('.conn-head b').textContent = el.value || 'Connection';
    persistSettings();
  });
  main.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'activeConn') { s.activeConnectionId = t.value; persistSettings(); $$('.conn', main).forEach((c) => c.classList.toggle('on', c.dataset.cid === t.value)); }
    if (t.hasAttribute('data-act-preset') && t.value !== '') {
      const p = CHUB_PRESETS[+t.value];
      const conn = s.connections.find((c) => c.id === t.closest('[data-cid]').dataset.cid);
      Object.assign(conn, { provider: p.provider, baseUrl: p.baseUrl, model: p.model, name: conn.name || p.label });
      persistSettings();
      viewHome();
    }
    if (t.hasAttribute('data-cbind') && t.tagName === 'SELECT') {
      s.connections.find((c) => c.id === t.closest('[data-cid]').dataset.cid).provider = t.value; persistSettings();
    }
    if (t.hasAttribute('data-globalbook')) {
      s.globalLorebookIds = $$('[data-globalbook]:checked', main).map((x) => x.value); persistSettings();
    }
  });
}

/** Searchable list of the models an API offers. Resolves with the chosen id, or undefined. */
function pickModel(models, current) {
  const sorted = [...new Set(models)].sort((a, b) => a.localeCompare(b));
  const rows = (q) => {
    const k = q.trim().toLowerCase();
    const hits = k ? sorted.filter((m) => m.toLowerCase().includes(k)).sort((a, b) => b.toLowerCase().startsWith(k) - a.toLowerCase().startsWith(k)) : sorted;
    return hits.slice(0, 100).map((m) => `<button class="pick pm" data-m="${esc(m)}"><span>${esc(m)}</span>${m === current ? '<b class="ord">✓</b>' : ''}</button>`).join('')
      + (hits.length > 100 ? `<p class="muted small center">${hits.length - 100} more. Type to narrow it down.</p>` : '')
      + (!hits.length ? '<p class="muted small center">No match. You can still type any model name in the Model field.</p>' : '');
  };
  return sheet(`<h3>Choose a model <span class="muted small">(${sorted.length})</span></h3>
    <input class="input" type="search" data-f placeholder="Search models…" autocapitalize="off" spellcheck="false">
    <div class="pick-list" data-list>${rows('')}</div>`,
  (el, close) => {
    el.querySelector('[data-f]').addEventListener('input', (e) => { el.querySelector('[data-list]').innerHTML = rows(e.target.value); });
    el.addEventListener('click', (e) => { const b = e.target.closest('.pm'); if (b) close(b.dataset.m); });
  });
}

const settingsActs = {
  addConn: () => {
    const p = CHUB_PRESETS[0];
    const c = { id: uid(), name: 'New connection', provider: p.provider, baseUrl: p.baseUrl, model: p.model, apiKey: '' };
    S.settings.connections.push(c);
    if (!S.settings.activeConnectionId) S.settings.activeConnectionId = c.id;
    persistSettings.flush(); viewHome();
  },
  delConn: async (el) => {
    if (S.settings.connections.length <= 1) return toast('Keep at least one connection');
    if (!(await confirmBox('Delete this connection?', 'Delete', true))) return;
    S.settings.connections = S.settings.connections.filter((c) => c.id !== el.dataset.id);
    if (S.settings.activeConnectionId === el.dataset.id) S.settings.activeConnectionId = S.settings.connections[0].id;
    persistSettings.flush(); viewHome();
  },
  toggleKey: (el) => { const i = el.previousElementSibling; i.type = i.type === 'password' ? 'text' : 'password'; el.textContent = i.type === 'password' ? 'Show' : 'Hide'; },
  fetchModels: async (el) => {
    const conn = S.settings.connections.find((c) => c.id === el.dataset.id);
    try {
      el.disabled = true; el.textContent = 'Fetching…';
      const models = await listModels(conn);
      if (!models.length) return toast('The API returned no models');
      const chosen = await pickModel(models, conn.model);
      if (chosen) {
        conn.model = chosen;
        el.closest('.conn').querySelector('[data-cbind=model]').value = chosen;
        persistSettings.flush();
        toast(`Model set to ${chosen}`);
      }
    } catch (e) { toast(e instanceof TypeError ? "Couldn't reach the API" : e.message, 4000); } finally { el.disabled = false; el.textContent = 'Fetch models'; }
  },
  testConn: async (el) => {
    const conn = S.settings.connections.find((c) => c.id === el.dataset.id);
    el.disabled = true; el.textContent = 'Testing…';
    try {
      const out = await generate(conn, { ...S.settings.gen, max_tokens: 20, stream: false }, { messages: [{ role: 'user', content: 'Reply with just the word: OK' }] });
      toast(out ? `✓ Connected — model said: ${out.slice(0, 60)}` : '✓ Connected, but the reply was empty', 4000);
    } catch (e) { toast(e instanceof TypeError ? 'Network error (CORS or unreachable host)' : e.message, 5000); }
    el.disabled = false; el.textContent = 'Test';
  },
  resetPrompts: async () => {
    if (!(await confirmBox('Reset all prompts to their defaults?'))) return;
    S.settings.prompts = { ...DEFAULT_PROMPTS }; persistSettings.flush(); viewHome();
  },
  backup: async () => {
    const data = { app: 'chatforge', version: 1, exported: Date.now(), settings: S.settings, characters: Object.values(S.chars), lorebooks: Object.values(S.books), chats: Object.values(S.chats), personas: Object.values(S.personas), worlds: Object.values(S.worlds) };
    await saveFile(`chatforge-backup-${new Date().toISOString().slice(0, 10)}.json`, new Blob([JSON.stringify(data)], { type: 'application/json' }));
    toast('Backup contains your API keys — keep it private.', 4000);
  },
  restore: async () => {
    const f = await pickFile('.json,application/json');
    if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (d.app !== 'chatforge') throw new Error('Not a ChatForge backup');
      if (!(await confirmBox(`Import ${d.characters.length} characters, ${d.lorebooks.length} lorebooks and ${d.chats.length} chats? Items with the same ID are overwritten.`, 'Import'))) return;
      for (const c of d.characters) await saveChar(c);
      for (const b of d.lorebooks) await saveBook(b);
      for (const c of d.chats) await saveChat(c);
      for (const p of d.personas || []) await savePersona(p);
      for (const w of d.worlds || []) await saveWorld(w);
      if (d.settings) { S.settings = { ...S.settings, ...d.settings }; await saveSettings(S.settings); }
      toast('Backup imported'); viewHome();
    } catch (e) { toast(e.message, 4000); }
  },
  wipe: async () => {
    if (!(await confirmBox('Erase ALL characters, lorebooks, chats and settings? This cannot be undone.', 'Erase everything', true))) return;
    for (const s of ['characters', 'lorebooks', 'chats', 'personas', 'worlds', 'kv']) await db.clear(s);
    location.reload();
  },
};

// =====================================================================
// PERSONAS
// =====================================================================

const folderList = () => [...new Set([...S.settings.personaFolders, ...Object.values(S.personas).map((p) => p.folder).filter(Boolean)])].sort((a, b) => a.localeCompare(b));

function personaMatches(p, q) {
  return !q || [p.name, p.description, p.private, p.folder].join(' ').toLowerCase().includes(q);
}

function personaRows(list) {
  const def = defaultPersona().id;
  return list.map((p) => `<div class="row-item" data-act="openPersona" data-id="${p.id}">
    <img class="p-av" src="${personaAvatar(p)}" alt=""><div class="grow"><div class="ri-title">${esc(p.name)}${p.id === def ? '<span class="badge accent">default</span>' : ''}${p.source === 'chub' ? '<span class="badge">chub</span>' : ''}</div>
    <div class="ri-sub">${esc((p.description || p.private || '').slice(0, 110)) || '<span class="muted">No description</span>'}</div></div>
    <button class="icon-btn sm" data-act="personaMenu" data-id="${p.id}" aria-label="Options">${ICON.more}</button></div>`).join('');
}

/** List body for the personas tab, honouring the search box and folder filter. */
function personaListHtml() {
  const q = S.personaQuery.trim().toLowerCase();
  const f = S.personaFolder;
  const all = Object.values(S.personas).sort((a, b) => a.name.localeCompare(b.name));
  const inFolder = all.filter((p) => (f === '*' || (p.folder || '') === f) && personaMatches(p, q));
  if (!inFolder.length) return `<p class="muted center pad">${q ? 'No personas match your search.' : 'No personas in this folder.'}</p>`;
  if (f !== '*' || q) return `<div class="list">${personaRows(inFolder)}</div>`;
  // "All" without a search: group by folder
  const groups = [...folderList().map((name) => [name, inFolder.filter((p) => p.folder === name)]), ['', inFolder.filter((p) => !p.folder)]];
  return groups.filter(([, ps]) => ps.length).map(([name, ps]) => `<div class="folder-head" data-act="pickFolder" data-folder="${esc(name)}">${ICON.folder}<span>${esc(name || 'Unfiled')}</span><span class="muted small">${ps.length}</span></div>
    <div class="list">${personaRows(ps)}</div>`).join('');
}

function homePersonas() {
  const chip = (val, label) => `<button class="chip ${S.personaFolder === val ? 'on' : ''}" data-act="pickFolder" data-folder="${esc(val)}">${esc(label)}</button>`;
  return `<div class="pad sticky-search"><input class="input" id="personaSearch" type="search" placeholder="Search personas…" value="${esc(S.personaQuery)}"></div>
    <div class="chips">${chip('*', 'All')}${folderList().map((f) => chip(f, f)).join('')}${chip('', 'Unfiled')}<button class="chip add" data-act="newFolder">${ICON.plus} Folder</button></div>
    <div id="personaList">${personaListHtml()}</div>`;
}

function wirePersonas() {
  $('#personaSearch').addEventListener('input', (e) => {
    S.personaQuery = e.target.value;
    $('#personaList').innerHTML = personaListHtml();
  });
}

async function createPersona() {
  const folder = S.personaFolder === '*' ? '' : S.personaFolder;
  const p = newPersona({ name: 'New Persona', folder });
  await savePersona(p);
  go('/persona/' + p.id);
}

async function newFolderPrompt() {
  const name = (await promptBox('New folder', '', { placeholder: 'e.g. Fantasy' }))?.trim();
  if (!name) return null;
  if (!S.settings.personaFolders.includes(name)) S.settings.personaFolders.push(name);
  persistSettings.flush();
  return name;
}

async function moveToFolder(p) {
  let pick = null; // set synchronously by the chosen item, before menu() resolves
  await menu(`Move “${p.name}” to…`, [
    { label: 'Unfiled', run: () => { pick = ''; } },
    ...folderList().map((f) => ({ label: f + (p.folder === f ? '  ✓' : ''), run: () => { pick = f; } })),
    { label: '+ New folder…', run: () => { pick = newFolderPrompt(); } },
  ]);
  const choice = await pick;
  if (choice == null) return false;
  p.folder = choice;
  await savePersona(p);
  return true;
}

function manageFolders() {
  const folders = folderList();
  menu('Persona folders', [
    { label: '+ New folder', run: async () => { await newFolderPrompt(); viewHome(); } },
    ...folders.map((f) => ({ label: `${f}  (${Object.values(S.personas).filter((p) => p.folder === f).length})`, run: () => menu(f, [
      { label: 'Rename', run: async () => {
        const n = (await promptBox('Rename folder', f))?.trim();
        if (!n || n === f) return;
        S.settings.personaFolders = [...new Set(S.settings.personaFolders.map((x) => (x === f ? n : x)).concat(n))];
        for (const p of Object.values(S.personas)) if (p.folder === f) { p.folder = n; await savePersona(p); }
        if (S.personaFolder === f) S.personaFolder = n;
        persistSettings.flush(); viewHome();
      } },
      { label: 'Delete folder (personas become unfiled)', danger: true, run: async () => {
        S.settings.personaFolders = S.settings.personaFolders.filter((x) => x !== f);
        for (const p of Object.values(S.personas)) if (p.folder === f) { p.folder = ''; await savePersona(p); }
        if (S.personaFolder === f) S.personaFolder = '*';
        persistSettings.flush(); viewHome();
      } },
    ]) })),
  ]);
}

function personaMenu(p) {
  menu(p.name, [
    { label: 'Set as default', run: () => { S.settings.activePersonaId = p.id; persistSettings.flush(); viewHome(); } },
    { label: 'Move to folder…', run: async () => { if (await moveToFolder(p)) viewHome(); } },
    { label: 'Duplicate', run: async () => { await savePersona({ ...structuredClone(p), id: uid(), name: p.name + ' (copy)', created: Date.now() }); viewHome(); } },
    { label: 'Delete', danger: true, run: () => deletePersona(p) },
  ]);
}

async function deletePersona(p) {
  if (Object.keys(S.personas).length <= 1) return toast('Keep at least one persona');
  if (!(await confirmBox(`Delete persona “${p.name}”? Chats using it switch to your default persona.`, 'Delete', true))) return false;
  await db.del('personas', p.id);
  delete S.personas[p.id];
  if (S.settings.activePersonaId === p.id) { S.settings.activePersonaId = sortByUpdated(S.personas)[0].id; persistSettings.flush(); }
  if (parts()[0] === 'persona') go('/personas'); else viewHome();
  return true;
}

function exportPersonas() {
  const data = { app: 'chatforge', kind: 'personas', personas: Object.values(S.personas).map(({ name, description, private: priv, avatar, folder }) => ({ name, description, private: priv, avatar, folder })) };
  saveFile('chatforge-personas.json', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
}

/** Imports ChatForge persona exports, single persona JSON, or SillyTavern persona backups. */
async function importPersonasFile() {
  const f = await pickFile('.json,application/json');
  if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    let list = [];
    if (Array.isArray(j)) list = j;
    else if (Array.isArray(j.personas)) list = j.personas;
    else if (j.personas && typeof j.personas === 'object') {
      // SillyTavern: { personas: {file: name}, persona_descriptions: {file: {description}} }
      list = Object.entries(j.personas).map(([file, name]) => ({ name, description: j.persona_descriptions?.[file]?.description || '' }));
    } else if (j.name) list = [j];
    if (!list.length) throw new Error('No personas found in that file');
    const folder = S.personaFolder === '*' ? '' : S.personaFolder;
    for (const x of list) {
      await savePersona(newPersona({ name: String(x.name || 'Persona'), description: String(x.description || ''), private: String(x.private || ''), avatar: x.avatar || '', folder: x.folder ?? folder }));
    }
    toast(`Imported ${list.length} persona${list.length > 1 ? 's' : ''}`);
    viewHome();
  } catch (e) { toast(e.message, 4000); }
}

/** Pulls the personas saved on the user's Chub account. Re-running updates them in place. */
async function importChubPersonas() {
  toast('Fetching your Chub personas…', 15000);
  let list;
  try { list = await chubListPersonas(chubKey()); } catch (e) { return toast(chubError(e), 6000); }
  if (!list.length) return toast('No personas found on your Chub account');
  const byChubId = new Map(Object.values(S.personas).filter((p) => p.chubId != null).map((p) => [String(p.chubId), p]));
  let added = 0; let updated = 0;
  for (const cp of list) {
    toast(`Importing ${cp.name}… (${added + updated + 1}/${list.length})`, 15000);
    const existing = byChubId.get(String(cp.chubId));
    const avatar = await chubPersonaAvatar(cp.avatar);
    if (existing) {
      Object.assign(existing, { name: cp.name, description: cp.description, ...(avatar ? { avatar } : {}) });
      await savePersona(existing); updated++;
    } else {
      await savePersona(newPersona({ name: cp.name, description: cp.description, avatar, folder: 'Chub', source: 'chub', chubId: cp.chubId }));
      added++;
    }
  }
  if (!S.settings.personaFolders.includes('Chub')) { S.settings.personaFolders.push('Chub'); persistSettings.flush(); }
  toast(`Chub personas: ${added} added${updated ? `, ${updated} updated` : ''}`, 4000);
  viewHome();
}

const personaActs = {
  openPersona: (el, e) => { if (!e.target.closest('[data-act=personaMenu]')) go('/persona/' + el.dataset.id); },
  personaMenu: (el, e) => { e.stopPropagation(); personaMenu(S.personas[el.dataset.id]); },
  pickFolder: (el) => { S.personaFolder = el.dataset.folder; viewHome(); },
  newFolder: async () => { const n = await newFolderPrompt(); if (n) { S.personaFolder = n; viewHome(); } },
  folders: manageFolders,
  importPersona: () => menu('Personas', [
    { label: 'Import from my Chub account', run: importChubPersonas },
    { label: 'Import from file (JSON)', run: importPersonasFile },
    { label: 'Export all personas', run: exportPersonas },
  ]),
};

function viewPersonaEditor(p) {
  const save = debounce(() => savePersona(p), 400);
  const isDefault = () => defaultPersona().id === p.id;
  const folderOpts = () => `<option value="">Unfiled</option>${folderList().map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}<option value="__new">+ New folder…</option>`;
  app.innerHTML = `${header({ title: esc(p.name), sub: 'Persona', actions: `<button class="icon-btn" data-act="more" aria-label="More">${ICON.more}</button>` })}
  <main class="scroll pad-bottom" id="main">
    <div class="char-head"><img class="big-av round" src="${personaAvatar(p)}" data-act="avatar" alt="Avatar — tap to change"><div class="grow">
      <label>Name<input class="input" data-bind="name"></label>
      <label>Folder<select class="input" id="folderSel">${folderOpts()}</select></label></div></div>
    <section class="panel">
      <label><span class="sec-title">👁 Public: what others can see or know</span><span class="hint">Appearance, clothing, voice, mannerisms, obvious gear, reputation. Characters can notice and react to this.</span><textarea class="input" rows="6" data-bind="description"></textarea></label>
      <label><span class="sec-title">🔒 Private: background for the AI only</span><span class="hint">Secrets, hidden abilities, history, true motives, inner thoughts. The AI uses this to play you consistently, but characters won't know any of it until it actually comes up in the chat.</span><textarea class="input" rows="6" data-bind="private"></textarea></label>
      <div class="row wrap"><button class="btn sm" data-act="split">✨ Split with AI</button><span class="muted small grow">Sorts a mixed description into the two sections. You review it before anything changes.</span></div>
    </section>
    <section class="panel">
      <button class="btn ${isDefault() ? 'ghost' : ''}" data-act="makeDefault" ${isDefault() ? 'disabled' : ''}>${isDefault() ? '✓ Default persona' : 'Set as default persona'}</button>
    </section>
  </main>`;
  const sel = $('#folderSel');
  sel.value = p.folder || '';
  sel.addEventListener('change', async () => {
    if (sel.value === '__new') {
      const n = await newFolderPrompt();
      if (n) p.folder = n;
      sel.innerHTML = folderOpts();
      sel.value = p.folder || '';
    } else p.folder = sel.value;
    save.flush();
  });
  bindFields($('#main'), p, (path) => { if (path === 'name') $('.top .title').firstChild.textContent = p.name; save(); });
  handleActs({
    avatar: async () => {
      const f = await pickFile('image/*');
      if (!f) return;
      p.avatar = await resizeImage(await readAsDataUrl(f), 512);
      await savePersona(p); $('.big-av').src = p.avatar;
    },
    split: () => splitPersona(p, () => viewPersonaEditor(p)),
    makeDefault: () => { S.settings.activePersonaId = p.id; persistSettings.flush(); viewPersonaEditor(p); toast(`${p.name} is now your default persona`); },
    more: () => menu(p.name, [
      { label: 'Duplicate', run: async () => { const d = { ...structuredClone(p), id: uid(), name: p.name + ' (copy)', created: Date.now() }; await savePersona(d); go('/persona/' + d.id); } },
      { label: 'Delete persona', danger: true, run: () => deletePersona(p) },
    ]),
  });
}

// #region Persona split
/** Asks the model to sort a persona's text into public and private sections, then shows a preview. */
async function splitPersona(p, done) {
  const text = [p.description, p.private].filter((t) => t.trim()).join('\n\n');
  if (!text.trim()) return toast('Write a description first');
  const conn = helperConn();
  if (!conn?.baseUrl) return toast('Set up an API connection in Settings first');
  toast('Sorting the description…', 30000);
  let result;
  try {
    const raw = await generate(conn, { ...S.settings.gen, temperature: 0.1, top_p: 1, min_p: 0, repetition_penalty: 1, frequency_penalty: 0, presence_penalty: 0, max_tokens: Math.max(800, estimateTokens(text) * 2 + 200), stream: false },
      { messages: [{ role: 'system', content: PERSONA_SPLIT_PROMPT }, { role: 'user', content: `Persona name: ${p.name}\n\n${text}` }] });
    result = parsePersonaSplit(raw);
  } catch (e) { return toast(e instanceof TypeError ? "Couldn't reach the API" : e.message, 5000); }
  toast('Review the split', 1500);
  sheet(`<h3>Split “${esc(p.name)}”</h3>
    <label><span class="sec-title">👁 Public</span><textarea class="input" rows="6" data-pub>${esc(result.public)}</textarea></label>
    <label><span class="sec-title">🔒 Private</span><textarea class="input" rows="6" data-priv>${esc(result.private)}</textarea></label>
    <p class="hint">Edit anything before saving. Nothing changes until you tap Use this.</p>
    <div class="row end"><button class="btn ghost" data-x="0">Cancel</button><button class="btn primary" data-x="1">Use this</button></div>`,
  (el, close) => el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-x]');
    if (!b) return;
    if (b.dataset.x === '1') {
      p.description = el.querySelector('[data-pub]').value.trim();
      p.private = el.querySelector('[data-priv]').value.trim();
      await savePersona(p);
      toast('Persona split into public and private');
      done();
    }
    close();
  }));
}
// #endregion

/**
 * Searchable persona picker. Resolves with a persona id, null for "use default" (when allowDefault),
 * or undefined if cancelled.
 */
function pickPersona(title, currentId = null, allowDefault = false) {
  const all = Object.values(S.personas).sort((a, b) => (a.folder || '￿').localeCompare(b.folder || '￿') || a.name.localeCompare(b.name));
  const row = (p) => `<button class="pick pp" data-id="${p.id}" data-q="${esc([p.name, p.description, p.folder].join(' ').toLowerCase())}">
    <img src="${personaAvatar(p)}" alt=""><span>${esc(p.name)}${p.folder ? `<small class="muted"> · ${esc(p.folder)}</small>` : ''}</span>${p.id === currentId ? '<b class="ord">✓</b>' : ''}</button>`;
  return sheet(`<h3>${esc(title)}</h3><input class="input" type="search" placeholder="Search personas…" data-f>
    <div class="pick-list">${allowDefault ? `<button class="pick pp" data-id="" data-q="default"><span>Use default (${esc(defaultPersona().name)})</span>${!currentId ? '<b class="ord">✓</b>' : ''}</button>` : ''}${all.map(row).join('')}</div>`,
  (el, close) => {
    el.querySelector('[data-f]').addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      $$('.pp', el).forEach((b) => { b.style.display = b.dataset.q.includes(q) ? '' : 'none'; });
    });
    el.addEventListener('click', (e) => { const b = e.target.closest('.pp'); if (b) close(b.dataset.id || null); });
  });
}

// ---------- fit a character to the story ----------

/** The card as this chat uses it: the story-fitted version if there is one. */
function fittedChar(chat, c) {
  const f = chat.fits?.[c?.id];
  return f ? { ...c, description: f.description, personality: f.personality, scenario: f.scenario } : c;
}

/** Plain-text summary of the story so far, for fitting a card into it. */
function storyContext(chat, excludeId) {
  const pc = promptChat(chat);
  const persona = castFor(chat).persona;
  const others = chat.characterIds.filter((id) => id !== excludeId).map((id) => S.chars[id]?.name).filter(Boolean);
  const w = pc.worldDef;
  const nameOf = (m) => (m.role === 'user' ? persona.name : m.role === 'narrator' ? 'Narrator' : m.name || S.chars[m.charId]?.name || 'Character');
  const lines = [];
  let budget = 3500;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const t = msgText(chat.messages[i]).trim();
    if (!t) continue;
    const line = `${nameOf(chat.messages[i])}: ${t}`;
    budget -= estimateTokens(line);
    if (budget < 0) { lines.unshift('[…earlier messages omitted…]'); break; }
    lines.unshift(line);
  }
  return {
    user: `{{user}} is called ${persona.name}.${persona.description ? `\n${persona.description}` : ''}`,
    world: [w && `${w.name}: ${w.overview || ''}${w.everyone ? `\nEveryone in this world: ${w.everyone}` : ''}`, chat.world].filter(Boolean).join('\n\n'),
    storyNotes: chat.story,
    scenario: chat.scenario,
    scene: trackerBlock(pc, chat.messages).replace(/<\/?scene_notes>/g, '').trim(),
    cast: others.join(', '),
    log: lines.join('\n\n'),
  };
}

/**
 * Lets the player fit a character to this chat's story: the helper model lists what the card says
 * about {{user}}, the player ticks what to keep, then the character is rewritten for this chat only.
 */
async function fitToStory(chat, charId) {
  const c = S.chars[charId];
  if (!c) return;
  const conn = activeConn(); // rewriting a character is real writing: use the main RP model;
  if (!conn?.baseUrl) return toast('Set up an API connection in Settings first');
  let claims = null;
  let conflicts = [];
  let result = null;
  const prev = chat.fits?.[charId];
  await sheet(`<h3>Fit ${esc(c.name)} to this story</h3><div data-body><p class="muted"><span class="spin-sm"></span> Reading the card for anything that assumes who you are or clashes with the story…</p></div>`,
  async (el, close) => {
    const body = el.querySelector('[data-body]');
    const step1 = () => {
      body.innerHTML = `${claims.length
        ? `<p class="hint">This card defines you in these ways. They'll be removed unless the story already says so. Tick any to keep as written:</p>
           ${claims.map((cl, i) => `<label class="check claim"><input type="checkbox" data-keep="${i}" ${prev?.keep?.includes(cl.summary) ? 'checked' : ''}><span>${esc(cl.summary)}${cl.quote ? `<br><span class="muted small">“${esc(cl.quote.slice(0, 160))}”</span>` : ''}</span></label>`).join('')}`
        : '<p class="hint">This card doesn\'t say anything about who you are. It will still be fitted to the story\'s situation.</p>'}
        ${conflicts.length ? `<p class="hint fit-h">These parts of ${esc(c.name)}'s setting clash with the story. Say how each should change, or keep it as is. Leave the box empty to let the AI decide.</p>
          ${conflicts.map((cf, i) => {
            const was = prev?.settings?.find((x) => x.summary === cf.summary);
            return `<div class="conflict"><b>${esc(cf.summary)}</b>${cf.quote ? `<br><span class="muted small">“${esc(cf.quote.slice(0, 160))}”</span>` : ''}
              <textarea class="input" rows="2" data-cnote="${i}" placeholder="${esc(cf.suggestion ? `e.g. ${cf.suggestion}` : 'How should this change?')}" ${was?.keep ? 'disabled' : ''}>${esc(was?.note || '')}</textarea>
              <label class="check small"><input type="checkbox" data-ckeep="${i}" ${was?.keep ? 'checked' : ''}> Keep it as is</label></div>`;
          }).join('')}` : ''}
        <label>Anything else to keep exactly as written <span class="hint">Optional, one per line.</span><textarea class="input" rows="2" data-extra>${esc((prev?.keep || []).filter((k) => !claims.some((cl) => cl.summary === k)).join('\n'))}</textarea></label>
        <div class="row wrap end"><button class="btn ghost" data-x="asis">Use card as-is</button><button class="btn primary" data-x="fit">Fit to story</button></div>`;
    };
    const step2 = () => {
      body.innerHTML = `<p class="hint">${esc(c.name)} for this chat. Edit anything before saving. The card itself won't change.</p>
        <label>Description<textarea class="input" rows="9" data-d>${esc(result.description)}</textarea></label>
        <label>Personality<textarea class="input" rows="2" data-p>${esc(result.personality)}</textarea></label>
        <label>How they fit into the story<textarea class="input" rows="2" data-s>${esc(result.scenario)}</textarea></label>
        <div class="row wrap end"><button class="btn ghost" data-x="back">Back</button><button class="btn" data-x="fit">↻ Redo</button><button class="btn primary" data-x="save">Save</button></div>`;
    };
    const busy = (msg) => { body.innerHTML = `<p class="muted"><span class="spin-sm"></span> ${msg}</p>`; };
    const keepList = () => [...$$('[data-keep]:checked', el).map((x) => claims[+x.dataset.keep].summary),
      ...(el.querySelector('[data-extra]')?.value || '').split('\n').map((t) => t.trim()).filter(Boolean)];
    let keep = prev?.keep || [];
    let settings = prev?.settings || [];
    const settingList = () => conflicts.map((cf, i) => ({
      summary: cf.summary, quote: cf.quote,
      keep: !!el.querySelector(`[data-ckeep="${i}"]`)?.checked,
      note: (el.querySelector(`[data-cnote="${i}"]`)?.value || '').trim(),
    }));
    el.addEventListener('change', (e) => {
      const k = e.target.dataset.ckeep;
      if (k != null) el.querySelector(`[data-cnote="${k}"]`).disabled = e.target.checked;
    });
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-x]');
      if (!b) return;
      if (b.dataset.x === 'asis') return close();
      if (b.dataset.x === 'back') return step1();
      if (b.dataset.x === 'fit') {
        if (el.querySelector('[data-extra]')) { keep = keepList(); settings = settingList(); }
        busy(`Fitting ${esc(c.name)} into the story…`);
        try {
          const raw = await generate(conn, helperGen(Math.max(900, estimateTokens(c.description + c.personality + c.scenario) * 2 + 300)), { messages: buildStoryFit(c, storyContext(chat, charId), keep, settings) });
          result = parseStoryFit(raw);
          step2();
        } catch (err) { toast(err instanceof TypeError ? "Couldn't reach the API" : err.message, 5000); step1(); }
      }
      if (b.dataset.x === 'save') {
        chat.fits ||= {};
        chat.fits[charId] = {
          description: el.querySelector('[data-d]').value.trim() || result.description,
          personality: el.querySelector('[data-p]').value.trim(), scenario: el.querySelector('[data-s]').value.trim(),
          keep, settings, cardKey: adaptationKey({}, cardKey(c)), at: Date.now(),
        };
        await saveChat(chat);
        close();
        toast(`${c.name} now fits this story`);
        if (location.hash === `#/chat/${chat.id}/settings`) viewChatSettings(chat);
        if (chat.worldId) adaptCast(chat); // the world adaptation builds on the fitted version
      }
    });
    try {
      ({ claims, conflicts } = parseFitAnalysis(await generate(conn, helperGen(1200), { messages: buildFitAnalysis(c, storyContext(chat, charId)) })));
    } catch (err) {
      claims = []; conflicts = [];
      toast("Couldn't analyse the card; you can still fit it", 4000);
    }
    step1();
  });
}

const cardKey = (c) => [c.description, c.personality, c.scenario].join('\u0001');

/** View or edit a saved fit, refit, or remove it. */
function fitMenu(chat, charId) {
  const c = S.chars[charId];
  const f = chat.fits?.[charId];
  if (!c || !f) return fitToStory(chat, charId);
  menu(`${c.name} in this story`, [
    { label: 'View / edit', run: () => sheet(`<h3>${esc(c.name)} in this story</h3>
        ${f.keep?.length ? `<p class="hint">Kept from the card: ${esc(f.keep.join('; '))}</p>` : ''}
        ${f.settings?.length ? `<p class="hint">Setting: ${esc(f.settings.map((x) => `${x.summary} → ${x.keep ? 'kept' : x.note || 'adapted by the AI'}`).join('; '))}</p>` : ''}
        <label>Description<textarea class="input" rows="9" data-d>${esc(f.description)}</textarea></label>
        <label>Personality<textarea class="input" rows="2" data-p>${esc(f.personality)}</textarea></label>
        <label>How they fit into the story<textarea class="input" rows="2" data-s>${esc(f.scenario)}</textarea></label>
        <details class="orig"><summary class="muted small">Original card description</summary><div class="small pre">${esc(c.description)}</div></details>
        <div class="row end"><button class="btn ghost" data-x="0">Cancel</button><button class="btn primary" data-x="1">Save</button></div>`,
      (el, close) => el.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-x]');
        if (!b) return;
        if (b.dataset.x === '1') {
          Object.assign(f, { description: el.querySelector('[data-d]').value.trim() || f.description, personality: el.querySelector('[data-p]').value.trim(), scenario: el.querySelector('[data-s]').value.trim() });
          await saveChat(chat);
          if (chat.worldId) adaptCast(chat);
        }
        close();
      })) },
    { label: 'Refit to the story now', run: () => fitToStory(chat, charId) },
    { label: 'Remove fit (use the card as written)', danger: true, run: async () => {
      delete chat.fits[charId]; await saveChat(chat); viewChatSettings(chat); if (chat.worldId) adaptCast(chat);
    } },
  ]);
}

// =====================================================================
// WORLDS
// =====================================================================

// A chat's cast as the prompts see it: in a chat set in a World, each character's description
// (and the persona's public one) is swapped for its adaptation to that world. Cards are never changed.
function castFor(chat) {
  const world = S.worlds[chat.worldId];
  const persona = personaFor(chat);
  const characters = { ...S.chars };
  for (const id of chat.characterIds) if (S.chars[id] && chat.fits?.[id]) characters[id] = fittedChar(chat, S.chars[id]);
  if (!world) return { characters, persona };
  const ad = chat.adaptations || {};
  for (const id of chat.characterIds) {
    const a = ad[id];
    if (characters[id] && a?.worldId === world.id && a.text) characters[id] = { ...characters[id], description: a.text };
  }
  const pa = ad['persona:' + persona.id];
  return { characters, persona: pa?.worldId === world.id && pa.text ? { ...persona, description: pa.text } : persona };
}

/** Everyone whose description gets adapted in this chat: [{ key, name, description, isPlayer }]. */
function adaptationTargets(chat, world) {
  const out = chat.characterIds.map((id) => fittedChar(chat, S.chars[id])).filter((c) => c?.description?.trim())
    .map((c) => ({ key: c.id, name: c.name, description: c.description, isPlayer: false }));
  const p = personaFor(chat);
  if (world.adaptPersona && p.description?.trim()) out.push({ key: 'persona:' + p.id, name: p.name, description: p.description, isPlayer: true });
  return out;
}

/** 'ok' | 'outdated' | 'missing' | 'running' | 'error' for one adaptation. */
function adaptationStatus(chat, world, t) {
  const a = chat.adaptations?.[t.key];
  if (S.adaptRunning?.has(chat.id + t.key)) return 'running';
  if (!a || a.worldId !== world.id) return S.adaptErrors?.[chat.id + t.key] ? 'error' : 'missing';
  return a.key === adaptationKey(world, t.description) ? 'ok' : 'outdated';
}

const adaptJobs = new Map(); // chat id -> running adaptation batch

/**
 * Writes world-adapted descriptions for the chat's cast with the helper model.
 * Skips ones already current, and ones the player edited by hand, unless `force` names them.
 */
async function adaptCast(chat, { force = [], quiet = true } = {}) {
  const world = S.worlds[chat.worldId];
  if (!world) return;
  const conn = activeConn(); // rewriting a character is real writing: use the main RP model;
  if (!conn?.baseUrl) { if (!quiet) toast('Set up an API connection in Settings first'); return; }
  if (adaptJobs.has(chat.id)) await adaptJobs.get(chat.id);
  chat.adaptations ||= {};
  const todo = adaptationTargets(chat, world).filter((t) => {
    if (force.includes(t.key)) return true;
    const a = chat.adaptations[t.key];
    if (a?.worldId === world.id && a.edited) return false; // hand-edited: keep, even if outdated
    return adaptationStatus(chat, world, t) !== 'ok';
  });
  if (!todo.length) return;
  S.adaptRunning ||= new Set();
  S.adaptErrors ||= {};
  // One at a time: providers with a concurrent-request limit (e.g. Featherless) refuse parallel calls.
  todo.forEach((t) => S.adaptRunning.add(chat.id + t.key));
  refreshWorldPanel(chat);
  const job = (async () => { for (const t of todo) {
    try {
      const raw = await generate(conn, helperGen(Math.max(600, estimateTokens(t.description) * 2 + 200)), { messages: buildWorldAdaptation(world, t.name, t.description, t.isPlayer) });
      const text = cleanAdaptation(raw);
      if (!text) throw new Error('The model returned nothing');
      chat.adaptations[t.key] = { worldId: world.id, key: adaptationKey(world, t.description), text, at: Date.now(), edited: false };
      delete S.adaptErrors[chat.id + t.key];
    } catch (e) {
      S.adaptErrors[chat.id + t.key] = e instanceof TypeError ? "couldn't reach the API" : e.message;
    } finally {
      S.adaptRunning.delete(chat.id + t.key);
      refreshWorldPanel(chat);
    }
  } })().then(async () => {
    await saveChat(chat);
    const failed = todo.filter((t) => S.adaptErrors[chat.id + t.key]);
    if (failed.length && !quiet) toast(`Couldn't adapt ${failed.map((t) => t.name).join(', ')} to the world`, 5000);
    refreshWorldPanel(chat);
  });
  adaptJobs.set(chat.id, job);
  try { await job; } finally { adaptJobs.delete(chat.id); }
}

/** Redraws the world section of chat settings, if it's on screen. */
function refreshWorldPanel(chat) {
  const box = $('#worldCast');
  if (box && location.hash === `#/chat/${chat.id}/settings`) box.innerHTML = worldCastHtml(chat);
}

function worldCastHtml(chat) {
  const world = S.worlds[chat.worldId];
  if (!world) return '';
  const label = {
    ok: '<span class="badge ok">✓ Adapted</span>', outdated: '<span class="badge warn">Outdated</span>',
    missing: '<span class="badge">Not adapted yet</span>', running: '<span class="badge"><span class="spin-sm"></span> Adapting…</span>',
    error: '<span class="badge err">Failed</span>',
  };
  const rows = adaptationTargets(chat, world).map((t) => {
    const st = adaptationStatus(chat, world, t);
    const edited = chat.adaptations?.[t.key]?.worldId === world.id && chat.adaptations[t.key].edited;
    return `<div class="member"><span class="grow"><b>${esc(t.name)}</b>${t.isPlayer ? ' <span class="muted small">(you)</span>' : ''}<br>${label[st]}${edited ? ' <span class="badge">edited</span>' : ''}</span>
      ${['ok', 'outdated'].includes(st) ? `<button class="btn sm" data-act="adView" data-k="${esc(t.key)}">View</button>` : ''}
      <button class="btn ghost sm" data-act="adRedo" data-k="${esc(t.key)}" ${st === 'running' ? 'disabled' : ''}>${st === 'missing' || st === 'error' ? 'Adapt' : '↻'}</button></div>`;
  }).join('');
  return `<p class="hint">Each description below is rewritten to fit ${esc(world.name)}, for this chat only. Until one is ready, the world's rules still apply.</p>${rows || '<p class="muted small">No descriptions to adapt.</p>'}`;
}

/** Shows (and lets the player edit) one adaptation next to the original description. */
function viewAdaptation(chat, key) {
  const world = S.worlds[chat.worldId];
  const t = adaptationTargets(chat, world).find((x) => x.key === key);
  const a = chat.adaptations?.[key];
  if (!t || !a) return;
  sheet(`<h3>${esc(t.name)} in ${esc(world.name)}</h3>
    <p class="hint">Used instead of the card's description in this chat only. Editing it keeps your version, even if the world changes.</p>
    <textarea class="input" rows="10" data-ad>${esc(a.text)}</textarea>
    <details class="orig"><summary class="muted small">Original description</summary><div class="small pre">${esc(t.description)}</div></details>
    <div class="row end"><button class="btn ghost" data-x="0">Cancel</button><button class="btn primary" data-x="1">Save</button></div>`,
  (el, close) => el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-x]');
    if (!b) return;
    if (b.dataset.x === '1') {
      const text = el.querySelector('[data-ad]').value.trim();
      if (text && text !== a.text) { chat.adaptations[key] = { ...a, text, edited: true }; await saveChat(chat); refreshWorldPanel(chat); }
    }
    close();
  }));
}

function worldSelectHtml(selectedId, attrs = '') {
  const worlds = Object.values(S.worlds).sort((a, b) => a.name.localeCompare(b.name));
  return `<select class="input" ${attrs}><option value="">No world</option>${worlds.map((w) => `<option value="${w.id}" ${w.id === selectedId ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select>`;
}

// ---------- worlds library (Worlds tab) ----------

function homeWorlds() {
  const seg = `<div class="seg"><button class="${S.worldSeg !== 'lorebooks' ? 'on' : ''}" data-act="seg" data-seg="worlds">🌍 Worlds</button><button class="${S.worldSeg === 'lorebooks' ? 'on' : ''}" data-act="seg" data-seg="lorebooks">📚 Lorebooks</button></div>`;
  if (S.worldSeg === 'lorebooks') return seg + homeBooks();
  const worlds = sortByUpdated(S.worlds);
  if (!worlds.length) return seg + emptyState('No worlds yet', 'A world is a setting several bots can share. Bots in a chat set in a world are adapted to fit it — e.g. if everyone in the world has horns and a tail, so will they, in that chat only. Tap + to create one.');
  const uses = (w) => Object.values(S.chats).filter((c) => c.worldId === w.id).length;
  return seg + `<div class="grid">${worlds.map((w) => `<div class="card" data-act="openWorld" data-id="${w.id}">
    ${w.image ? `<img src="${w.image}" alt="">` : `<div class="world-ph">🌍</div>`}
    <div class="card-body"><div class="card-title">${esc(w.name)}</div><div class="card-sub">${esc((w.overview || w.everyone).slice(0, 80))}</div>
    <div class="muted small">${uses(w)} chat${uses(w) === 1 ? '' : 's'}</div></div></div>`).join('')}</div>`;
}

async function createWorld() {
  const w = newWorld();
  await saveWorld(w);
  go('/world/' + w.id);
}

function exportWorld(w) {
  const { name, overview, everyone, image } = w;
  const data = { app: 'chatforge', kind: 'world', world: { name, overview, everyone, image, lorebooks: w.lorebookIds.map((id) => S.books[id]).filter(Boolean).map(lorebookToJson) } };
  saveFile(`${safeName(w.name)}.world.json`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
}

async function importWorldFile() {
  const f = await pickFile('.json,application/json');
  if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    const src = j.world || j;
    if (!src.name || (src.overview == null && src.everyone == null)) throw new Error("That file isn't a ChatForge world");
    const w = newWorld({ name: String(src.name), overview: String(src.overview || ''), everyone: String(src.everyone || ''), image: src.image || '' });
    for (const lb of src.lorebooks || []) { const b = lorebookFromJson(lb, `${w.name} lore`); await saveBook(b); w.lorebookIds.push(b.id); }
    await saveWorld(w);
    toast(`Imported world “${w.name}”`);
    go('/world/' + w.id);
  } catch (e) { toast(e.message, 4000); }
}

function viewWorldEditor(w) {
  const save = debounce(() => saveWorld(w), 400);
  const books = sortByUpdated(S.books);
  const chats = Object.values(S.chats).filter((c) => c.worldId === w.id);
  app.innerHTML = `${header({ title: esc(w.name), sub: 'World', actions: `<button class="btn primary sm" data-act="chat">Chat here</button><button class="icon-btn" data-act="more" aria-label="More">${ICON.more}</button>` })}
  <main class="scroll pad-bottom" id="main">
    <div class="world-cover" data-act="image">${w.image ? `<img src="${w.image}" alt="">` : '<span>🌍 Tap to add a cover image</span>'}</div>
    <section class="panel">
      <label>Name<input class="input" data-bind="name"></label>
      <label><span class="sec-title">🗺 Overview</span><span class="hint">The setting: geography, history, technology or magic, factions, culture, the tone of the place.</span><textarea class="input" rows="6" data-bind="overview"></textarea></label>
      <label><span class="sec-title">🧬 Everyone in this world…</span><span class="hint">Traits every character has here, whatever their card says. Bots in chats set in this world are adapted to include them. Example: "is born with horns and a tail, and can sense magic."</span><textarea class="input" rows="4" data-bind="everyone"></textarea></label>
      <label class="check"><input type="checkbox" data-bind="adaptPersona"> Adapt my persona's public description too</label>
    </section>
    <section class="panel"><h2>World lore</h2>
      <p class="hint">Lorebooks that are active in every chat set in this world.</p>
      ${books.length ? books.map((b) => `<label class="check"><input type="checkbox" data-wbook value="${b.id}" ${w.lorebookIds.includes(b.id) ? 'checked' : ''}> ${esc(b.name)}</label>`).join('') : '<p class="muted small">No lorebooks yet. Create them in the Lorebooks section of this tab.</p>'}
    </section>
    <section class="panel"><h2>Chats in this world</h2>
      ${chats.length ? chats.map((c) => `<div class="row-item" data-act="openChat" data-id="${c.id}">${avStack(c.characterIds)}<div class="grow"><div class="ri-title">${esc(chatTitle(c))}</div></div></div>`).join('') : '<p class="muted small">None yet. Tap “Chat here”, or pick this world when starting a chat.</p>'}
    </section>
  </main>`;
  const main = $('#main');
  bindFields(main, w, (path) => { if (path === 'name') $('.top .title').firstChild.textContent = w.name; save(); });
  main.addEventListener('change', (e) => { if (e.target.hasAttribute('data-wbook')) { w.lorebookIds = $$('[data-wbook]:checked', main).map((x) => x.value); save(); } });
  handleActs({
    image: async () => {
      const f = await pickFile('image/*');
      if (!f) return;
      w.image = await resizeImage(await readAsDataUrl(f), 768, 'image/jpeg');
      save.flush(); viewWorldEditor(w);
    },
    openChat: (el) => go('/chat/' + el.dataset.id),
    chat: async () => {
      save.flush();
      const r = await pickCharacters(`New chat in ${w.name}`, [], 'Start chat', w.id);
      if (r) startChat(r.ids, r.allGreetings, r.worldId);
    },
    more: () => menu(w.name, [
      { label: 'Export world (JSON, with its lore)', run: () => exportWorld(w) },
      { label: 'Duplicate', run: async () => { const d = { ...structuredClone(w), id: uid(), name: w.name + ' (copy)', created: Date.now() }; await saveWorld(d); go('/world/' + d.id); } },
      w.image && { label: 'Remove cover image', run: () => { w.image = ''; save.flush(); viewWorldEditor(w); } },
      { label: 'Delete world', danger: true, run: async () => {
        if (!(await confirmBox(`Delete “${w.name}”? ${chats.length ? `${chats.length} chat${chats.length > 1 ? 's' : ''} set in it will go back to having no world.` : ''}`, 'Delete', true))) return;
        for (const c of chats) { c.worldId = null; await saveChat(c); }
        await db.del('worlds', w.id); delete S.worlds[w.id];
        go('/worlds');
      } },
    ].filter(Boolean)),
  });
}

// =====================================================================
// CHARACTER EDITOR
// =====================================================================

function viewCharEditor(c) {
  const books = sortByUpdated(S.books);
  const save = debounce(() => { saveChar(c); updateTokens(); }, 400);
  const field = (path, label, rows = 3, hint = '') => `<label>${label}${hint ? `<span class="hint">${hint}</span>` : ''}<textarea class="input" rows="${rows}" data-bind="${path}"></textarea></label>`;
  const emb = c.character_book;

  app.innerHTML = `${header({ title: esc(c.name), actions: `<button class="btn primary sm" data-act="chat">Chat</button><button class="icon-btn" data-act="more" aria-label="More">${ICON.more}</button>` })}
  <main class="scroll pad-bottom" id="main">
    <div class="char-head"><img class="big-av" src="${avatarOf(c)}" data-act="avatar" alt="Avatar — tap to change"><div class="grow">
      <label>Name<input class="input" data-bind="name"></label><p class="muted small" id="tok"></p></div></div>
    <section class="panel">
      ${field('description', 'Description', 6, 'Appearance, background, everything the model must know. Supports {{char}} / {{user}}.')}
      ${field('personality', 'Personality summary', 2)}
      ${field('scenario', 'Scenario', 2)}
      ${field('first_mes', 'First message (greeting)', 4)}
      <div class="row gen-row"><button class="btn sm" data-act="genGreet">✨ Generate greeting</button><span class="muted small">Writes one from this card. You review it first.</span></div>
      <div class="alt-greets"><div class="row between"><b>Alternate greetings</b><button class="btn ghost sm" data-act="addGreet">${ICON.plus} Add</button></div>
        ${c.alternate_greetings.map((g, i) => `<div class="alt"><textarea class="input" rows="3" data-bind="alternate_greetings.${i}"></textarea><button class="icon-btn sm" data-act="delGreet" data-i="${i}" aria-label="Remove">${ICON.trash}</button></div>`).join('')}</div>
      ${field('mes_example', 'Example dialogue', 4, 'Separate examples with <START>.')}
    </section>
    <section class="panel"><h2>Advanced</h2>
      ${field('system_prompt', 'System prompt override', 2, 'Replaces the main prompt when this character speaks. Put {{original}} where you want the main prompt from Settings included.')}
      ${field('post_history_instructions', 'Post-history instructions', 2, 'Replaces the global post-history instruction. {{original}} includes the global one.')}
      <label class="slider">Talkativeness (group chats)<output>${c.talkativeness}</output><input type="range" min="0" max="1" step="0.05" data-bind="talkativeness"></label>
      <label>Tags<input class="input" data-bind="tags" data-type="list" placeholder="fantasy, adventure"></label>
      <label>Creator<input class="input" data-bind="creator"></label>
      ${field('creator_notes', 'Creator notes (not sent to the model)', 2)}
    </section>
    <section class="panel"><h2>Lorebooks</h2>
      <div class="row between"><span>Embedded lorebook: ${emb ? `<b>${emb.entries.length} entries</b>` : '<span class="muted">none</span>'}</span>
        <span>${emb ? `<button class="btn sm" data-act="editEmb">Edit</button> <button class="btn ghost sm" data-act="extractEmb">Extract</button>` : '<button class="btn sm" data-act="makeEmb">Create</button>'}</span></div>
      <p class="hint">Linked standalone lorebooks (active whenever this character is in a chat):</p>
      ${books.length ? books.map((b) => `<label class="check"><input type="checkbox" data-linkbook value="${b.id}" ${c.lorebookIds.includes(b.id) ? 'checked' : ''}> ${esc(b.name)}</label>`).join('') : '<p class="muted small">No standalone lorebooks yet.</p>'}
    </section>
  </main>`;

  const main = $('#main');
  const updateTokens = () => { $('#tok').textContent = `≈ ${estimateTokens([c.description, c.personality, c.scenario, c.mes_example].join('\n'))} permanent tokens`; };
  updateTokens();
  bindFields(main, c, (path) => {
    if (path === 'name') {
      $('.top .title').textContent = c.name;
      if (!c.avatar) $('.big-av').src = avatarOf(c); // the placeholder shows the name's first letter
    }
    save();
  });
  main.addEventListener('change', (e) => {
    if (e.target.hasAttribute('data-linkbook')) { c.lorebookIds = $$('[data-linkbook]:checked', main).map((x) => x.value); save(); }
  });

  handleActs({
    chat: () => { save.flush(); startChat([c.id]); },
    avatar: async () => {
      const f = await pickFile('image/*');
      if (!f) return;
      c.avatar = await resizeImage(await readAsDataUrl(f), 512);
      await saveChar(c); $('.big-av').src = c.avatar;
    },
    addGreet: () => { c.alternate_greetings.push(''); save.flush(); viewCharEditor(c); },
    genGreet: () => { save.flush(); greetingGenerator(c, () => viewCharEditor(c)); },
    delGreet: (el) => { c.alternate_greetings.splice(+el.dataset.i, 1); save.flush(); viewCharEditor(c); },
    makeEmb: async () => { c.character_book = newLorebook({ name: `${c.name}'s Lorebook` }); await saveChar(c); go(`/lore/char:${c.id}`); },
    editEmb: () => { save.flush(); go(`/lore/char:${c.id}`); },
    extractEmb: async () => {
      const b = { ...structuredClone(c.character_book), id: uid() };
      await saveBook(b);
      c.character_book = null;
      c.lorebookIds.push(b.id);
      await saveChar(c);
      toast('Moved to a standalone lorebook and linked it'); viewCharEditor(c);
    },
    more: () => menu(c.name, [
      { label: 'Export as PNG card', run: async () => saveFile(`${safeName(c.name)}.png`, await exportCharacterPng(c)) },
      { label: 'Export as JSON', run: () => saveFile(`${safeName(c.name)}.json`, new Blob([JSON.stringify(characterToCard(c), null, 2)], { type: 'application/json' })) },
      { label: 'Duplicate', run: async () => { const d = { ...structuredClone(c), id: uid(), name: c.name + ' (copy)', created: Date.now() }; await saveChar(d); go('/char/' + d.id); } },
      { label: 'Delete character', danger: true, run: async () => {
        if (!(await confirmBox(`Delete ${c.name}? Chats keep their messages.`, 'Delete', true))) return;
        await db.del('characters', c.id); delete S.chars[c.id]; go('/characters');
      } },
    ]),
  });
}

// #region Greeting generator
/**
 * Writes a greeting for character c from its card, with optional guidance, in a preview sheet
 * where it can be regenerated before being used as the first message or an alternate greeting.
 */
function greetingGenerator(c, done) {
  const conn = activeConn();
  if (!conn?.baseUrl) return toast('Set up an API connection in Settings first');
  if (![c.description, c.personality, c.scenario].some((t) => t.trim())) return toast('Fill in the description first so there is something to write from');
  const results = [];
  let idx = -1;
  let abort = null;

  // Cards are shared, so greetings refer to the player as {{user}} rather than a persona's name.
  const generateOne = async (el, guidance) => {
    const tmpChat = { id: 'greeting', characterIds: [c.id], mutedIds: [], lorebookIds: [], messages: [], scenario: '', world: '', story: '', tracker: null, authorNote: '' };
    const books = [...(c.character_book?.entries.length ? [c.character_book] : []), ...c.lorebookIds.map((id) => S.books[id]).filter(Boolean)];
    const prompt = buildPrompt(tmpChat, c, {
      settings: { ...S.settings, persona: { name: '{{user}}', description: '', private: '' } },
      characters: { [c.id]: c }, books, history: [],
      extraInstruction: openingInstruction(c.name, '{{user}}') + '\n[Refer to the other person only as {{user}}; this greeting will be reused with different people.]',
      direction: guidance,
    });
    abort = new AbortController();
    results.push(''); idx = results.length - 1;
    render(el, true);
    const out = el.querySelector('[data-out]');
    try {
      const raw = await generate(conn, { ...S.settings.gen, max_tokens: Math.max(S.settings.gen.max_tokens, 500) }, prompt, {
        signal: abort.signal,
        onToken: (t) => { results[idx] = cleanReply(t, c.name, prompt.otherNames); out.innerHTML = fmt(results[idx]); out.scrollTop = out.scrollHeight; },
      });
      results[idx] = cleanReply(raw, c.name, prompt.otherNames);
      if (!results[idx].trim()) throw new Error('The model returned an empty greeting');
    } catch (e) {
      results.splice(idx, 1); idx = results.length - 1;
      if (e.name !== 'AbortError') toast(e instanceof TypeError ? "Couldn't reach the API" : e.message, 5000);
    }
    abort = null;
    render(el, false);
  };

  const render = (el, busy) => {
    const has = idx >= 0;
    el.querySelector('[data-preview]').innerHTML = has ? `
      <div class="gen-out text" data-out>${fmt(results[idx]) || '<span class="typing"><i></i><i></i><i></i></span>'}</div>
      <div class="row between"><div class="swipes"><button class="icon-btn xs" data-nav="-1" ${idx <= 0 || busy ? 'disabled' : ''} aria-label="Previous">${ICON.left}</button><span>${idx + 1}/${results.length}</span><button class="icon-btn xs" data-nav="1" ${idx >= results.length - 1 || busy ? 'disabled' : ''} aria-label="Next">${ICON.right}</button></div>
        ${busy ? '<button class="btn ghost sm" data-x="stop">Stop</button>' : ''}</div>` : '';
    el.querySelector('[data-actions]').innerHTML = busy ? '' : has
      ? `<button class="btn" data-x="gen">↻ Regenerate</button><button class="btn" data-x="alt">Add as alternate</button><button class="btn primary" data-x="first">Use as first message</button>`
      : `<button class="btn ghost" data-x="close">Cancel</button><button class="btn primary" data-x="gen">Generate</button>`;
  };

  sheet(`<h3>✨ Generate a greeting for ${esc(c.name)}</h3>
    <label>How should it open? <span class="hint">Optional: where and when, what's happening, the mood. Leave empty to let the AI choose from the card.</span>
      <textarea class="input" rows="3" data-g placeholder="e.g. {{char}} finds {{user}} hiding in the ship's cargo hold">${esc(c.greetingGuidance || '')}</textarea></label>
    <div data-preview></div>
    <div class="row wrap end" data-actions></div>`,
  (el, close) => {
    render(el, false);
    el.addEventListener('click', async (e) => {
      const nav = e.target.closest('[data-nav]');
      if (nav) { idx = Math.min(results.length - 1, Math.max(0, idx + +nav.dataset.nav)); render(el, false); return; }
      const b = e.target.closest('[data-x]');
      if (!b) return;
      const g = el.querySelector('[data-g]').value.trim();
      switch (b.dataset.x) {
        case 'gen':
          c.greetingGuidance = g;
          await generateOne(el, g);
          break;
        case 'stop': abort?.abort(); break;
        case 'close': close(); break;
        case 'first':
          if (c.first_mes.trim()) c.alternate_greetings.unshift(c.first_mes);
          c.first_mes = results[idx];
          await saveChar(c); close(); toast(c.alternate_greetings.length ? 'Set as first message (the old one is now an alternate greeting)' : 'Set as first message'); done();
          break;
        case 'alt':
          c.alternate_greetings.push(results[idx]);
          await saveChar(c); close(); toast('Added as an alternate greeting'); done();
          break;
      }
    });
  }).then(() => abort?.abort());
}
// #endregion

const safeName = (s) => s.replace(/[^\w-]+/g, '_').slice(0, 40) || 'export';

// =====================================================================
// LOREBOOK EDITOR  (id = book id, or "char:<id>" for an embedded book)
// =====================================================================

// #region Lorebook editor
function viewLoreEditor(id) {
  let book; let persist;
  if (id.startsWith('char:')) {
    const c = S.chars[id.slice(5)];
    if (!c?.character_book) return go('');
    book = c.character_book;
    persist = () => saveChar(c);
  } else {
    book = S.books[id];
    if (!book) return go('');
    persist = () => saveBook(book);
  }
  const save = debounce(persist, 400);
  const posLabel = { before_char: 'Before character', after_char: 'After character', depth: 'In chat at depth' };

  const entryHtml = (e, i) => {
    const open = S.openEntries.has(e.id);
    const summary = e.comment || e.keys.join(', ') || (e.constant ? '(always on)' : '(no keys)');
    return `<div class="entry ${open ? 'open' : ''} ${e.enabled ? '' : 'off'}" data-eid="${e.id}">
      <div class="entry-head" data-act="toggleEntry" data-id="${e.id}"><span class="dot ${e.constant ? 'const' : ''}"></span><span class="grow">${esc(summary)}</span>
        <label class="switch" data-act="noop"><input type="checkbox" data-bind="entries.${i}.enabled"><span></span></label></div>
      ${open ? `<div class="entry-body">
        <label>Title / memo<input class="input" data-bind="entries.${i}.comment"></label>
        <label>Keywords<span class="hint">Comma separated. Use /regex/i for regex.</span><input class="input" data-bind="entries.${i}.keys" data-type="list" autocapitalize="off"></label>
        <label>Content<textarea class="input" rows="5" data-bind="entries.${i}.content"></textarea></label>
        <div class="row wrap"><label class="check"><input type="checkbox" data-bind="entries.${i}.constant"> Always active</label>
          <label class="check"><input type="checkbox" data-bind="entries.${i}.selective"> Secondary keys</label>
          <label class="check"><input type="checkbox" data-bind="entries.${i}.caseSensitive"> Case-sensitive</label>
          <label class="check"><input type="checkbox" data-bind="entries.${i}.wholeWords"> Whole words</label></div>
        ${e.selective ? `<div class="row"><label class="grow">Secondary keys<input class="input" data-bind="entries.${i}.secondary_keys" data-type="list"></label>
          <label>Logic<select class="input" data-bind="entries.${i}.selectiveLogic"><option value="AND_ANY">AND any</option><option value="AND_ALL">AND all</option><option value="NOT_ANY">NOT any</option><option value="NOT_ALL">NOT all</option></select></label></div>` : ''}
        <div class="row"><label class="grow">Position<select class="input" data-bind="entries.${i}.position">${Object.entries(posLabel).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
          <label class="narrow">Depth<input class="input" type="number" min="0" data-bind="entries.${i}.depth"></label></div>
        <div class="row"><label class="grow">Order (higher = priority)<input class="input" type="number" data-bind="entries.${i}.order"></label>
          <label class="grow">Probability %<input class="input" type="number" min="0" max="100" data-bind="entries.${i}.probability"></label></div>
        <div class="row end"><button class="btn ghost sm" data-act="dupEntry" data-i="${i}">Duplicate</button><button class="btn danger sm" data-act="delEntry" data-i="${i}">Delete</button></div>
      </div>` : ''}</div>`;
  };

  const render = () => {
    app.innerHTML = `${header({ title: esc(book.name), sub: id.startsWith('char:') ? 'Embedded in character' : '', actions: `<button class="icon-btn" data-act="more" aria-label="More">${ICON.more}</button>` })}
    <main class="scroll pad-bottom" id="main">
      <section class="panel">
        <label>Name<input class="input" data-bind="name"></label>
        <label>Description<textarea class="input" rows="2" data-bind="description"></textarea></label>
        <div class="row"><label class="grow">Scan depth (messages)<input class="input" type="number" min="1" data-bind="scanDepth"></label>
          <label class="grow">Token budget<input class="input" type="number" min="64" step="64" data-bind="tokenBudget"></label></div>
        <label class="check"><input type="checkbox" data-bind="recursive"> Recursive scanning (entries can trigger other entries)</label>
      </section>
      <div class="row between pad"><h2>Entries (${book.entries.length})</h2><input class="input search" placeholder="Filter…" id="efilter"></div>
      <div class="entries">${book.entries.map(entryHtml).join('')}</div>
      <button class="btn block" data-act="addEntry">${ICON.plus} Add entry</button>
    </main>`;
    bindFields($('#main'), book, (path) => {
      if (path === 'name') $('.top .title').firstChild.textContent = book.name;
      if (/\.(selective)$/.test(path)) { save.flush(); render(); return; }
      const m = path.match(/^entries\.(\d+)\.(comment|keys)$/);
      if (m) {
        const e = book.entries[+m[1]];
        $(`[data-eid="${e.id}"] .entry-head .grow`).textContent = e.comment || e.keys.join(', ') || '(no keys)';
      }
      save();
    });
    $('#efilter').addEventListener('input', (ev) => {
      const q = ev.target.value.toLowerCase();
      book.entries.forEach((e) => {
        const el = $(`[data-eid="${e.id}"]`);
        el.style.display = !q || [e.comment, e.content, ...e.keys].join(' ').toLowerCase().includes(q) ? '' : 'none';
      });
    });
  };
  render();

  handleActs({
    noop: (el, e) => e.stopPropagation(),
    toggleEntry: (el, e) => {
      if (e.target.closest('.switch')) return;
      const eid = el.dataset.id;
      S.openEntries.has(eid) ? S.openEntries.delete(eid) : S.openEntries.add(eid);
      save.flush(); render();
    },
    addEntry: () => {
      const e = newEntry();
      book.entries.push(e); S.openEntries.add(e.id);
      save.flush(); render();
      $(`[data-eid="${e.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    dupEntry: (el) => { const e = { ...structuredClone(book.entries[+el.dataset.i]), id: uid() }; book.entries.splice(+el.dataset.i + 1, 0, e); save.flush(); render(); },
    delEntry: async (el) => { if (await confirmBox('Delete this entry?', 'Delete', true)) { book.entries.splice(+el.dataset.i, 1); save.flush(); render(); } },
    more: () => menu(book.name, [
      { label: 'Export as JSON', run: () => saveFile(`${safeName(book.name)}.json`, new Blob([JSON.stringify(lorebookToJson(book), null, 2)], { type: 'application/json' })) },
      { label: 'Import entries from file (merge)', run: async () => {
        const f = await pickFile('.json,application/json');
        if (!f) return;
        try { const b = lorebookFromJson(JSON.parse(await f.text())); book.entries.push(...b.entries); save.flush(); render(); toast(`Added ${b.entries.length} entries`); } catch (e) { toast(e.message); }
      } },
      ...(id.startsWith('char:') ? [] : [{ label: 'Delete lorebook', danger: true, run: async () => {
        if (!(await confirmBox(`Delete “${book.name}”?`, 'Delete', true))) return;
        await db.del('lorebooks', book.id); delete S.books[book.id];
        S.settings.globalLorebookIds = S.settings.globalLorebookIds.filter((x) => x !== book.id); persistSettings.flush();
        for (const w of Object.values(S.worlds)) if (w.lorebookIds.includes(book.id)) { w.lorebookIds = w.lorebookIds.filter((x) => x !== book.id); await saveWorld(w); }
        go('/lorebooks');
      } }]),
    ]),
  });
}
// #endregion

// =====================================================================
// CHUB BROWSER
// =====================================================================

const SUGGESTED_TAGS = ['Female', 'Male', 'OC', 'Fantasy', 'Romance', 'Anime', 'Roleplay', 'Scenario', 'Adventure', 'Sci-Fi', 'Horror', 'Comedy', 'Fluff', 'Angst', 'Drama', 'Multiple Characters', 'Monster', 'Game Characters', 'Historical', 'Modern'];

function viewChub() {
  const C = S.chub;
  const tagsOf = (s) => s.split(',').map((t) => t.trim()).filter(Boolean);
  const renderTags = () => {
    const inc = tagsOf(C.tags).map((t) => `<button class="chip on" data-act="dropTag" data-tag="${esc(t)}">${esc(t)}<span class="x">✕</span></button>`);
    const exc = tagsOf(C.excludeTags).map((t) => `<button class="chip ex" data-act="dropEx" data-tag="${esc(t)}">−${esc(t)}<span class="x">✕</span></button>`);
    $('#tagRow').innerHTML = `${inc.join('')}${exc.join('')}<button class="chip add" data-act="addTag">${ICON.tag} Tag</button>`;
    $('#srcRow').innerHTML = `<span class="muted small">Sites:</span>${Object.entries(BOT_SOURCES).map(([id, src]) => `<button class="chip ${S.settings.browseSources.includes(id) ? 'on' : ''}" data-act="toggleSrc" data-src="${id}">${esc(src.label)}</button>`).join('')}`;
  };
  const renderResults = () => {
    $('#results').innerHTML = C.results.map((r, i) => `<div class="card" data-act="preview" data-i="${i}"><img src="${esc(r.avatar)}" loading="lazy" alt="" referrerpolicy="no-referrer">
      <div class="card-body"><div class="card-title">${esc(r.name)}</div><div class="card-sub">${esc(r.tagline.slice(0, 90))}</div>
      <div class="muted small">★ ${r.stars}<span class="src">${esc(BOT_SOURCES[r.source]?.label || r.source)}</span></div></div></div>`).join('') || (C.loading ? '' : '<p class="muted center">No results.</p>');
    $('#more').style.display = C.results.length && !C.done ? '' : 'none';
    $('#spin').style.display = C.loading ? '' : 'none';
  };
  const search = async (append = false) => {
    if (C.loading) return;
    C.loading = true;
    if (!append) { C.page = 1; C.results = []; C.done = false; }
    renderResults();
    const { results, errors, done } = await browseSearch({
      query: C.query, tags: tagsOf(C.tags), excludeTags: tagsOf(C.excludeTags), page: C.page,
      sort: C.sort, nsfw: S.settings.showNsfw, key: chubKey(), botbooruUrl: S.settings.botbooruUrl,
    }, S.settings.browseSources);
    const have = new Set(C.results.map((r) => r.id));
    C.results.push(...results.filter((r) => !have.has(r.id)));
    C.done = done;
    C.page++;
    errors.filter((e) => !C.warned.has(e.source)).forEach((e) => C.warned.add(e.source) && toast(`${BOT_SOURCES[e.source].label}: ${e.error instanceof TypeError ? "couldn't reach the site" : e.error.message}`, 6000));
    C.loading = false;
    renderResults();
  };
  const addTag = (t, exclude = false) => {
    const key = exclude ? 'excludeTags' : 'tags';
    const other = exclude ? 'tags' : 'excludeTags';
    const lc = t.toLowerCase();
    C[other] = tagsOf(C[other]).filter((x) => x.toLowerCase() !== lc).join(',');
    if (!tagsOf(C[key]).some((x) => x.toLowerCase() === lc)) C[key] = [...tagsOf(C[key]), t].join(',');
    renderTags(); search();
  };

  app.innerHTML = `${header({ title: 'Browse bots', actions: `<button class="btn sm" data-act="url">Import URL</button>` })}
  <main class="scroll pad-bottom" id="main">
    <div class="row pad"><input class="input grow" id="q" type="search" placeholder="Search characters…" value="${esc(C.query)}" enterkeyhint="search">
      <select class="input narrow" id="sort"><option value="download_count">Popular</option><option value="star_count">Stars</option><option value="created_at">Newest</option><option value="last_activity_at">Updated</option></select></div>
    <div class="chips" id="srcRow"></div>
    <div class="chips wrap" id="tagRow"></div>
    <div class="grid" id="results"></div>
    <div class="center pad"><div class="spinner" id="spin"></div><button class="btn" id="more" data-act="more">Load more</button></div>
  </main>`;
  $('#sort').value = C.sort;
  $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { C.query = e.target.value; e.target.blur(); search(); } });
  $('#q').addEventListener('search', (e) => { if (!e.target.value && C.query) { C.query = ''; search(); } });
  $('#sort').addEventListener('change', (e) => { C.sort = e.target.value; search(); });
  renderTags();
  if (!C.results.length) search(); else renderResults();

  handleActs({
    more: () => search(true),
    url: () => chubUrlImport(),
    toggleSrc: (el) => {
      const id = el.dataset.src;
      const on = S.settings.browseSources;
      if (on.includes(id) && on.length === 1) return toast('Keep at least one site selected');
      S.settings.browseSources = on.includes(id) ? on.filter((x) => x !== id) : [...on, id];
      persistSettings.flush(); renderTags(); search();
    },
    dropTag: (el) => { C.tags = tagsOf(C.tags).filter((t) => t !== el.dataset.tag).join(','); renderTags(); search(); },
    dropEx: (el) => { C.excludeTags = tagsOf(C.excludeTags).filter((t) => t !== el.dataset.tag).join(','); renderTags(); search(); },
    addTag: () => {
      // Chub tags are free-form, so suggest the ones actually used by the bots on screen.
      const counts = new Map();
      for (const r of C.results) for (const t of r.tags) { const k = t.trim(); if (k) counts.set(k, (counts.get(k) || 0) + 1); }
      const active = new Set([...tagsOf(C.tags), ...tagsOf(C.excludeTags)].map((t) => t.toLowerCase()));
      const seen = [...counts].sort((a, b) => b[1] - a[1]).map(([t]) => t).filter((t) => !active.has(t.toLowerCase())).slice(0, 40);
      const popular = SUGGESTED_TAGS.filter((t) => !active.has(t.toLowerCase()) && !seen.some((x) => x.toLowerCase() === t.toLowerCase()));
      const chips = (list) => `<div class="chips wrap flush">${list.map((t) => `<button class="chip" data-sug="${esc(t)}">${esc(t)}</button>`).join('')}</div>`;
      return sheet(`<h3>Filter by tag</h3><input class="input" data-t placeholder="Any tag — Chub tags are free-form" autocapitalize="off" list="tagSuggest">
      <datalist id="tagSuggest">${[...counts.keys()].map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
      <div class="row"><button class="btn primary grow" data-mode="inc">Include</button><button class="btn grow" data-mode="exc">Exclude</button></div>
      <p class="hint">Tap a tag to include it, long-press to exclude it.</p>
      ${seen.length ? `<p class="hint"><b>In these results</b></p>${chips(seen)}` : ''}
      <p class="hint"><b>Common tags</b></p>${chips(popular)}`,
    (el, close) => {
      const inp = el.querySelector('[data-t]');
      setTimeout(() => inp.focus(), 50);
      const done = (t, ex) => { t = t.trim(); if (!t) return; close(); addTag(t, ex); };
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(inp.value, false); });
      let longPressed = false;
      let timer;
      el.addEventListener('pointerdown', (e) => {
        const b = e.target.closest('[data-sug]');
        longPressed = false;
        if (b) timer = setTimeout(() => { longPressed = true; done(b.dataset.sug, true); }, 500);
      });
      el.addEventListener('pointerup', () => clearTimeout(timer));
      el.addEventListener('pointerleave', () => clearTimeout(timer));
      el.addEventListener('contextmenu', (e) => e.preventDefault());
      el.addEventListener('click', (e) => {
        const m = e.target.closest('[data-mode]');
        if (m) return done(inp.value, m.dataset.mode === 'exc');
        const b = e.target.closest('[data-sug]');
        if (b && !longPressed) done(b.dataset.sug, false);
      });
    });
    },
    preview: (el) => {
      const r = C.results[+el.dataset.i];
      sheet(`<div class="preview"><img src="${esc(r.avatar)}" alt="" referrerpolicy="no-referrer"><div><h3>${esc(r.name)}</h3><p class="muted small">by ${esc(r.creator || r.path?.split('/')[0] || 'unknown')} · ★ ${r.stars} · ${esc(BOT_SOURCES[r.source]?.label || r.source)}</p></div></div>
        <p>${esc(r.tagline)}</p><p class="hint">Tap a tag to search with it:</p><div class="tags">${r.tags.slice(0, 20).map((t) => `<button class="badge tagbtn" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}</div>
        <div class="row end"><button class="btn ghost" data-x="0">Close</button><button class="btn primary" data-x="1">Import</button></div>`,
      (sh, close) => sh.addEventListener('click', async (e) => {
        const t = e.target.closest('[data-tag]');
        if (t) { close(); addTag(t.dataset.tag); return; }
        const b = e.target.closest('[data-x]');
        if (!b) return;
        if (b.dataset.x === '0') return close();
        b.disabled = true; b.textContent = 'Importing…';
        try {
          const c = await importBrowseResult(r, { key: chubKey() });
          await saveChar(c);
          close();
          toast(`Imported ${c.name}`);
          go('/char/' + c.id);
        } catch (err) { toast(chubError(err), 5000); b.disabled = false; b.textContent = 'Import'; }
      }));
    },
  });
}

// =====================================================================
// CHAT
// =====================================================================

const isGenerating = (chat) => S.abort && S.genChatId === chat.id;
const msgPersona = (m, chat) => S.personas[m.personaId] || personaFor(chat);
const nameOf = (m, chat) => (m.role === 'user' ? msgPersona(m, chat).name : m.role === 'narrator' ? 'Narrator' : m.name || S.chars[m.charId]?.name || 'Character');

function msgHtml(chat, m, idx) {
  const c = S.chars[m.charId];
  const isLast = idx === chat.messages.length - 1;
  const av = m.role === 'user' ? personaAvatar(msgPersona(m, chat)) : m.role === 'narrator' ? '' : avatarOf(c || { name: m.name });
  const showSwipes = m.role === 'char' && (m.swipes.length > 1 || isLast);
  const editing = S.editingMsg === m.id;
  const chk = m.role === 'char' && m.check && m.check.text === msgText(m) ? m.check : null;
  return `<div class="msg ${m.role}" data-mid="${m.id}">
    ${av ? `<img class="av" src="${av}" alt="">` : ''}
    <div class="bubble" data-act="msgMenu" data-id="${m.id}">
      <div class="meta"><span class="name">${esc(nameOf(m, chat))}</span></div>
      ${editing
        ? `<textarea class="input edit-ta">${esc(msgText(m))}</textarea><div class="row end"><button class="btn ghost sm" data-act="editCancel">Cancel</button><button class="btn primary sm" data-act="editSave" data-id="${m.id}">Save</button></div>`
        : `<div class="text">${(chk?.status === 'issues' ? fmtMarked(msgText(m), chk.issues) : fmt(msgText(m))) || '<span class="typing"><i></i><i></i><i></i></span>'}</div>${chk && !editing ? checkBadge(m, chk) : ''}`}
      ${showSwipes && !editing ? `<div class="swipes"><button class="icon-btn xs" data-act="swipeL" data-id="${m.id}" ${m.swipeIdx === 0 ? 'disabled' : ''} aria-label="Previous">${ICON.left}</button>
        <span>${m.swipeIdx + 1}/${m.swipes.length}</span><button class="icon-btn xs" data-act="swipeR" data-id="${m.id}" ${!isLast && m.swipeIdx >= m.swipes.length - 1 ? 'disabled' : ''} aria-label="Next or regenerate">${ICON.right}</button></div>` : ''}
    </div></div>`;
}

/** Formats text with the continuity checker's flagged spans highlighted. */
function fmtMarked(text, issues) {
  const ranges = issues.map((i) => locateQuote(text, i.quote)).filter(Boolean).sort((a, b) => a[0] - b[0]);
  let out = '';
  let pos = 0;
  for (const [a, b] of ranges) {
    if (a < pos) continue; // overlapping flags: keep the first
    out += text.slice(pos, a) + '\u0001' + text.slice(a, b) + '\u0002';
    pos = b;
  }
  out += text.slice(pos);
  return fmt(out).replace(/\u0001/g, '<mark class="cc-mark">').replace(/\u0002/g, '</mark>');
}

function checkBadge(m, chk) {
  if (chk.status === 'running') return '<div class="cc running"><span class="spin-sm"></span>Checking continuity…</div>';
  if (chk.status === 'issues') return `<button class="cc warn" data-act="ccReview" data-id="${m.id}">⚠ ${chk.issues.length} continuity issue${chk.issues.length > 1 ? 's' : ''} · Review</button>`;
  if (chk.status === 'error') return `<button class="cc err" data-act="ccCheck" data-id="${m.id}" title="${esc(chk.error)}">Continuity check failed · Retry</button>`;
  return `<div class="cc ok">✓ ${chk.fixed ? 'Fixed' : 'Consistent'}</div>`;
}

function viewChat(chat) {
  const members = chat.characterIds.map((id) => S.chars[id]).filter(Boolean);
  const isGroup = members.length > 1;
  app.classList.add('view-chat');
  app.innerHTML = `<div class="chat-bg" id="chatBg"></div>${header({
    title: `<span data-act="settings">${esc(chatTitle(chat))}</span>`,
    sub: [S.worlds[chat.worldId] && `🌍 ${esc(S.worlds[chat.worldId].name)}`, isGroup && `${members.length} characters · ${{ natural: 'natural order', round: 'round robin', manual: 'manual turns' }[chat.groupMode]}`].filter(Boolean).join(' · '),
    actions: `<button class="icon-btn" data-act="tracker" aria-label="Scene tracker">${ICON.scene}<span id="trackerDot" class="tdot ${S.trackerStatus?.[chat.id]?.status || ''}"></span></button><button class="icon-btn" data-act="chatMore" aria-label="Chat options">${ICON.more}</button>`,
  })}
  <main class="scroll chat-scroll" id="msgs">${chat.messages.map((m, i) => msgHtml(chat, m, i)).join('') || `<div class="empty"><p>Say something to start the scene, or tap send with an empty box to have ${esc(members[0]?.name || 'the character')} open it.</p></div>`}</main>
  <footer class="composer">
    ${isGroup ? `<div class="speakers">${members.map((m) => `<button class="speaker ${chat.mutedIds.includes(m.id) ? 'muted' : ''}" data-act="speak" data-id="${m.id}"><img src="${avatarOf(m)}" alt=""><span>${esc(m.name.split(' ')[0])}</span></button>`).join('')}</div>` : ''}
    <div class="director ${chat.director?.text ? 'open' : ''}" id="director">
      <div class="row"><span class="dir-label">🎬 Next reply should…</span><label class="check small"><input type="checkbox" id="dirKeep" ${chat.director?.keep ? 'checked' : ''}> Keep</label><button class="icon-btn xs" data-act="dirClear" aria-label="Clear direction">✕</button></div>
      <textarea class="input" id="dirText" rows="2" placeholder="e.g. Have a hooded stranger burst in with news of the dragon">${esc(chat.director?.text || '')}</textarea>
    </div>
    <div class="row input-row"><button class="icon-btn tool ${chat.director?.text ? 'on' : ''}" id="dirBtn" data-act="director" aria-label="Director">🎬</button><button class="icon-btn tool imp" id="impBtn" data-act="impersonate" aria-label="Write for me">✍</button><textarea id="input" class="input fixed" rows="1" placeholder="${isGroup ? 'Message the group… (/n for narration)' : 'Message… (/n for narration)'}" enterkeyhint="send"></textarea>
    <button class="send" id="sendBtn" data-act="send" aria-label="Send">${isGenerating(chat) ? ICON.stop : ICON.send}</button></div>
  </footer>`;

  const input = $('#input');
  const draftKey = 'draft:' + chat.id;
  try { input.value = localStorage.getItem(draftKey) || ''; } catch { /* storage unavailable */ }
  autoGrow(input);
  const dirText = $('#dirText');
  const saveDir = debounce(() => saveChat(chat), 500);
  chat.director ||= { text: '', keep: false };
  dirText.addEventListener('input', () => { chat.director.text = dirText.value; $('#dirBtn').classList.toggle('on', !!dirText.value.trim()); saveDir(); });
  $('#dirKeep').addEventListener('change', (e) => { chat.director.keep = e.target.checked; saveChat(chat); });
  input.addEventListener('input', () => { autoGrow(input); try { localStorage.setItem(draftKey, input.value); } catch { /* ignore */ } });
  scrollToBottom(true);
  updateChatBg(chat);
  if (chat.worldId && S.worlds[chat.worldId]) adaptCast(chat);

  const findMsg = (id) => chat.messages.find((m) => m.id === id);
  handleActs({
    settings: () => go(`/chat/${chat.id}/settings`),
    tracker: () => go(`/chat/${chat.id}/tracker`),
    impersonate: () => impersonate(chat),
    director: () => {
      const d = $('#director');
      d.classList.toggle('open');
      if (d.classList.contains('open')) $('#dirText').focus();
    },
    dirClear: () => { chat.director = { text: '', keep: false }; saveChat(chat); updateDirectorUi(chat); $('#director').classList.remove('open'); },
    chatMore: () => menu(chatTitle(chat), [
      { label: 'Chat settings, story & world', run: () => go(`/chat/${chat.id}/settings`) },
      { label: 'Scene tracker', run: () => go(`/chat/${chat.id}/tracker`) },
      { label: 'Add a character', run: () => addMembers(chat) },
      { label: `Switch persona (now: ${personaFor(chat).name})`, run: () => switchChatPersona(chat) },
      { label: 'View last prompt', run: showLastPrompt },
      { label: 'Export chat (JSON)', run: () => exportChat(chat) },
    ]),
    send: () => (isGenerating(chat) ? S.abort.abort() : sendMessage(chat)),
    speak: (el) => {
      if (S.abort) return toast('Wait for the current reply (or tap stop)');
      sendMessage(chat, el.dataset.id);
    },
    swipeL: (el, e) => { e.stopPropagation(); const m = findMsg(el.dataset.id); if (m.swipeIdx > 0) { m.swipeIdx--; saveChat(chat); rerenderMsg(chat, m); } },
    swipeR: (el, e) => {
      e.stopPropagation();
      const m = findMsg(el.dataset.id);
      if (m.swipeIdx < m.swipes.length - 1) { m.swipeIdx++; saveChat(chat); rerenderMsg(chat, m); return; }
      if (!S.abort) (isOpening(chat, m) ? regenerateOpening(chat, m) : regenerate(chat, m));
    },
    msgMenu: (el, e) => { if (e.target.closest('.swipes, .edit-ta, button')) return; msgMenu(chat, findMsg(el.dataset.id)); },
    ccReview: (el, e) => { e.stopPropagation(); reviewContinuity(chat, findMsg(el.dataset.id)); },
    ccCheck: (el, e) => { e.stopPropagation(); checkContinuity(chat, findMsg(el.dataset.id)); },
    editCancel: (el, e) => { e.stopPropagation(); S.editingMsg = null; renderMessages(chat); },
    editSave: (el, e) => {
      e.stopPropagation();
      const m = findMsg(el.dataset.id);
      m.swipes[m.swipeIdx] = $('.edit-ta').value;
      S.editingMsg = null; saveChat(chat); renderMessages(chat);
    },
  });
}

// #region Chat background
/** Character shown behind the chat: whoever spoke last, else the first member. */
function chatBgChar(chat) {
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i];
    if (m.role === 'char' && S.chars[m.charId]) return S.chars[m.charId];
  }
  return S.chars[chat.characterIds[0]];
}

function updateChatBg(chat) {
  const host = $('#chatBg');
  const cfg = S.settings.chatBg;
  if (!host) return;
  const c = cfg.enabled ? chatBgChar(chat) : null;
  if (!c) { host.innerHTML = ''; host.dataset.cid = ''; return; }
  host.style.setProperty('--bg-blur', cfg.blur + 'px');
  host.style.setProperty('--bg-dim', cfg.dim);
  if (host.dataset.cid === c.id) return;
  host.dataset.cid = c.id;
  const layer = document.createElement('div');
  layer.className = 'bg-layer';
  layer.style.backgroundImage = `url("${avatarOf(c)}")`;
  host.appendChild(layer);
  requestAnimationFrame(() => requestAnimationFrame(() => layer.classList.add('on')));
  [...host.children].slice(0, -1).forEach((old) => { old.classList.remove('on'); setTimeout(() => old.remove(), 700); });
}
// #endregion

async function switchChatPersona(chat) {
  const id = await pickPersona('Your persona in this chat', chat.personaId, true);
  if (id === undefined) return;
  chat.personaId = id;
  await saveChat(chat);
  toast(`You are now ${personaFor(chat).name} in this chat`);
  // In the chat itself, refresh only the messages so the input box (and anything typed) survives.
  if (location.hash === '#/chat/' + chat.id && $('#msgs')) renderMessages(chat); else route();
}

// #region Director display
function updateDirectorUi(chat) {
  if (location.hash !== '#/chat/' + chat.id) return;
  const t = $('#dirText');
  if (t && t.value !== chat.director.text) t.value = chat.director.text;
  const k = $('#dirKeep');
  if (k) k.checked = !!chat.director.keep;
  $('#dirBtn')?.classList.toggle('on', !!chat.director.text.trim());
  if (!chat.director.text.trim()) $('#director')?.classList.remove('open');
}
// #endregion

function renderMessages(chat) {
  const box = $('#msgs');
  if (!box) return;
  box.innerHTML = chat.messages.map((m, i) => msgHtml(chat, m, i)).join('');
  updateChatBg(chat);
  const ta = $('.edit-ta', box);
  if (ta) { autoGrow(ta); ta.addEventListener('input', () => autoGrow(ta)); ta.focus(); }
}

function rerenderMsg(chat, m) {
  const el = $(`[data-mid="${m.id}"]`);
  if (!el) return renderMessages(chat);
  const tmp = document.createElement('div');
  tmp.innerHTML = msgHtml(chat, m, chat.messages.indexOf(m));
  el.replaceWith(tmp.firstElementChild);
}

function scrollToBottom(force = false) {
  const box = $('#msgs');
  if (!box) return;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  if (force || near) box.scrollTop = box.scrollHeight;
}

function setSendButton(chat) {
  const b = $('#sendBtn');
  if (b) b.innerHTML = isGenerating(chat) ? ICON.stop : ICON.send;
}

function msgMenu(chat, m) {
  const idx = chat.messages.indexOf(m);
  const isLastChar = m.role === 'char' && idx === chat.messages.length - 1;
  menu(null, [
    { label: 'Edit', run: () => { S.editingMsg = m.id; renderMessages(chat); } },
    { label: 'Copy text', run: () => { navigator.clipboard?.writeText(msgText(m)).then(() => toast('Copied'), () => toast('Copy failed')); } },
    m.role !== 'narrator' && { label: 'Rewrite part…', run: () => !S.abort && rewritePart(chat, m) },
    isLastChar && { label: isOpening(chat, m) ? 'Rewrite opening…' : 'Regenerate (new swipe)', run: () => !S.abort && (isOpening(chat, m) ? regenerateOpening(chat, m) : regenerate(chat, m)) },
    isLastChar && { label: 'Continue this message', run: () => !S.abort && continueMsg(chat, m) },
    m.role === 'char' && { label: 'Check continuity', run: () => checkContinuity(chat, m) },
    { label: 'Branch from here (new chat)', run: async () => {
      const c = { ...structuredClone(chat), id: uid(), title: chatTitle(chat) + ' (branch)', messages: structuredClone(chat.messages.slice(0, idx + 1)), created: Date.now() };
      await saveChat(c); go('/chat/' + c.id);
    } },
    { label: 'Delete message', danger: true, run: () => { chat.messages.splice(idx, 1); saveChat(chat); renderMessages(chat); } },
    idx < chat.messages.length - 1 && { label: 'Delete this and everything after', danger: true, run: async () => {
      if (await confirmBox(`Delete ${chat.messages.length - idx} messages?`, 'Delete', true)) { chat.messages.splice(idx); saveChat(chat); renderMessages(chat); }
    } },
  ].filter(Boolean));
}

// ---------- rewrite part of a post ----------

/** Splits text into paragraphs, returning [start, end] ranges (blank lines or single newlines separate them). */
function paragraphRanges(text) {
  const out = [];
  const re = /[^\n]+/g;
  let m;
  while ((m = re.exec(text))) if (m[0].trim()) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** Widens a selection to whole words so a sloppy thumb-drag doesn't cut a word in half. */
function snapToWords(text, a, b) {
  while (a > 0 && /\w/.test(text[a - 1]) && /\w/.test(text[a])) a--;
  while (b < text.length && /\w/.test(text[b - 1]) && /\w/.test(text[b])) b++;
  return [a, b];
}

/**
 * Lets the player pick a paragraph or highlight any span of message m and have only that part rewritten.
 * The result is previewed (regenerate / browse) and saved as a new swipe, or in place for the player's own posts.
 */
function rewritePart(chat, m) {
  const text = msgText(m);
  if (!text.trim()) return;
  const asUser = m.role !== 'char';
  const speaker = asUser ? S.chars[chat.characterIds[0]] : S.chars[m.charId];
  if (!speaker) return toast(asUser ? 'This chat has no characters' : 'That character was deleted');
  const conn = activeConn();
  if (!conn?.baseUrl) return toast('Set up an API connection in Settings first');
  const authorName = nameOf(m, chat);
  const paras = paragraphRanges(text);
  let sel = paras.length === 1 ? paras[0] : null;
  let range = null; // the selection the current results were made for
  const results = [];
  let idx = -1;
  let abort = null;
  let onSelChange = null;

  const pick = (a, b) => { sel = a < b ? snapToWords(text, a, b) : null; showSel(); };
  let el;
  const showSel = () => {
    $$('[data-para]', el).forEach((c, i) => c.classList.toggle('on', !!sel && sel[0] === paras[i][0] && sel[1] === paras[i][1]));
    el.querySelector('[data-sel]').innerHTML = sel
      ? `Selected: <span class="rw-pick">${esc(text.slice(sel[0], sel[1]).trim().slice(0, 90))}${sel[1] - sel[0] > 90 ? '…' : ''}</span>`
      : '<span class="muted">Nothing selected yet</span>';
  };
  const render = (busy) => {
    const has = idx >= 0;
    el.querySelector('[data-preview]').innerHTML = has ? `
      <div class="gen-out rw-out"><span class="muted">${esc(range[2].slice(-60))}</span><mark class="rw-new" data-out>${fmt(results[idx]) || '<span class="typing"><i></i><i></i><i></i></span>'}</mark><span class="muted">${esc(range[3].slice(0, 60))}</span></div>
      <div class="row between"><div class="swipes"><button class="icon-btn xs" data-nav="-1" ${idx <= 0 || busy ? 'disabled' : ''} aria-label="Previous">${ICON.left}</button><span>${idx + 1}/${results.length}</span><button class="icon-btn xs" data-nav="1" ${idx >= results.length - 1 || busy ? 'disabled' : ''} aria-label="Next">${ICON.right}</button></div>
        ${busy ? '<button class="btn ghost sm" data-x="stop">Stop</button>' : ''}</div>` : '';
    el.querySelector('[data-actions]').innerHTML = busy ? '' : has
      ? `<button class="btn" data-x="gen">↻ Regenerate</button><button class="btn primary" data-x="use">Use this</button>`
      : `<button class="btn ghost" data-x="close">Cancel</button><button class="btn primary" data-x="gen">Rewrite selection</button>`;
  };

  const generateOne = async () => {
    if (!sel) return toast('Tap a paragraph or highlight some text first');
    const how = el.querySelector('[data-how]').value.trim();
    if (!range || range[0] !== sel[0] || range[1] !== sel[1]) { results.length = 0; idx = -1; }
    range = [sel[0], sel[1], text.slice(0, sel[0]), text.slice(sel[1])];
    const passage = text.slice(sel[0], sel[1]);
    const idxM = chat.messages.indexOf(m);
    const prompt = buildPrompt(promptChat(chat), castFor(chat).characters[speaker.id] || speaker, {
      settings: { ...S.settings, persona: castFor(chat).persona }, characters: castFor(chat).characters, books: booksFor(chat),
      history: chat.messages.slice(0, idxM), mode: 'rewrite', asUser,
      extraInstruction: rewriteInstruction(authorName, range[2], passage, range[3], how),
    });
    abort = new AbortController();
    results.push(''); idx = results.length - 1;
    render(true);
    try {
      const raw = await generate(conn, { ...S.settings.gen, max_tokens: Math.max(150, estimateTokens(passage) * 3 + 80) }, prompt, {
        signal: abort.signal,
        onToken: (t) => { results[idx] = cleanRewrite(t, passage); const o = el.querySelector('[data-out]'); if (o) o.innerHTML = fmt(results[idx]); },
      });
      results[idx] = cleanRewrite(raw, passage);
      if (!results[idx].trim()) throw new Error('The model returned nothing');
    } catch (e) {
      results.splice(idx, 1); idx = results.length - 1;
      if (e.name !== 'AbortError') toast(e instanceof TypeError ? "Couldn't reach the API" : e.message, 5000);
    }
    abort = null;
    render(false);
  };

  sheet(`<h3>✏️ Rewrite part of ${esc(authorName)}'s post</h3>
    <p class="hint">Tap a paragraph, or long-press in the text and drag to highlight exactly what to change.</p>
    ${paras.length > 1 ? `<div class="chips wrap flush">${paras.map((p, i) => `<button class="chip" data-para="${i}">¶${i + 1} ${esc(text.slice(p[0], p[1]).trim().slice(0, 22))}…</button>`).join('')}</div>` : ''}
    <textarea class="input rw-src" rows="7" readonly>${esc(text)}</textarea>
    <p class="small rw-sel" data-sel></p>
    <label>How should it change? <span class="hint">Optional, e.g. "more menacing" or "she shouldn't know his name yet". Leave empty for a different take.</span><input class="input" data-how></label>
    <div data-preview></div>
    <div class="row wrap end" data-actions></div>`,
  (sheetEl, close) => {
    el = sheetEl;
    const ta = el.querySelector('.rw-src');
    const readSel = () => { if (ta.selectionEnd > ta.selectionStart) pick(ta.selectionStart, ta.selectionEnd); };
    ['select', 'mouseup', 'touchend', 'keyup'].forEach((ev) => ta.addEventListener(ev, () => setTimeout(readSel, 0)));
    onSelChange = () => { if (document.activeElement === ta) readSel(); };
    document.addEventListener('selectionchange', onSelChange);
    showSel(); render(false);
    el.addEventListener('click', async (e) => {
      const para = e.target.closest('[data-para]');
      if (para) { const [a, b] = paras[+para.dataset.para]; pick(a, b); ta.focus(); ta.setSelectionRange(a, b); return; }
      const nav = e.target.closest('[data-nav]');
      if (nav) { idx = Math.min(results.length - 1, Math.max(0, idx + +nav.dataset.nav)); render(false); return; }
      const b = e.target.closest('[data-x]');
      if (!b) return;
      if (b.dataset.x === 'gen') await generateOne();
      else if (b.dataset.x === 'stop') abort?.abort();
      else if (b.dataset.x === 'close') close();
      else if (b.dataset.x === 'use') {
        const next = range[2] + results[idx] + range[3];
        if (asUser) m.swipes[m.swipeIdx] = next; // the player's own post: edit in place
        else { m.swipes.push(next); m.swipeIdx = m.swipes.length - 1; } // keep the original one swipe back
        await saveChat(chat);
        close();
        renderMessages(chat);
        toast(asUser ? 'Rewritten' : 'Rewritten — swipe left for the original');
        if (!asUser && S.settings.continuity.mode === 'auto') checkContinuity(chat, m, { quiet: true });
      }
    });
  }).then(() => { abort?.abort(); document.removeEventListener('selectionchange', onSelChange); });
}

// ---------- write for me (impersonate) ----------

/**
 * Expands the outline in the message box into a full post in the player's voice, written into the box (not sent).
 * Tapping again while the box still holds the last result rewrites from the same outline.
 */
async function impersonate(chat) {
  if (S.impAbort) { S.impAbort.abort(); return; }
  if (S.abort) return toast('Wait for the current reply to finish');
  const conn = activeConn();
  if (!conn?.baseUrl) return toast('Set up an API connection in Settings first');
  const speaker = S.chars[chat.characterIds[0]];
  if (!speaker) return toast('This chat has no characters');
  const input = $('#input');
  const st = (S.imp ||= {})[chat.id] ||= { outline: '', last: '' };
  const cur = input.value.trim();
  if (cur !== st.last) st.outline = cur; // a fresh outline, unless the box still holds the last generated post
  const persona = personaFor(chat);
  const prompt = buildPrompt(promptChat(chat), castFor(chat).characters[speaker.id] || speaker, {
    settings: { ...S.settings, persona: castFor(chat).persona }, characters: castFor(chat).characters, books: booksFor(chat), history: chat.messages,
    mode: 'impersonate', extraInstruction: impersonateInstruction(persona.name, st.outline),
  });
  S.impAbort = new AbortController();
  const btn = $('#impBtn');
  btn.classList.add('on'); btn.textContent = '⏹';
  input.value = ''; input.placeholder = `Writing as ${persona.name}…`;
  const show = (t) => { if (location.hash === '#/chat/' + chat.id) { input.value = t; autoGrow(input); } };
  try {
    const raw = await generate(conn, S.settings.gen, prompt, { signal: S.impAbort.signal, onToken: (t) => show(cleanReply(t, persona.name, prompt.otherNames)) });
    show(cleanReply(raw, persona.name, prompt.otherNames));
  } catch (e) {
    if (e.name !== 'AbortError') { toast(e instanceof TypeError ? "Couldn't reach the API" : e.message, 5000); if (!input.value) input.value = st.outline; }
  } finally {
    S.impAbort = null;
    st.last = input.value.trim();
    try { localStorage.setItem('draft:' + chat.id, input.value); } catch { /* ignore */ }
    if (location.hash === '#/chat/' + chat.id) {
      btn.classList.remove('on'); btn.textContent = '✍';
      input.placeholder = chat.characterIds.length > 1 ? 'Message the group… (/n for narration)' : 'Message… (/n for narration)';
    }
  }
}

// ---------- generation flow ----------

function booksFor(chat) {
  const ids = new Set([...S.settings.globalLorebookIds, ...chat.lorebookIds]);
  const books = [];
  for (const cid of chat.characterIds) {
    const c = S.chars[cid];
    if (!c) continue;
    c.lorebookIds.forEach((id) => ids.add(id));
    if (c.character_book?.entries.length) books.push(c.character_book);
  }
  S.worlds[chat.worldId]?.lorebookIds.forEach((id) => ids.add(id));
  ids.forEach((id) => S.books[id] && books.push(S.books[id]));
  return books;
}

async function sendMessage(chat, forceSpeakerId = null) {
  const input = $('#input');
  let text = input.value.trim();
  if (text) {
    let role = 'user';
    const nm = text.match(/^\/(n|narrate|narrator)\s+([\s\S]+)/i);
    if (nm) { role = 'narrator'; text = nm[2]; }
    chat.messages.push(newMessage({ role, swipes: [text], personaId: role === 'user' ? personaFor(chat).id : null }));
    input.value = ''; autoGrow(input);
    try { localStorage.removeItem('draft:' + chat.id); } catch { /* ignore */ }
    await saveChat(chat);
    renderMessages(chat); scrollToBottom(true);
  }

  // An empty chat has no story yet: ask the player where the opening should start.
  if (!chat.messages.length && !text) {
    const sp = forceSpeakerId ? S.chars[forceSpeakerId] : pickSpeakers(chat, S.chars, '', personaFor(chat).name)[0]
      || S.chars[chat.characterIds.find((id) => !chat.mutedIds.includes(id))];
    if (!sp) return toast('This chat has no characters — add some in chat settings');
    const guidance = await askOpening(chat, sp);
    if (guidance == null) return;
    return runTurns(chat, [sp], { direction: guidance, extra: openingInstruction(sp.name, personaFor(chat).name) });
  }

  let speakers;
  if (forceSpeakerId) speakers = [S.chars[forceSpeakerId]];
  else {
    // An empty send means "carry on": in manual group mode, let the scene pick who continues.
    const pickChat = !text && chat.groupMode === 'manual' ? { ...chat, groupMode: 'natural' } : chat;
    speakers = pickSpeakers(pickChat, S.chars, text, personaFor(chat).name);
    if (!speakers.length) {
      if (chat.characterIds.length > 1 && chat.groupMode === 'manual') return toast('Tap a character above the input to choose who replies');
      if (!chat.characterIds.length) return toast('This chat has no characters — add some in chat settings');
      return toast('All characters are muted');
    }
  }
  await runTurns(chat, speakers.filter(Boolean));
}

async function runTurns(chat, speakers, { direction = chat.director?.text?.trim() || '', extra = '' } = {}) {
  S.abort = new AbortController();
  S.genChatId = chat.id;
  setSendButton(chat);
  let anyOk = false;
  try {
    for (const sp of speakers) {
      if (S.abort.signal.aborted) break;
      const m = newMessage({ role: 'char', charId: sp.id, name: sp.name });
      chat.messages.push(m);
      renderMessages(chat); scrollToBottom(true);
      const ok = await generateInto(chat, m, sp, 'reply', extra, direction);
      if (!ok) break;
      anyOk = true;
      afterReply(chat, m);
    }
  } finally {
    S.abort = null; S.genChatId = null;
    // A direction applies to one round of replies unless "keep" is on.
    if (anyOk && chat.director?.text && !chat.director.keep) { chat.director.text = ''; updateDirectorUi(chat); }
    setSendButton(chat);
    await saveChat(chat);
    if (location.hash.startsWith('#/chat/' + chat.id)) renderMessages(chat);
  }
}

async function regenerate(chat, m, extraInstruction = '', direction = m.direction || '') {
  const sp = S.chars[m.charId];
  if (!sp) return toast('That character was deleted');
  restoreTrackerBefore(chat, m);
  m.swipes.push(''); m.swipeIdx = m.swipes.length - 1;
  rerenderMsg(chat, m);
  S.abort = new AbortController(); S.genChatId = chat.id; setSendButton(chat);
  let ok = false;
  try { ok = await generateInto(chat, m, sp, 'reply', extraInstruction, direction); } finally {
    S.abort = null; S.genChatId = null; setSendButton(chat); await saveChat(chat); renderMessages(chat);
  }
  if (ok) afterReply(chat, m);
  return ok;
}

// ---------- opening post ----------

/** The first message of a chat. It has nothing to continue from, so rewriting it asks for guidance. */
const isOpening = (chat, m) => chat.messages[0] === m && m.role === 'char';

/**
 * Asks how the story should open. Resolves with the guidance ('' = let the AI decide) or null if cancelled.
 * Prefilled with the Director note if one is set, else the guidance used last time.
 */
function askOpening(chat, speaker) {
  const prefill = chat.director?.text?.trim() || chat.openingDirection || '';
  const extras = [chat.world?.trim() && 'World', chat.story?.trim() && 'Story', chat.scenario?.trim() && 'Scenario'].filter(Boolean);
  return sheet(`<h3>🎬 How should the scene open?</h3>
    <p class="hint">The opening can start anywhere, so tell ${esc(speaker.name)} where to begin: where and when, what's going on, and anything or anyone who should be in it.${extras.length ? ` Your ${extras.join(' and ')} settings are used too.` : ''}</p>
    <textarea class="input" rows="5" data-g placeholder="e.g. Late at night in the Rusty Anchor tavern. Kael is nursing a drink when {{user}} walks in soaked from the storm.">${esc(prefill)}</textarea>
    <div class="row wrap end"><button class="btn ghost" data-x="cancel">Cancel</button><button class="btn" data-x="free">Surprise me</button><button class="btn primary" data-x="go">Generate opening</button></div>`,
  (el, close) => {
    const ta = el.querySelector('[data-g]');
    setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 60);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-x]');
      if (!b) return;
      if (b.dataset.x === 'cancel') return close(null);
      const g = b.dataset.x === 'free' ? '' : ta.value.trim();
      if (b.dataset.x === 'go' && !g) { toast('Write some guidance, or tap Surprise me'); return; }
      chat.openingDirection = g || chat.openingDirection || '';
      saveChat(chat);
      close(g);
    });
  });
}

async function regenerateOpening(chat, m) {
  const sp = S.chars[m.charId];
  if (!sp) return toast('That character was deleted');
  const guidance = await askOpening(chat, sp);
  if (guidance == null) return;
  const ok = await regenerate(chat, m, openingInstruction(sp.name, personaFor(chat).name), guidance);
  // The opening was the "next reply" the Director note was meant for.
  if (ok && chat.director?.text && !chat.director.keep) { chat.director.text = ''; updateDirectorUi(chat); saveChat(chat); }
}

async function continueMsg(chat, m) {
  const sp = S.chars[m.charId];
  if (!sp) return;
  S.abort = new AbortController(); S.genChatId = chat.id; setSendButton(chat);
  let ok = false;
  restoreTrackerBefore(chat, m);
  try { ok = await generateInto(chat, m, sp, 'continue', '', m.direction || ''); } finally {
    S.abort = null; S.genChatId = null; setSendButton(chat); await saveChat(chat); renderMessages(chat);
  }
  if (ok) afterReply(chat, m);
}

/** Fills message m (current swipe) with a generation. Returns false on error/abort. */
async function generateInto(chat, m, speaker, mode, extraInstruction = '', direction = '') {
  const conn = activeConn();
  if (!conn?.baseUrl) { toast('Set up an API connection in Settings first'); dropEmpty(chat, m); return false; }
  // If the scene tracker is mid-update (e.g. re-reading a regenerated reply), let it finish so the
  // prompt gets current notes, but never hold a reply up for more than a few seconds.
  const pending = trackerJobs.get(chat.id);
  if (pending) await Promise.race([pending.catch(() => {}), new Promise((r) => setTimeout(r, 8000))]);
  // Same for a world adaptation in progress; without one the world's rules still go in the prompt.
  const adapting = adaptJobs.get(chat.id);
  if (adapting) await Promise.race([adapting.catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
  const idx = chat.messages.indexOf(m);
  const history = mode === 'continue' ? chat.messages.slice(0, idx + 1) : chat.messages.slice(0, idx);
  const base = mode === 'continue' ? msgText(m) : '';
  const prompt = buildPrompt(promptChat(chat), castFor(chat).characters[speaker.id] || speaker, { settings: { ...S.settings, persona: castFor(chat).persona }, characters: castFor(chat).characters, books: booksFor(chat), history, mode, extraInstruction, direction });
  if (mode !== 'continue') m.direction = direction; // what this version was asked to do (continuity check uses it)
  S.lastPrompt = { ...prompt, speaker: speaker.name, at: Date.now() };

  const join = (t) => (mode === 'continue' ? base + (base && t && !/^[\s,.!?;:'")\]]/.test(t) && !/\s$/.test(base) ? ' ' : '') + t : t);
  const update = (raw) => {
    m.swipes[m.swipeIdx] = join(cleanReply(raw, speaker.name, prompt.otherNames));
    const el = $(`[data-mid="${m.id}"] .text`);
    if (el) el.innerHTML = fmt(msgText(m));
    scrollToBottom();
  };
  try {
    const out = await generate(conn, S.settings.gen, prompt, { signal: S.abort.signal, onToken: update });
    update(out);
    if (!msgText(m).trim()) { toast('The model returned an empty reply'); dropEmpty(chat, m); return false; }
    m.time = Date.now();
    return true;
  } catch (e) {
    if (e.name !== 'AbortError') toast(e instanceof TypeError ? `Network error: couldn't reach ${new URL(conn.baseUrl).host}` : e.message, 6000);
    dropEmpty(chat, m);
    return false;
  }
}

// ---------- continuity check ----------

/** The chat as the prompt builders should see it (no tracker notes when the tracker is off). */
const promptChat = (chat) => ({ ...chat, tracker: S.settings.tracker.mode === 'off' ? null : chat.tracker, worldDef: S.worlds[chat.worldId] || null });

/** Background jobs after a finished reply: continuity check and scene tracker. */
function afterReply(chat, m) {
  if (S.settings.continuity.mode === 'auto') checkContinuity(chat, m, { quiet: true });
  if (S.settings.tracker.mode === 'auto' && chat.tracker?.enabled !== false) updateTracker(chat, { quiet: true });
}

const showIfVisible = (chat, m) => { if (location.hash === '#/chat/' + chat.id && S.editingMsg !== m.id) rerenderMsg(chat, m); };

/** Asks the model to compare message m against the story so far; stores the result on m.check. */
async function checkContinuity(chat, m, { quiet = false } = {}) {
  const speaker = S.chars[m.charId];
  const text = msgText(m);
  if (!speaker || !text.trim() || m.check?.status === 'running' && m.check.text === text) return;
  const conn = helperConn();
  if (!conn?.baseUrl) return quiet || toast('Set up an API connection in Settings first');
  m.check = { text, status: 'running', issues: [] };
  showIfVisible(chat, m);
  try {
    const messages = buildContinuityCheck(promptChat(chat), castFor(chat).characters[speaker.id] || speaker, text, {
      settings: { ...S.settings, persona: castFor(chat).persona }, characters: castFor(chat).characters, books: booksFor(chat),
      history: chat.messages.slice(0, chat.messages.indexOf(m)), direction: m.direction || '',
    });
    const raw = await generate(conn, helperGen(1000), { messages });
    if (msgText(m) !== text) return; // edited while we were checking
    const issues = parseContinuity(raw, text);
    m.check = { text, status: issues.length ? 'issues' : 'ok', issues };
  } catch (e) {
    if (msgText(m) !== text) return;
    m.check = { text, status: 'error', error: e.message, issues: [] };
    if (!quiet) toast('Continuity check: ' + e.message, 5000);
  }
  await saveChat(chat);
  showIfVisible(chat, m);
}

// ---------- scene tracker ----------

const trackerJobs = new Map(); // chat id -> running update promise

/**
 * Reads the messages since the last update and merges what the helper model found into chat.tracker.
 * A snapshot is kept so regenerating the newest reply can undo what the discarded version added.
 */
async function updateTracker(chat, { quiet = false } = {}) {
  if (trackerJobs.has(chat.id)) await trackerJobs.get(chat.id); // one update per chat at a time
  const conn = helperConn();
  if (!conn?.baseUrl) return quiet || toast('Set up an API connection in Settings first');
  chat.tracker ||= emptyTracker();
  const job = (async () => {
    const persona = personaFor(chat);
    const req = buildTrackerUpdate(chat, { settings: { ...S.settings, persona }, characters: S.chars });
    if (!req.count) return quiet || toast('No new messages to read');
    setTrackerStatus(chat, 'running');
    try {
      const raw = await generate(conn, helperGen(1200), { messages: req.messages });
      const update = parseTrackerUpdate(raw);
      chat.trackerUndo = { msgId: req.lastMsgId, snapshot: structuredClone({ ...chat.tracker, lastMsgId: chat.tracker.lastMsgId }) };
      const exclude = [persona.name, ...chat.characterIds.map((id) => S.chars[id]?.name).filter(Boolean)];
      const added = mergeTracker(chat.tracker, update, { exclude, uid });
      chat.tracker.lastMsgId = req.lastMsgId;
      await saveChat(chat);
      setTrackerStatus(chat, 'ok');
      if (!quiet) toast(added ? `Scene updated: ${added} new entr${added > 1 ? 'ies' : 'y'}` : 'Scene updated');
    } catch (e) {
      setTrackerStatus(chat, 'error', e.message);
      if (!quiet) toast('Scene tracker: ' + (e instanceof TypeError ? "couldn't reach the API" : e.message), 5000);
    }
  })();
  trackerJobs.set(chat.id, job);
  try { await job; } finally { trackerJobs.delete(chat.id); }
  if (location.hash === `#/chat/${chat.id}/tracker`) route();
}

/** If m is the reply the last tracker update read, put the tracker back to how it was before. */
function restoreTrackerBefore(chat, m) {
  const u = chat.trackerUndo;
  if (!u || !chat.tracker) return;
  const idx = chat.messages.indexOf(m);
  const markIdx = chat.messages.findIndex((x) => x.id === u.msgId);
  if (markIdx >= idx) { chat.tracker = u.snapshot; chat.trackerUndo = null; }
}

function setTrackerStatus(chat, status, error = '') {
  S.trackerStatus = { ...(S.trackerStatus || {}), [chat.id]: { status, error } };
  const dot = $('#trackerDot');
  if (dot && location.hash === '#/chat/' + chat.id) { dot.className = 'tdot ' + status; dot.title = error || ''; }
}

function applyContinuityFix(m, issue) {
  const text = msgText(m);
  const loc = locateQuote(text, issue.quote);
  if (!loc) return false;
  const next = text.slice(0, loc[0]) + issue.fix + text.slice(loc[1]);
  m.swipes[m.swipeIdx] = next;
  const rest = m.check.issues.filter((i) => i !== issue && locateQuote(next, i.quote));
  m.check = { text: next, status: rest.length ? 'issues' : 'ok', issues: rest, fixed: true };
  return true;
}

function reviewContinuity(chat, m) {
  const isLast = chat.messages[chat.messages.length - 1] === m;
  sheet('<div id="ccBody"></div>', (el, close) => {
    const body = el.querySelector('#ccBody');
    const render = () => {
      const issues = m.check?.status === 'issues' && m.check.text === msgText(m) ? m.check.issues : [];
      if (!issues.length) { close(); return; }
      body.innerHTML = `<h3>Continuity check — ${esc(m.name)}</h3>
        ${issues.map((it, i) => `<div class="cc-issue">
          <p class="cc-problem">${esc(it.problem || 'Contradicts the story so far.')}</p>
          <div class="cc-diff"><del>${esc(it.quote)}</del><ins>${esc(it.fix) || '<i>(remove)</i>'}</ins></div>
          <div class="row end"><button class="btn ghost sm" data-ignore="${i}">Ignore</button><button class="btn primary sm" data-apply="${i}">Apply fix</button></div></div>`).join('')}
        <div class="row wrap end">${isLast && !S.abort ? '<button class="btn sm" data-x="rewrite">Rewrite reply instead</button>' : ''}${issues.length > 1 ? '<button class="btn primary sm" data-x="all">Apply all</button>' : ''}</div>`;
    };
    const commit = () => { saveChat(chat); showIfVisible(chat, m); render(); };
    body.addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      const issues = m.check.issues;
      if (t.dataset.apply) {
        if (!applyContinuityFix(m, issues[+t.dataset.apply])) toast("That text has changed — edit the message instead");
        commit();
      } else if (t.dataset.ignore) {
        const rest = issues.filter((_, i) => i !== +t.dataset.ignore);
        m.check = { ...m.check, issues: rest, status: rest.length ? 'issues' : 'ok', fixed: true };
        commit();
      } else if (t.dataset.x === 'all') {
        [...issues].forEach((it) => applyContinuityFix(m, it));
        commit();
        toast('Fixes applied');
      } else if (t.dataset.x === 'rewrite') {
        const notes = issues.map((it) => `- ${it.problem || it.quote}`).join('\n');
        close();
        regenerate(chat, m, `[Continuity notes: a previous draft of this reply contradicted the story. Avoid these mistakes and stay consistent with what has actually happened:\n${notes}]`);
      }
    });
    render();
  });
}

/** Removes an empty swipe / message left by a failed generation. */
function dropEmpty(chat, m) {
  if (msgText(m).trim()) return;
  if (m.swipes.length > 1) { m.swipes.splice(m.swipeIdx, 1); m.swipeIdx = m.swipes.length - 1; } else chat.messages.splice(chat.messages.indexOf(m), 1);
}

function showLastPrompt() {
  const p = S.lastPrompt;
  if (!p) return toast('Nothing generated yet this session');
  sheet(`<h3>Last prompt — ${esc(p.speaker)}</h3>
    <p class="muted small">≈ ${estimateTokens(p.messages.map((m) => m.content).join('\n'))} tokens · lore entries: ${p.lore.length ? esc(p.lore.map((e) => e.comment || e.keys[0] || '?').join(', ')) : 'none'}</p>
    <div class="prompt-view">${p.messages.map((m) => `<div class="pm"><b>${m.role}</b><pre>${esc(m.content)}</pre></div>`).join('')}</div>
    <div class="row end"><button class="btn" data-x>Close</button></div>`, (el, close) => el.querySelector('[data-x]').onclick = () => close());
}

async function addMembers(chat) {
  const r = await pickCharacters('Add characters', chat.characterIds, 'Add');
  if (!r) return;
  const underway = chat.messages.some((m) => msgText(m).trim());
  chat.characterIds.push(...r.ids);
  if (r.allGreetings) r.ids.forEach((id) => { const g = greetingMessage(S.chars[id], personaFor(chat).name); if (g) chat.messages.push(g); });
  await saveChat(chat);
  route();
  if (underway) for (const id of r.ids) await fitToStory(chat, id); // a story is under way: offer to fit each newcomer
  if (chat.worldId) adaptCast(chat);
}

// ---------- scene tracker view ----------

const KIND_ICON = { character: '👤', place: '📍', object: '🗝', fact: '📌' };
const KIND_LABEL = { character: 'People', place: 'Places', object: 'Objects', fact: 'Facts' };

function viewTracker(chat) {
  chat.tracker ||= emptyTracker();
  const tr = chat.tracker;
  const save = debounce(() => saveChat(chat), 400);
  const st = S.trackerView ||= { kind: '*', q: '', open: new Set() };
  const globalOff = S.settings.tracker.mode === 'off';

  const entryHtml = (e) => {
    const i = tr.entries.indexOf(e);
    const open = st.open.has(e.id);
    return `<div class="entry ${open ? 'open' : ''}" data-eid="${e.id}">
      <div class="entry-head" data-act="toggle" data-id="${e.id}"><span class="k-ic">${KIND_ICON[e.kind] || '📌'}</span>
        <span class="grow"><b>${esc(e.name)}</b>${e.pinned ? ' <span class="badge accent">pinned</span>' : ''}${e.locked ? ' <span class="badge">🔒</span>' : ''}<br><span class="muted small">${esc(e.details.slice(0, 120))}</span></span></div>
      ${open ? `<div class="entry-body">
        <div class="row"><label class="grow">Name<input class="input" data-bind="entries.${i}.name"></label>
          <label class="narrow">Kind<select class="input" data-bind="entries.${i}.kind">${Object.keys(KIND_ICON).map((k) => `<option value="${k}">${k}</option>`).join('')}</select></label></div>
        <label>Also called<input class="input" data-bind="entries.${i}.aliases" data-type="list" placeholder="Other names, comma separated"></label>
        <label>Details<textarea class="input" rows="3" data-bind="entries.${i}.details"></textarea></label>
        <div class="row wrap"><label class="check"><input type="checkbox" data-bind="entries.${i}.pinned"> Pinned (always sent to the bot)</label>
          <label class="check"><input type="checkbox" data-bind="entries.${i}.locked"> Locked (tracker won't change it)</label></div>
        <div class="row end"><button class="btn danger sm" data-act="del" data-i="${i}">Delete</button></div></div>` : ''}</div>`;
  };
  const listHtml = () => {
    const q = st.q.trim().toLowerCase();
    const list = tr.entries
      .filter((e) => (st.kind === '*' || e.kind === st.kind) && (!q || [e.name, e.details, ...(e.aliases || [])].join(' ').toLowerCase().includes(q)))
      .sort((a, b) => (b.pinned - a.pinned) || (b.lastSeen || 0) - (a.lastSeen || 0));
    return list.map(entryHtml).join('') || `<p class="muted center pad">${tr.entries.length ? 'Nothing matches.' : 'Nothing tracked yet. Entries appear as new people, places and things show up in the story.'}</p>`;
  };
  const count = (k) => tr.entries.filter((e) => e.kind === k).length;

  const onField = (path) => {
    // Hand-edited details stay put: lock the entry so the tracker won't overwrite them.
    const m = path.match(/^entries\.(\d+)\.(details|name)$/);
    if (m && !tr.entries[+m[1]].locked) {
      tr.entries[+m[1]].locked = true;
      const box = $(`[data-bind="entries.${m[1]}.locked"]`);
      if (box) box.checked = true;
    }
    save();
  };
  const render = () => {
    const status = S.trackerStatus?.[chat.id];
    app.innerHTML = `${header({ title: 'Scene tracker', sub: esc(chatTitle(chat)), actions: `<button class="btn sm primary" data-act="update" ${status?.status === 'running' ? 'disabled' : ''}>${status?.status === 'running' ? 'Updating…' : 'Update now'}</button>` })}
    <main class="scroll pad-bottom" id="main">
      ${globalOff ? '<p class="hint pad">The scene tracker is turned off in Settings, so these notes are not being sent to the bot.</p>' : ''}
      ${status?.status === 'error' ? `<p class="hint pad err-text">Last update failed: ${esc(status.error)}</p>` : ''}
      <section class="panel">
        <label class="check"><input type="checkbox" data-bind="enabled"> Track this chat and send the notes to the bot</label>
        <p class="muted small">${tr.updatedAt ? `Last updated ${timeAgo(tr.updatedAt) === 'now' ? 'just now' : timeAgo(tr.updatedAt) + ' ago'}` : 'Not updated yet'}${S.settings.tracker.mode === 'manual' ? ' · updates only when you tap Update now' : ''}</p>
      </section>
      <section class="panel"><h2>Current scene</h2>
        <div class="row"><label class="grow">📍 Location<input class="input" data-bind="scene.location"></label><label class="grow">🕰 Time<input class="input" data-bind="scene.time"></label></div>
        <label>👥 Present<input class="input" data-bind="scene.present" data-type="list" placeholder="Who is in the scene"></label>
        <label>🎭 Situation<textarea class="input" rows="2" data-bind="scene.situation"></textarea></label>
      </section>
      <div class="pad sticky-search"><input class="input" type="search" id="tq" placeholder="Search notes…" value="${esc(st.q)}"></div>
      <div class="chips">${[['*', `All ${tr.entries.length}`], ...Object.keys(KIND_ICON).map((k) => [k, `${KIND_ICON[k]} ${KIND_LABEL[k]} ${count(k)}`])].map(([k, l]) => `<button class="chip ${st.kind === k ? 'on' : ''}" data-act="kind" data-k="${k}">${l}</button>`).join('')}</div>
      <div class="entries" id="tlist">${listHtml()}</div>
      <button class="btn block" data-act="add">${ICON.plus} Add note</button>
      <div class="center pad"><button class="btn ghost danger sm" data-act="clear">Clear all notes</button></div>
    </main>`;
    bindFields($('#main'), tr, onField);
    $('#tq').addEventListener('input', (e) => { st.q = e.target.value; $('#tlist').innerHTML = listHtml(); bindFields($('#tlist'), tr, onField); });
  };
  render();

  handleActs({
    update: () => { updateTracker(chat); setTimeout(render, 50); },
    kind: (el) => { st.kind = el.dataset.k; render(); },
    toggle: (el) => { const id = el.dataset.id; st.open.has(id) ? st.open.delete(id) : st.open.add(id); save.flush(); render(); },
    add: () => {
      const e = { id: uid(), kind: st.kind === '*' ? 'character' : st.kind, name: 'New note', aliases: [], details: '', pinned: false, locked: true, created: Date.now(), lastSeen: Date.now() };
      tr.entries.push(e); st.open.add(e.id); st.q = '';
      save.flush(); render();
      $(`[data-eid="${e.id}"]`)?.scrollIntoView({ block: 'center' });
    },
    del: async (el) => { if (await confirmBox('Delete this note?', 'Delete', true)) { tr.entries.splice(+el.dataset.i, 1); save.flush(); render(); } },
    clear: async () => {
      if (!(await confirmBox('Clear the scene and all notes for this chat? The next update will rebuild them from recent messages only.', 'Clear', true))) return;
      chat.tracker = { ...emptyTracker(), enabled: tr.enabled };
      chat.trackerUndo = null;
      await saveChat(chat); viewTracker(chat);
    },
  });
}

// ---------- chat settings ----------

function viewChatSettings(chat) {
  const books = sortByUpdated(S.books);
  const save = debounce(() => saveChat(chat), 400);
  const members = chat.characterIds.map((id) => S.chars[id] || { id, name: '(deleted)', avatar: '' });
  app.innerHTML = `${header({ title: 'Chat settings' })}
  <main class="scroll pad-bottom" id="main">
    <section class="panel"><label>Title<input class="input" data-bind="title" placeholder="${esc(chat.characterIds.map((id) => S.chars[id]?.name).join(', '))}"></label>
      <div class="row"><img class="p-av" src="${personaAvatar(personaFor(chat))}" alt=""><div class="grow"><b>You: ${esc(personaFor(chat).name)}</b>
        <div class="muted small">${chat.personaId ? 'Persona chosen for this chat' : 'Using your default persona'}</div></div><button class="btn sm" data-act="persona">Change</button></div></section>
    <section class="panel"><div class="row between"><h2>Characters</h2><button class="btn sm" data-act="add">${ICON.plus} Add</button></div>
      ${members.map((c, i) => `<div class="member"><img src="${avatarOf(c)}" alt=""><span class="grow">${esc(c.name)}${S.chars[c.id] ? `<br>${chat.fits?.[c.id] ? `<button class="badge ok fitb" data-act="fit" data-id="${c.id}">✓ Fitted to story${chat.fits[c.id].cardKey !== adaptationKey({}, cardKey(S.chars[c.id])) ? ' · card changed' : ''}</button>` : `<button class="badge fitb" data-act="fit" data-id="${c.id}">Fit to story…</button>`}` : ''}</span>
        <button class="icon-btn xs" data-act="up" data-i="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
        <label class="check small"><input type="checkbox" data-mute="${c.id}" ${chat.mutedIds.includes(c.id) ? 'checked' : ''}> mute</label>
        <button class="icon-btn sm" data-act="remove" data-id="${c.id}" aria-label="Remove">${ICON.trash}</button></div>`).join('')}
      <label>Who replies after you send a message?<select class="input" data-bind="groupMode">
        <option value="natural">Natural — characters you mention reply; otherwise one picked by talkativeness</option>
        <option value="round">Round robin — every unmuted character replies in order</option>
        <option value="manual">Manual — nobody replies until you tap a character</option></select></label>
      <p class="hint">In any mode, tap a character's bubble above the message box to make them speak next. Send an empty message to let the scene continue.</p>
    </section>
    <section class="panel"><h2>🌍 World</h2>
      <label>Set this chat in a world from your library${worldSelectHtml(chat.worldId, 'id="worldSel"')}</label>
      <div id="worldCast">${worldCastHtml(chat)}</div>
    </section>
    <section class="panel"><h2>Story &amp; World notes</h2>
      <p class="hint">Optional, and only for this chat. Use them to set up things the character cards${chat.worldId ? ' and the world' : ''} don't cover.</p>
      <label><span class="sec-title">🌍 ${chat.worldId ? 'More world details' : 'World'}</span><span class="hint">The setting: places, history, magic or tech, factions, rules of the world. Example: "A kingdom where dragons rule the northern peaks and magic is outlawed."</span><textarea class="input" rows="4" data-bind="world"></textarea></label>
      <label><span class="sec-title">📖 Story</span><span class="hint">The premise and where the story should head over time. Example: "The princess has been taken by the dragon queen; {{user}} sets out to rescue her."</span><textarea class="input" rows="4" data-bind="story"></textarea></label>
    </section>
    <section class="panel"><div class="row between"><h2>Scene tracker</h2><button class="btn sm" data-act="tracker">Open</button></div>
      <p class="hint">Automatic notes on the current scene and the people, places and things that show up in this chat.</p></section>
    <section class="panel"><h2>Scene</h2>
      <label>Scenario override<span class="hint">Replaces the characters' own scenario in this chat.</span><textarea class="input" rows="3" data-bind="scenario"></textarea></label>
      <label>Author's note<span class="hint">Short steering text inserted near the end of the context.</span><textarea class="input" rows="2" data-bind="authorNote"></textarea></label>
      <label class="narrow">Insertion depth<input class="input" type="number" min="0" data-bind="authorNoteDepth"></label>
    </section>
    <section class="panel"><h2>Lorebooks in this chat</h2>
      ${books.length ? books.map((b) => `<label class="check"><input type="checkbox" data-chatbook value="${b.id}" ${chat.lorebookIds.includes(b.id) ? 'checked' : ''}> ${esc(b.name)}</label>`).join('') : '<p class="muted small">No standalone lorebooks.</p>'}
      <p class="hint">Also active: global lorebooks, plus each character's embedded and linked lorebooks.</p>
    </section>
    <section class="panel"><div class="row wrap"><button class="btn" data-act="export">Export chat</button><button class="btn danger" data-act="delete">Delete chat</button></div></section>
  </main>`;
  const main = $('#main');
  bindFields(main, chat, save);
  $('#worldSel').addEventListener('change', async (e) => {
    chat.worldId = e.target.value || null;
    await saveChat(chat);
    viewChatSettings(chat);
    if (chat.worldId) { toast(`Adapting the cast to ${S.worlds[chat.worldId].name}…`); adaptCast(chat); }
  });
  main.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.mute) { chat.mutedIds = $$('[data-mute]:checked', main).map((x) => x.dataset.mute); save(); }
    if (t.hasAttribute('data-chatbook')) { chat.lorebookIds = $$('[data-chatbook]:checked', main).map((x) => x.value); save(); }
  });
  handleActs({
    persona: async () => { await switchChatPersona(chat); },
    adView: (el) => viewAdaptation(chat, el.dataset.k),
    fit: (el) => fitMenu(chat, el.dataset.id),
    adRedo: (el) => { adaptCast(chat, { force: [el.dataset.k], quiet: false }); setTimeout(() => refreshWorldPanel(chat), 30); },
    tracker: () => go(`/chat/${chat.id}/tracker`),
    add: () => addMembers(chat),
    up: (el) => { const i = +el.dataset.i; [chat.characterIds[i - 1], chat.characterIds[i]] = [chat.characterIds[i], chat.characterIds[i - 1]]; save.flush(); viewChatSettings(chat); },
    remove: async (el) => {
      if (!(await confirmBox('Remove this character from the chat? Their messages stay.', 'Remove'))) return;
      chat.characterIds = chat.characterIds.filter((x) => x !== el.dataset.id);
      chat.mutedIds = chat.mutedIds.filter((x) => x !== el.dataset.id);
      save.flush(); viewChatSettings(chat);
    },
    export: () => exportChat(chat),
    delete: async () => {
      if (!(await confirmBox('Delete this chat?', 'Delete', true))) return;
      await db.del('chats', chat.id); delete S.chats[chat.id]; go('/chats');
    },
  });
}

// =====================================================================
// BOOT
// =====================================================================

async function boot() {
  S.settings = await loadSettings();
  for (const c of await db.all('characters')) S.chars[c.id] = c;
  for (const b of await db.all('lorebooks')) S.books[b.id] = b;
  for (const c of await db.all('chats')) S.chats[c.id] = c;
  for (const p of await db.all('personas')) S.personas[p.id] = p;
  for (const w of await db.all('worlds')) S.worlds[w.id] = w;
  if (!Object.keys(S.personas).length) {
    const lp = S.settings.persona;
    const p = newPersona({ name: lp.name || 'User', description: lp.description || '', avatar: lp.avatar || '' });
    await savePersona(p);
    S.settings.activePersonaId = p.id;
    await saveSettings(S.settings);
  }
  window.addEventListener('hashchange', route);
  initPhysicalKeyboard();
  onBack(() => {
    if (closeTopModal()) return true;
    if (S.editingMsg) { S.editingMsg = null; route(); return true; }
    const [view] = parts();
    if (!view || HOME_TABS.includes(view)) {
      if (S.homeTab !== 'chats') { go('/chats'); return true; }
      return false;
    }
    history.back();
    return true;
  });
  // Allow sending with Enter on physical keyboards (Shift+Enter = newline)
  document.addEventListener('keydown', (e) => {
    if (e.target.id === 'input' && e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) {
      e.preventDefault(); $('#sendBtn')?.click();
    }
  });
  route();
  if ('serviceWorker' in navigator && !isNative && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot().catch((e) => { app.innerHTML = `<div class="empty"><h2>Failed to start</h2><p>${esc(e.message)}</p></div>`; });
