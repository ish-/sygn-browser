/**
 * When an extension's popup closes by itself (docs/EXTENSIONS.md, Popups): the page it was opened
 * over navigates or reloads, or another tab or space comes in front. Two probe extensions with a
 * popup: one that asks for no site, and one for every site, whose click makes the page load again
 * before its popup opens.
 */
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { html, TestServer } from './lib/server.ts';

/** Puts an extension with a popup into the profile, as an installed one (with a key); returns its id. */
function writeProbe(profile: string, name: string, manifest: Record<string, unknown> = {}): string {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const hex = crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex');
  const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const dir = path.join(profile, 'Extensions', id, '1.0_0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name, version: '1.0', key: der.toString('base64'), action: { default_popup: 'popup.html' }, ...manifest,
  }));
  fs.writeFileSync(path.join(dir, 'popup.html'), '<!DOCTYPE html><title>popup</title><body style="width:200px;height:100px">popup');
  return id;
}

let app: App;
let server: TestServer;
let profile: string;
let probe: string;
let everySite: string;
let home: string;

before(async () => {
  server = await new TestServer().start();
  // A page that listens for beforeunload: its reload starts only once its renderer has answered.
  server.route('/asks', html('asks', '', `<script>addEventListener('beforeunload', () => {})</script>`));
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sygn-e2e-extpopup-'));
  probe = writeProbe(profile, 'E2E Popup');
  everySite = writeProbe(profile, 'E2E Every Site', { host_permissions: ['<all_urls>'] });
  app = await launch({ profile, settings: { showWindowControls: true } });
  await app.poll(() => app.eval((ctx) => ctx.win().webContents.executeJavaScript(`document.querySelectorAll('#extension-icons img').length`)).then((n) => n === 2), { what: 'both icons in the strip' });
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
    for (const w of ctx.electron.BrowserWindow.getAllWindows()) if (!ctx.managers.has(w.id)) w.close();
  }, home);
  await popupsClosed('before the test');
});

const popupCount = () => app.eval((ctx) => ctx.electron.BrowserWindow.getAllWindows().filter((w) => !ctx.managers.has(w.id)).length);
const popupsClosed = (what: string) => app.poll(async () => (await popupCount()) === 0, { what: `no popup: ${what}` });

/** The popup is still there once a close would have gone through. */
async function popupStays(what: string) {
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await popupCount(), 1, `the popup stays: ${what}`);
}

/** Clicks the extension's icon in the strip and waits for its popup's page. */
async function openPopup(id = probe) {
  await app.eval((ctx, id) => ctx.win().webContents.executeJavaScript(`document.querySelector('#extension-icons img[src*="${id}"]').parentElement.click()`), id);
  await app.waitFor((ctx, id) => ctx.electron.BrowserWindow.getAllWindows().some((w) => {
    const page = ctx.managers.has(w.id) ? undefined : (w.contentView.children[0] as any)?.webContents as Electron.WebContents | undefined;
    return !!page && !page.isLoading() && page.getURL().startsWith(`chrome-extension://${id}/`);
  }), { what: 'the popup' }, id);
}

test('a reload, another address, back and forward close the popup', async () => {
  const t = await app.openTab(server.url('/p/one'));

  await openPopup();
  await app.command('page.reload');
  await popupsClosed('reload');
  await app.waitForLoad(t);

  await openPopup();
  await app.eval((ctx, t, url) => { void ctx.wc(t)!.loadURL(url); }, t, server.url('/p/two'));
  await popupsClosed('another address');
  await app.waitForLoad(t);

  await openPopup();
  await app.eval((ctx) => { ctx.mgr().goBack(); });
  await popupsClosed('back');
  await app.waitForLoad(t);

  await openPopup();
  await app.eval((ctx) => { ctx.mgr().goForward(); });
  await popupsClosed('forward');
});

test('a page the site opens itself closes the popup; a rewritten address and a fragment do not', async () => {
  const t = await app.openTab(server.url('/p/app'));
  const go = async (method: 'pushState' | 'replaceState', url: string) => {
    await app.inTab(t, (method, url) => { history[method](null, '', url); }, method, url);
    await app.waitFor((ctx, t, url) => ctx.tab(t)!.url.endsWith(url), { what: `the tab at ${url}` }, t, url);
  };

  await openPopup();
  await go('replaceState', '/p/app?scrolled=1');
  await go('pushState', '/p/app?scrolled=1#part');
  await popupStays('replaceState and a fragment');
  await go('pushState', '/p/app?page=2');
  await popupsClosed('pushState');

  await openPopup();
  await app.inTab(t, () => { history.back(); });
  await popupsClosed('back within the page');

  // Chromium keeps 50 entries: from then on the current one stays the last.
  await app.inTab(t, async () => { for (let i = 0; i < 55; i++) { history.pushState(null, '', `/p/app?n=${i}`); await new Promise((r) => setTimeout(r, 10)); } });
  await app.waitFor((ctx, t) => ctx.tab(t)!.url.endsWith('?n=54'), { what: 'a full history' }, t);
  const { entries, currentIndex } = await app.eval((ctx, t) => ctx.tab(t)!.navHistory, t);
  assert.equal(currentIndex, entries.length - 1);
  await openPopup();
  await go('replaceState', '/p/app?scrolled=2');
  await popupStays('replaceState in a full history');
  await go('pushState', '/p/app?n=55');
  assert.equal((await app.eval((ctx, t) => ctx.tab(t)!.navHistory.currentIndex, t)), currentIndex, 'the history was full');
  await popupsClosed('pushState in a full history');
});

test('another tab or space in front closes the popup; what a background tab does, does not', async () => {
  const a = await app.openTab(server.url('/p/a'));
  const b = await app.openTab(server.url('/p/b'));

  await openPopup();
  await app.eval((ctx, a) => ctx.mgr().reloadTab(a), a);
  await app.eval((ctx, url) => { ctx.mgr().openTabInBackground(url); }, server.url('/p/background'));
  await popupStays('a background tab reloads, another opens');
  await app.eval((ctx, a) => ctx.mgr().switchToTab(a), a);
  await popupsClosed('another tab');

  await app.eval((ctx, b) => ctx.mgr().switchToTab(b), b);
  await openPopup();
  await app.eval((ctx, b) => ctx.mgr().closeTab(b), b);
  await popupsClosed('its tab closed');

  await openPopup();
  await app.command('space.new');
  await popupsClosed('another space');
  await app.command('space.select1');
  await app.waitFor((ctx, home) => ctx.mgr().tabs.has(home), { what: 'the first space back' }, home);
});

for (const page of ['/p/plain', '/asks']) {
  test(`the reload a click makes for site access leaves the popup it opens (${page})`, async () => {
    const other = page === '/asks';
    const t = await app.openTab(other ? server.otherOrigin(page) : server.url(page));
    await app.inTab(t, () => { (window as any).before = true; });
    await openPopup(everySite);
    await app.poll(() => app.inTab(t, () => (window as any).before === undefined && document.readyState === 'complete'), { what: 'the page loaded again' });
    await popupStays('the page loaded again for the click');
    await app.command('page.reload');
    await popupsClosed('reload');
  });
}
