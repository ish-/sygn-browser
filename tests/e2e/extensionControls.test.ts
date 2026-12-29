/**
 * What browser://extensions lets the user set for an extension (docs/EXTENSIONS.md): its
 * Auto-update choice, its shortcuts, its permissions, search results pages, sites for a day and
 * the Ask mode, file URLs and private windows. A probe MV3 extension with a key (so it loads as an installed one), asking for
 * 127.0.0.1, with a content script there and a command.
 */
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { launch, type App } from './lib/app.ts';
import { TestServer } from './lib/server.ts';

const NAME = 'E2E Controls Probe';

/** Runs on 127.0.0.1 and passes the page's postMessage on to the worker. */
const CONTENT = `
document.documentElement.dataset.e2eControls = 'ran';
window.addEventListener('message', async (e) => {
  if (e.source !== window || !e.data || e.data.to !== 'probe') return;
  let reply;
  try { reply = await chrome.runtime.sendMessage(e.data); } catch (err) { reply = { error: String(err) }; }
  window.postMessage({ from: 'probe', id: e.data.id, reply }, '*');
});`;

/**
 * The library's APIs answer a call they refuse with undefined (its preload logs the error), so
 * `cookies` says whether an array came back. Cookies changed in the session are kept as they arrive.
 */
const WORKER = `
chrome.cookies.onChanged.addListener((change) => { if (!change.removed) chrome.storage.local.set({ lastCookie: change.cookie.name }); });
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg.cmd) {
      case 'storage': await chrome.storage.local.set({ x: 1 }); return (await chrome.storage.local.get('x')).x;
      case 'stored': return (await chrome.storage.local.get('x')).x ?? null;
      case 'cookies': return Array.isArray(await chrome.cookies.getAll({}));
      case 'notifications': return (await chrome.notifications.getAll()) !== undefined;
      case 'lastCookie': return (await chrome.storage.local.get('lastCookie')).lastCookie ?? null;
    }
  })().then(reply, (err) => reply({ error: String(err) }));
  return true;
});`;

/** A key, and the id Chrome derives from it (the first 16 bytes of its SHA-256, 0–f as a–p). */
function newKey(): { key: string; id: string } {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const hex = crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex');
  return { key: der.toString('base64'), id: [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('') };
}

function writeProbe(profile: string, id: string, key: string) {
  const dir = path.join(profile, 'Extensions', id, '1.0_0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: NAME,
    version: '1.0',
    key,
    background: { service_worker: 'sw.js' },
    permissions: ['storage', 'contextMenus', 'cookies'],
    host_permissions: ['http://127.0.0.1/*'],
    content_scripts: [
      { matches: ['http://127.0.0.1/*'], js: ['content.js'] },
      // www.google.com is 127.0.0.1 here (LAUNCH_ARGS)
      { matches: ['*://www.google.com/*'], js: ['google.js'] },
      { matches: ['file:///*'], js: ['file.js'] },
    ],
    commands: {
      _execute_action: { suggested_key: { default: 'Ctrl+Shift+9' } },
      probe: { description: 'Probe command', suggested_key: { default: 'Alt+Shift+P' } },
    },
    action: {},
  }));
  fs.writeFileSync(path.join(dir, 'content.js'), CONTENT);
  fs.writeFileSync(path.join(dir, 'google.js'), `document.documentElement.dataset.e2eGoogle = 'ran';`);
  fs.writeFileSync(path.join(dir, 'file.js'), `document.documentElement.dataset.e2eFile = 'ran';`);
  fs.writeFileSync(path.join(dir, 'sw.js'), WORKER);
}

/** Google's pages come from the test server: search results pages are closed to content scripts. */
const LAUNCH_ARGS = ['--host-resolver-rules=MAP www.google.com 127.0.0.1'];

let app: App;
let server: TestServer;
let profile: string;
let probe: { key: string; id: string };
let home: string;

before(async () => {
  server = await new TestServer().start();
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sygn-e2e-extctl-'));
  probe = newKey();
  writeProbe(profile, probe.id, probe.key);
  fs.writeFileSync(path.join(profile, 'extension-installs.json'), '{}');
  // Agreed to at install (extensionPrivacy.ts); an entry that is not an extension ID is dropped
  fs.writeFileSync(path.join(profile, 'extension-privacy.json'), JSON.stringify({
    [probe.id]: { kind: 'some', handles: ['Website content'], at: Date.UTC(2026, 11, 1) },
    'not-an-id': { kind: 'none', handles: [] },
  }));
  // Saved by a build from before the Auto-update choice: one list, read as "after the wait"
  fs.writeFileSync(path.join(profile, 'extension-updates.json'), JSON.stringify({ lastCheck: Date.now(), autoUpdate: [probe.id], offers: {}, flags: {}, verdicts: {} }));
  app = await launch({ profile, args: LAUNCH_ARGS });
  home = (await app.state()).openOrder[0];
});

after(async () => {
  await app?.quit();
  await server?.stop();
  if (profile && !process.env.SYGN_E2E_KEEP) fs.rmSync(profile, { recursive: true, force: true });
});

beforeEach(async () => {
  await app.eval((ctx, home) => {
    const m = ctx.mgr();
    m.hideUi();
    for (const id of [...m.openOrder]) if (id !== home) m.closeTab(id, true, false);
    m.switchToTab(home);
  }, home);
});

/** browser://extensions, where window.browserAPI has the page's calls. */
const extensionsPage = () => app.openTab('browser://extensions');

/** Runs `fn(...args)` in tab `id` of window `w` (windows go oldest first). */
function inTabOf<T, A extends unknown[]>(w: number, id: string, fn: (...args: A) => T, ...args: A): Promise<Awaited<T>> {
  return app.eval((ctx, w, id, src, args) => ctx.wc(id, w)!.executeJavaScript('(' + src + ')(...' + JSON.stringify(args) + ')', true), w, id, String(fn), args) as Promise<Awaited<T>>;
}

/** Asks the probe's worker, through its content script in tab `tab` (of window `w`). */
function ask<T = any>(tab: string, msg: Record<string, unknown>, w = 0): Promise<T> {
  return inTabOf(w, tab, (msg) => new Promise((resolve) => {
    const id = Math.random();
    const timer = setTimeout(() => resolve({ error: 'no answer from the probe' }), 5000);
    addEventListener('message', function on(e) {
      if (e.data?.from !== 'probe' || e.data.id !== id) return;
      clearTimeout(timer);
      removeEventListener('message', on);
      resolve(e.data.reply);
    });
    postMessage({ ...msg, to: 'probe', id }, '*');
  }), msg) as Promise<T>;
}

/** A tab on 127.0.0.1 once the content script ran: after a reload of the extension, the scripts of open pages have lost it. */
async function probedTab(name = 'probed'): Promise<string> {
  const t = await app.openTab(server.url(`/p/${name}`));
  await app.poll(() => app.inTab(t, () => document.documentElement.dataset.e2eControls === 'ran'), { what: 'the content script' });
  return t;
}

const probeDir = () => path.join(profile, 'Extensions', probe.id, '1.0_0');
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('Data it handles: what was agreed to at install shows on the page', async () => {
  const page = await extensionsPage();
  const details = await app.inTab(page, (id) => (window as any).browserAPI.extensionsInstalled().then((list: any[]) => list.find((e) => e.id === id)), probe.id);
  assert.deepEqual(details.dataAgreed, { kind: 'some', handles: ['Website content'], at: Date.UTC(2026, 11, 1) });
  await app.inTab(page, (name) => {
    const card = Array.from(document.querySelectorAll('.ExtensionsPage__item')).find((c) => c.textContent!.includes(name))!;
    Array.from(card.querySelectorAll('button')).find((b) => b.textContent === 'Details')!.click();
  }, NAME);
  await app.poll(() => app.inTab(page, () => document.body.innerText.includes('Website content (agreed')), { what: 'the Data it handles row' });
});

test('Auto-update: a list saved before reads as after the wait; the choice is saved as a mode', async () => {
  const page = await extensionsPage();
  const mode = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsUpdates().then((s: any) => s.extensions[id]?.autoUpdate ?? 'off'), probe.id);
  assert.equal(await mode(), 'wait');
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetAutoUpdate(id, 'now'), probe.id);
  assert.equal(await mode(), 'now');
  const saved = JSON.parse(fs.readFileSync(path.join(profile, 'extension-updates.json'), 'utf8'));
  assert.deepEqual([saved.autoUpdate, saved.autoUpdateNow], [[], [probe.id]]);
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetAutoUpdate(id, 'off'), probe.id);
  assert.equal(await mode(), 'off');
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetAutoUpdate(id, 'sometimes'), probe.id);
  assert.equal(await mode(), 'off', 'an unknown mode is refused');
});

/** The probe's items in the Extensions menu: label → accelerator ('' for none). */
const menuKeys = () => app.eval((ctx) => {
  const ext = ctx.electron.Menu.getApplicationMenu()!.items.find((i) => i.label === 'Extensions')!;
  return Object.fromEntries(ext.submenu!.items.filter((i) => i.label.startsWith('E2E Controls Probe')).map((i) => [i.label, i.accelerator ?? '']));
});
const PROBE_ITEM = `${NAME}: Probe command`;
const ACTION_ITEM = `${NAME}: Activate the extension`;
const isMac = process.platform === 'darwin';

test('Shortcuts: recorded on the page, refused when Sygn has them, taken from another command, removed and reset', async () => {
  const page = await extensionsPage();
  assert.deepEqual(await menuKeys(), { [ACTION_ITEM]: isMac ? 'Command+Shift+9' : 'Control+Shift+9', [PROBE_ITEM]: 'Alt+Shift+P' });
  const shortcuts = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsInstalled().then((list: any[]) => list.find((e) => e.id === id).shortcuts), probe.id);
  const set = (keys: string | null) => app.inTab(page, (id, keys) => (window as any).browserAPI.extensionsSetShortcut(id, 'probe', keys), probe.id, keys);

  // Recorded: a click on the keys, then the keys pressed
  await app.inTab(page, () => (document.querySelector('.ExtensionsPage__btn[aria-expanded]') as HTMLElement).click());
  await app.poll(() => app.inTab(page, () => !!document.querySelector('[data-command="probe"]')), { what: 'the Shortcuts row' });
  await app.click(page, '[data-command="probe"]');
  await app.poll(() => app.inTab(page, () => document.querySelector('[data-command="probe"]')!.classList.contains('--recording')), { what: 'recording' });
  await app.press(page, 'J', ['control', 'alt']);
  await app.poll(async () => (await menuKeys())[PROBE_ITEM] === 'Control+Alt+J', { what: 'the recorded keys in the menu' });
  const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'extension-shortcuts.json'), 'utf8'));
  assert.deepEqual(saved(), { [probe.id]: { probe: 'Control+Alt+J' } });
  const probeRow = async () => (await shortcuts()).find((s: any) => s.name === 'probe');
  assert.deepEqual(await probeRow(), { name: 'probe', description: 'Probe command', shortcut: isMac ? '⌃⌥J' : 'Ctrl+Alt+J', suggested: isMac ? '⌥⇧P' : 'Alt+Shift+P', custom: true });

  // Sygn's keys are refused, naming the command; the menu's role keys too
  assert.deepEqual(await set(isMac ? 'Cmd+T' : 'Ctrl+T'), { ok: false, error: 'reserved', owner: 'New Tab' });
  assert.deepEqual(await set(isMac ? 'Cmd+C' : 'Ctrl+C'), { ok: false, error: 'reserved', owner: 'Copy' });
  assert.deepEqual(await set('Shift+J'), { ok: false, error: 'modifier' });
  assert.equal((await menuKeys())[PROBE_ITEM], 'Control+Alt+J');

  // Another command's keys move here
  assert.deepEqual(await set(isMac ? 'Cmd+Shift+9' : 'Ctrl+Shift+9'), { ok: true, tookFrom: ACTION_ITEM });
  assert.deepEqual(await menuKeys(), { [ACTION_ITEM]: '', [PROBE_ITEM]: isMac ? 'Command+Shift+9' : 'Control+Shift+9' });
  const action = (await shortcuts()).find((s: any) => s.name === '_execute_action');
  assert.deepEqual([action.shortcut, action.wanted, action.takenBy], ['', isMac ? '⇧⌘9' : 'Ctrl+Shift+9', NAME]);

  // None: the action gets its keys back; Reset: the suggested ones again, and the file forgets it
  assert.deepEqual(await set(null), { ok: true });
  assert.deepEqual(await menuKeys(), { [ACTION_ITEM]: isMac ? 'Command+Shift+9' : 'Control+Shift+9', [PROBE_ITEM]: '' });
  assert.deepEqual(saved(), { [probe.id]: { probe: null } });
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsResetShortcut(id, 'probe'), probe.id);
  assert.equal((await menuKeys())[PROBE_ITEM], 'Alt+Shift+P');
  assert.deepEqual(saved(), {});
  assert.equal((await probeRow()).custom, false);

  // Kept across a restart
  await set('Ctrl+Alt+J');
  app = await app.restart({ args: LAUNCH_ARGS });
  home = (await app.state()).openOrder[0];
  await app.poll(async () => (await menuKeys())[PROBE_ITEM] === 'Control+Alt+J', { what: 'the saved keys in the menu after a restart' });
  await app.inTab(await extensionsPage(), (id) => (window as any).browserAPI.extensionsResetShortcut(id, 'probe'), probe.id);
});

test('Permissions: one taken away leaves the manifest and is refused, by the library’s APIs too; given back, the published manifest returns', async () => {
  const page = await extensionsPage();
  const setPermission = (permission: string, granted: boolean) =>
    app.inTab(page, (id, permission, granted) => (window as any).browserAPI.extensionsSetPermission(id, permission, granted)
      .then((list: any[]) => list.find((e) => e.id === id).revokedPermissions), probe.id, permission, granted);
  const setCookie = (name: string) => app.eval((ctx, name) => ctx.electron.session.defaultSession.cookies.set({ url: 'http://127.0.0.1/', name, value: '1' }), name);
  const published = readJson(path.join(probeDir(), 'manifest.sygn-original.json'));

  let t = await probedTab();
  assert.deepEqual([await ask(t, { cmd: 'storage' }), await ask(t, { cmd: 'cookies' })], [1, true]);
  assert.equal(await ask(t, { cmd: 'notifications' }), false, 'notifications, never asked for, are refused');
  await setCookie('e2e-a');
  await app.poll(async () => (await ask(t, { cmd: 'lastCookie' })) === 'e2e-a', { what: 'cookies.onChanged' });

  assert.deepEqual(await setPermission('cookies', false), ['cookies']);
  assert.deepEqual(readJson(path.join(probeDir(), 'manifest.json')).permissions, ['storage', 'contextMenus']);
  assert.deepEqual(readJson(path.join(probeDir(), 'manifest.sygn-original.json')), published);
  assert.deepEqual(readJson(path.join(profile, 'extension-permissions.json')), { [probe.id]: { revoked: ['cookies'] } });
  t = await probedTab('after-cookies');
  assert.equal(await ask(t, { cmd: 'cookies' }), false);
  await setCookie('e2e-b');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await ask(t, { cmd: 'lastCookie' }), 'e2e-a', 'no cookies.onChanged without the permission');

  assert.deepEqual(await setPermission('storage', false), ['cookies', 'storage']);
  t = await probedTab('after-storage');
  assert.match(String((await ask(t, { cmd: 'storage' }))?.error), /undefined/);

  await setPermission('cookies', true);
  assert.deepEqual(await setPermission('storage', true), []);
  // As published but for its Google script, kept off search results pages (next test)
  assert.deepEqual(readJson(path.join(probeDir(), 'manifest.json')).permissions, published.permissions);
  assert.deepEqual(readJson(path.join(profile, 'extension-permissions.json')), {});
  t = await probedTab('given-back');
  assert.deepEqual([await ask(t, { cmd: 'storage' }), await ask(t, { cmd: 'cookies' })], [1, true]);
  await setCookie('e2e-c');
  await app.poll(async () => (await ask(t, { cmd: 'lastCookie' })) === 'e2e-c', { what: 'cookies.onChanged again' });
});

test('Search results pages: closed to content scripts by default, allowed on the page', async () => {
  const page = await extensionsPage();
  const google = (p: string) => server.url(p).replace('127.0.0.1', 'www.google.com');
  server.route('/search', '<!doctype html><title>Results</title>');
  const state = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsInstalled().then((list: any[]) => list.find((e) => e.id === id).searchPages), probe.id);
  const scriptRan = async (url: string) => {
    const t = await app.openTab(url);
    await new Promise((r) => setTimeout(r, 500));
    return app.inTab(t, () => document.documentElement.dataset.e2eGoogle === 'ran');
  };
  const published = readJson(path.join(probeDir(), 'manifest.sygn-original.json'));

  assert.equal(await state(), 'closed');
  const scripts = readJson(path.join(probeDir(), 'manifest.json')).content_scripts;
  assert.equal(scripts[0].exclude_globs, undefined, 'a script on 127.0.0.1 never reaches one');
  assert.ok(scripts[1].exclude_globs.includes('*://www.google.*/search?*'));
  const other = await app.openTab(google('/p/about'));
  await app.poll(() => app.inTab(other, () => document.documentElement.dataset.e2eGoogle === 'ran'), { what: 'the Google script elsewhere on www.google.com' });
  assert.equal(await scriptRan(google('/search?q=sygn')), false);

  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetSearchPages(id, true), probe.id);
  assert.equal(await state(), 'allowed');
  assert.deepEqual(readJson(path.join(probeDir(), 'manifest.json')), published);
  assert.equal(fs.existsSync(path.join(probeDir(), 'manifest.sygn-original.json')), false);
  assert.deepEqual(readJson(path.join(profile, 'extension-permissions.json')), { [probe.id]: { searchPages: true } });
  await app.poll(() => scriptRan(google('/search?q=allowed')), { what: 'the Google script on a results page once allowed' });

  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetSearchPages(id, false), probe.id);
  assert.equal(await state(), 'closed');
  assert.equal(await scriptRan(google('/search?q=closed')), false);
});

/** The question of window 0 (promptToast.ts): its text while it shows, else null. */
const promptText = () => app.eval(async (ctx) => {
  const view = ctx.win(0).contentView.children.find((v: any) => v.webContents?.getURL().includes('setPrompt')) as any;
  if (!view) return null;
  return view.webContents.executeJavaScript(`document.getElementById('box').classList.contains('shown') ? document.getElementById('text').textContent : null`);
});
const answerPrompt = (choice: string) => app.eval((ctx, choice) => {
  const view = ctx.win(0).contentView.children.find((v: any) => v.webContents?.getURL().includes('setPrompt')) as any;
  return view.webContents.executeJavaScript(`document.querySelector('[data-choice="${choice}"]').click()`);
}, choice);

test('Ask: a page it wants asks; For a Day allows the site until the day ends, Not Now keeps it quiet there until quit', async () => {
  let page = await extensionsPage();
  const access = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsInstalled().then((list: any[]) => list.find((e) => e.id === id).siteAccess), probe.id);
  const google = (p: string) => server.url(p).replace('127.0.0.1', 'www.google.com');
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetSiteAccess(id, 'ask'), probe.id);
  assert.equal((await access()).mode, 'ask');
  assert.deepEqual(readJson(path.join(probeDir(), 'manifest.json')).host_permissions, []);

  // For a Day: the site until this time tomorrow, and the page loads again with the script
  const t = await app.openTab(server.url('/p/ask'));
  await app.poll(async () => (await promptText()) === `${NAME} wants to read and change 127.0.0.1`, { what: 'the question' });
  await answerPrompt('day');
  await app.poll(async () => (await access()).forADay.length === 1, { what: 'the day grant' });
  const [day] = (await access()).forADay;
  assert.equal(day.rule, '127.0.0.1');
  assert.ok(Math.abs(day.until - (Date.now() + 24 * 3600 * 1000)) < 60_000, `ends in a day: ${new Date(day.until)}`);
  await app.poll(() => app.inTab(t, () => document.documentElement.dataset.e2eControls === 'ran'), { what: 'the script after the page loaded again' });
  assert.equal((await access()).mode, 'ask', 'Ask stays');

  // Not Now: quiet on that site until quit
  await app.openTab(google('/p/ask'));
  await app.poll(async () => (await promptText()) === `${NAME} wants to read and change google.com`, { what: 'the question on google.com' });
  await answerPrompt('no');
  await app.poll(async () => (await promptText()) === null, { what: 'the question gone' });
  await app.openTab(google('/p/ask-again'));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await promptText(), null, 'no question again after Not Now');

  // The day ends: the grant goes and the extension loads again without the site
  await app.quit();
  const file = path.join(profile, 'extension-site-access.json');
  const saved = readJson(file);
  saved[probe.id].days['127.0.0.1'] = Date.now() + 5000;
  fs.writeFileSync(file, JSON.stringify(saved));
  app = await launch({ profile, args: LAUNCH_ARGS });
  home = (await app.state()).openOrder[0];
  assert.ok(readJson(path.join(probeDir(), 'manifest.json')).host_permissions.includes('http://127.0.0.1/*'), 'still allowed at the start');
  await app.poll(() => !readJson(path.join(probeDir(), 'manifest.json')).host_permissions.includes('http://127.0.0.1/*'), { what: 'the day grant ending', timeout: 15000 });
  assert.deepEqual(readJson(file)[probe.id], { sites: [], ask: true });

  page = await extensionsPage();
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetSiteAccess(id, 'all'), probe.id);
});

test('File URLs: off by default, allowed on the page; our own pages are out of reach either way', async () => {
  const page = await extensionsPage();
  const state = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsInstalled().then((list: any[]) => list.find((e) => e.id === id).fileAccess), probe.id);
  const setFileAccess = (allowed: boolean) => app.inTab(page, (id, allowed) => (window as any).browserAPI.extensionsSetFileAccess(id, allowed), probe.id, allowed);
  const fileScriptRan = (t: string) => app.inTab(t, () => document.documentElement.dataset.e2eFile === 'ran');
  const local = path.join(profile, 'local-page.html');
  fs.writeFileSync(local, '<!doctype html><title>Local</title>');
  const url = pathToFileURL(local).href;

  assert.equal(await state(), 'off');
  let t = await app.openTab(url);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await fileScriptRan(t), false);

  await setFileAccess(true);
  assert.equal(await state(), 'on');
  assert.deepEqual(readJson(path.join(profile, 'extension-permissions.json')), { [probe.id]: { fileAccess: true } });
  t = await app.openTab(url);
  await app.poll(() => fileScriptRan(t), { what: 'the file:// script once allowed' });

  // Our pages are sygn-app://, which no match pattern names (appPages.ts)
  const ours = await extensionsPage();
  assert.equal(await app.eval((ctx, id) => ctx.wc(id)!.getURL(), ours), 'sygn-app://app/index.html#/extensions');
  assert.match(await app.eval((ctx) => ctx.overlay().getURL()), /^sygn-app:\/\/app\/index\.html/);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await fileScriptRan(ours), false);
  assert.equal(await app.inOverlay(() => document.documentElement.dataset.e2eFile ?? null), null);

  await setFileAccess(false);
  assert.equal(await state(), 'off');
  t = await app.openTab(url);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await fileScriptRan(t), false);
});

/** Opens a private window with ⌘⇧N and waits for it; returns its index (windows go oldest first). */
async function newPrivateWindow(): Promise<number> {
  const before = await app.eval((ctx) => ctx.windows().length);
  await app.eval((ctx) => ctx.hotkey('window.newPrivate'));
  await app.waitFor((ctx, n) => !!ctx.windows()[n] && !ctx.overlay(n).isLoading() && ctx.activeId(n) !== null, { what: 'the private window' }, before);
  return before;
}

async function closeWindow(w: number) {
  const before = await app.eval((ctx) => ctx.windows().length);
  await app.eval((ctx, w) => ctx.win(w).close(), w);
  await app.waitFor((ctx, n) => ctx.windows().length === n, { what: 'the window closed' }, before - 1);
}

test('Private windows: off by default; allowed, a private window opened after runs a copy of its own, kept on disk until it closes', async () => {
  const page = await extensionsPage();
  const allowed = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsInstalled().then((list: any[]) => list.find((e) => e.id === id).privateWindows), probe.id);
  const setAllowed = (on: boolean) => app.inTab(page, (id, on) => (window as any).browserAPI.extensionsSetPrivateWindows(id, on), probe.id, on);
  const copyLoaded = (w: number) => app.eval((ctx, w, id) => !!ctx.mgr(w).privateSession.extensions.getExtension(id), w, probe.id);
  const storagePath = (w: number) => app.eval((ctx, w) => ctx.mgr(w).privateSession.getStoragePath() as string | null, w);
  const scriptRan = (w: number, t: string) => inTabOf(w, t, () => document.documentElement.dataset.e2eControls === 'ran');
  const overlayAsks = (w: number) => app.eval((ctx, w) => ctx.overlay(w).executeJavaScript(
    'Promise.all([window.browserAPI.extensionsPartition(), window.browserAPI.extensionsList().then((l) => l.map((e) => e.id))])', true), w);
  const stripIcons = (w: number) => app.eval((ctx, w) => ctx.win(w).webContents.executeJavaScript(
    "(() => { const el = document.getElementById('extension-icons'); return el.hidden ? null : el.children.length; })()", true), w);
  assert.equal(await allowed(), false);

  // Not allowed: a private window stays in memory, with no copy, no icons and nothing in the overlay
  // (Not getExtension: a session in memory answers with the default session's registry.)
  let w = await newPrivateWindow();
  assert.equal(await storagePath(w), null);
  let t = await app.openTab(server.url('/p/private-off'), w);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await scriptRan(w, t), false);
  assert.deepEqual(await overlayAsks(w), [null, []]);
  assert.equal(await stripIcons(w), null);

  // Allowed: that window stays as it is, the next one is on disk with a copy
  await setAllowed(true);
  assert.equal(await allowed(), true);
  assert.deepEqual(readJson(path.join(profile, 'extension-permissions.json')), { [probe.id]: { privateWindows: true } });
  assert.deepEqual(await overlayAsks(w), [null, []], 'a private window in memory gets no copy');
  await closeWindow(w);

  w = await newPrivateWindow();
  const dir = await storagePath(w);
  // (realpath: on macOS the temp folder is reached through a link, /var → /private/var)
  assert.ok(dir && dir.startsWith(path.join(fs.realpathSync(profile), 'Partitions', 'sygn-private-')), `on disk under Partitions: ${dir}`);
  await app.poll(() => copyLoaded(w), { what: 'the copy in the private session' });
  // The profile's copy keeps x = 1; the private copy has storage of its own, empty
  const normal = await probedTab('private-normal');
  assert.equal(await ask(normal, { cmd: 'storage' }), 1);
  t = await app.openTab(server.url('/p/private-on'), w);
  await app.poll(() => scriptRan(w, t), { what: 'the content script in the private tab' });
  assert.equal(await ask(t, { cmd: 'stored' }, w), null);
  assert.equal(await ask(t, { cmd: 'storage' }, w), 1);
  assert.equal(await ask(normal, { cmd: 'stored' }), 1);
  // The overlay and the strip of the private window show its copy
  const [partition, listed] = await overlayAsks(w);
  assert.match(partition, /^persist:sygn-private-\d+$/);
  assert.deepEqual(listed, [probe.id]);
  await app.poll(async () => (await stripIcons(w)) === 1, { what: 'the copy\'s icon in the private window\'s strip' });

  // Taken back: the copy leaves the open private window; given again, it comes back
  await setAllowed(false);
  await app.poll(async () => !(await copyLoaded(w)), { what: 'the copy unloaded' });
  await setAllowed(true);
  await app.poll(() => copyLoaded(w), { what: 'the copy loaded again' });

  // The last window of the session closes: its folder goes
  await closeWindow(w);
  await app.poll(() => !fs.existsSync(dir!), { what: 'the private session\'s folder deleted' });

  // What a crash would leave is deleted at the next start
  const left = path.join(profile, 'Partitions', 'sygn-private-7');
  fs.mkdirSync(left, { recursive: true });
  fs.writeFileSync(path.join(left, 'Cookies'), 'x');
  app = await app.restart({ args: LAUNCH_ARGS });
  home = (await app.state()).openOrder[0];
  assert.equal(fs.existsSync(left), false);

  const again = await extensionsPage();
  await app.inTab(again, (id) => (window as any).browserAPI.extensionsSetPrivateWindows(id, false), probe.id);
});
