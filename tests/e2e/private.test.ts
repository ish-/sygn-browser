/**
 * Private windows (⌘⇧N, src/main/privateBrowsing.ts, docs/architecture/private-windows.md): each
 * one's pages run in a session of its own kept in memory, and nothing of them reaches the profile.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { html, TestServer } from './lib/server.ts';

let server: TestServer;
const running = new Set<App>();

/** In the private page's cookie, storage and address: no file of the profile may hold it after quit. */
const MARK = 'sygnprivatemark';
/** The same in a window of the profile: the files must hold it, or the search for MARK proves nothing. */
const CONTROL = 'sygnprofilemark';

before(async () => {
  server = await new TestServer().start();
  server.route('/page', html('page'));
  server.route(`/p/${MARK}`, html(MARK));
});

after(async () => {
  for (const app of running) await app.kill();
  await server?.stop();
});

async function start(): Promise<App> {
  const app = await launch();
  running.add(app);
  return app;
}

/** Opens a private window with ⌘⇧N and waits for it; returns its index (windows go oldest first). */
async function newPrivateWindow(app: App): Promise<number> {
  const before = await app.eval((ctx) => ctx.windows().length);
  await app.eval((ctx) => ctx.hotkey('window.newPrivate'));
  await app.waitFor((ctx, n) => !!ctx.windows()[n] && !ctx.overlay(n).isLoading() && ctx.activeId(n) !== null, { what: 'the private window' }, before);
  return before;
}

/** The index of the window that holds tab `id` now (indices shift as windows close). */
function windowOf(app: App, id: string): Promise<number> {
  return app.eval((ctx, id) => ctx.windows().findIndex((_w, i) => ctx.state(i).tabs.some((t) => t.id === id)), id);
}

/** Runs `fn` in the page of tab `id` of window `i`, with a user gesture. */
function inTab<T>(app: App, i: number, id: string, fn: () => T): Promise<Awaited<T>> {
  return app.eval((ctx, i, id, src) => ctx.inPage(ctx.wc(id, i)!, src as any), i, id, String(fn)) as Promise<Awaited<T>>;
}

/** Every file under `dir` whose bytes contain `text`. */
function filesContaining(dir: string, text: string): string[] {
  const needle = Buffer.from(text);
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => {
      try {
        return fs.readFileSync(file).includes(needle);
      } catch {
        return false;
      }
    });
}

describe('a private window', () => {
  test('runs its pages in a session in memory, apart from the profile, and keeps nothing of them', async () => {
    const app = await start();
    const normal = await app.openTab(server.url('/page'));
    await inTab(app, 0, normal, () => { document.cookie = 'sygnprofilemark=1; max-age=99999'; localStorage.setItem('k', 'profile'); localStorage.setItem('c', 'sygnprofilemark'); });

    const w = await newPrivateWindow(app);
    assert.equal(await app.eval((ctx, w) => ctx.mgr(w).isPrivate, w), true);
    const priv = await app.openTab(server.url(`/p/${MARK}`), w);
    const session = await app.eval((ctx, w, priv) => {
      const ses = ctx.wc(priv, w)!.session;
      (globalThis as any).__privateSession = ses;
      return { persistent: ses.isPersistent(), isDefault: ses === ctx.electron.session.defaultSession };
    }, w, priv);
    assert.deepEqual(session, { persistent: false, isDefault: false });

    // Apart from the profile's cookies and storage, both ways
    const seen = await inTab(app, w, priv, () => ({ cookie: document.cookie, stored: localStorage.getItem('k') }));
    assert.deepEqual(seen, { cookie: '', stored: null });
    await inTab(app, w, priv, () => { document.cookie = 'sygnprivatemark=1; max-age=99999'; localStorage.setItem('k', 'sygnprivatemark'); });
    assert.equal(await inTab(app, 0, normal, () => localStorage.getItem('k')), 'profile');
    const profileCookies = await app.eval(async (ctx) => (await ctx.electron.session.defaultSession.cookies.get({})).map((c) => c.name));
    assert.ok(!profileCookies.includes(MARK), `profile cookies: ${profileCookies}`);

    // No history; no place in the session, nor in the tab switcher's row of another window
    assert.equal(await app.eval((ctx, url) => ctx.historyManager.lastVisit(url) ?? null, server.url(`/p/${MARK}`)), null);
    assert.ok(await app.eval((ctx, url) => !!ctx.historyManager.lastVisit(url), server.url('/page')), 'the profile\'s visit is in the history');
    const rows = await app.eval((ctx, w) => Promise.all([0, w].map((i) => ctx.overlay(i).executeJavaScript('window.browserAPI.spacesList()'))), w);
    assert.ok(rows[0].every((r: any) => !r.private), 'the other window\'s row leaves it out');
    assert.deepEqual(rows[1].map((r: any) => [r.private, r.current]), [[true, true]], 'its own row has itself alone');
    const others = await app.eval((ctx) => ctx.overlay(0).executeJavaScript('window.browserAPI.spacesTabs()'));
    assert.ok(others.every((t: any) => !t.url.includes(MARK)), '⌘P of another window does not find its tabs');

    // ⌘⇧T: its own closed tabs, in memory
    await app.eval((ctx, w, priv) => ctx.mgr(w).closeTab(priv), w, priv);
    assert.equal(await app.eval((ctx) => ctx.mgr(0).reopenClosedTab()), false, 'not on the profile\'s stack');
    assert.equal(await app.eval((ctx, w) => ctx.mgr(w).reopenClosedTab(), w), true);
    const back = await app.waitFor((ctx, w, url) => ctx.state(w).tabs.find((t) => t.url === url)?.id, {}, w, server.url(`/p/${MARK}`));
    await app.waitForLoad(back, w);
    assert.equal(await inTab(app, w, back, () => localStorage.getItem('k')), MARK, 'the private session still holds its storage');

    // A change in the normal window saves the session: the private window is not in it
    await app.openTab(server.url('/p/later'));
    const saved = await app.poll(() => {
      const text = fs.readFileSync(path.join(app.profile, 'session.json'), 'utf8');
      return text.includes('/p/later') && text;
    }, { what: 'session.json with the later tab', timeout: 5000 });
    assert.ok(!saved.includes(MARK), 'session.json');
    assert.equal(app.readProfileJson('session.json').windows.length, 1);

    // A second private window: a session of its own, apart from the first's, and its own closed tabs
    const w2 = await newPrivateWindow(app);
    const other = await app.openTab(server.url('/page'), w2);
    assert.equal(await app.eval((ctx, w2, other) => ctx.wc(other, w2)!.session === (globalThis as any).__privateSession, w2, other), false);
    assert.deepEqual(await inTab(app, w2, other, () => ({ cookie: document.cookie, stored: localStorage.getItem('k') })), { cookie: '', stored: null });
    await inTab(app, w2, other, () => { document.cookie = 'second=1; max-age=99999'; });
    assert.ok(!(await inTab(app, w, back, () => document.cookie)).includes('second'), 'the first does not see the second\'s cookie');
    await app.eval((ctx, w, back) => ctx.mgr(w).closeTab(back), w, back);
    assert.equal(await app.eval((ctx, w2) => ctx.mgr(w2).reopenClosedTab(), w2), false, 'not on the first\'s stack');

    // The first closes: its space goes, and its session's data; the second keeps its own
    await app.eval((ctx, w) => ctx.win(w).close(), w);
    await app.waitFor((ctx) => ctx.windows().length === 2);
    assert.equal(await app.eval(() => (globalThis as any).__sygnE2E.spaces().filter((s: any) => s.isPrivate).length), 1, 'its space went');
    await app.waitFor(async () => (await (globalThis as any).__privateSession.cookies.get({})).length === 0, { what: 'the private session cleared' });
    assert.equal(await inTab(app, await windowOf(app, other), other, () => document.cookie), 'second=1');
    // The next private window has a new session, empty
    const w3 = await newPrivateWindow(app);
    const again = await app.openTab(server.url('/page'), w3);
    assert.equal(await app.eval((ctx, w3, again) => ctx.wc(again, w3)!.session === (globalThis as any).__privateSession, w3, again), false);
    assert.deepEqual(await inTab(app, w3, again, () => ({ cookie: document.cookie, stored: localStorage.getItem('k') })), { cookie: '', stored: null });

    // Nothing of the private pages in any file of the profile once the app has quit
    app.keepProfile = true;
    running.delete(app);
    await app.quit();
    try {
      assert.ok(filesContaining(app.profile, CONTROL).length > 0, 'the profile\'s own page left its cookie and storage');
      assert.deepEqual(filesContaining(app.profile, MARK).map((f) => path.relative(app.profile, f)), []);
    } finally {
      fs.rmSync(app.profile, { recursive: true, force: true });
    }
  });

  test('shows no other space, its tabs move only between the windows of its session, and agents get none', async () => {
    const app = await start();
    const normal = await app.openTab(server.url('/page'));
    const w = await newPrivateWindow(app);
    const priv = await app.openTab(server.url('/p/private'), w);

    // ⌃1 would bring the window of space 1 to the front (not checked: a test window never is key)
    await app.eval((ctx, w) => ctx.hotkey('space.new', w), w);
    await app.waitForToast('A private window shows no other space', w);
    assert.equal(await app.eval(() => (globalThis as any).__sygnE2E.spaces().length), 2, 'New Space made none');
    assert.equal(await app.eval((ctx, w) => ctx.mgr(w).isPrivate, w), true, 'still its own space');

    assert.equal(await app.eval((ctx, w, priv) => ctx.mgr(w).moveTabTo(ctx.mgr(0), priv), w, priv), false);
    assert.equal(await app.eval((ctx, w, normal) => ctx.mgr(0).moveTabTo(ctx.mgr(w), normal), w, normal), false);
    // Nor to another private window: that one has another session
    const w2 = await newPrivateWindow(app);
    assert.equal(await app.eval((ctx, w, w2, priv) => ctx.mgr(w).moveTabTo(ctx.mgr(w2), priv), w, w2, priv), false);

    // Move to New Window: a private window of the same session, the page with it
    await inTab(app, w, priv, () => { document.cookie = 'kept=1'; });
    await app.eval((ctx, w) => ctx.hotkey('tab.moveToNewWindow', w), w);
    await app.waitFor((ctx) => ctx.windows().length === 4, { what: 'the new window' });
    const i = await windowOf(app, priv);
    const moved = await app.eval((ctx, i, w, priv) => ({
      private: ctx.mgr(i).isPrivate,
      sameSession: ctx.mgr(i).privateSession === ctx.mgr(w).privateSession && ctx.wc(priv, i)!.session === ctx.mgr(w).privateSession,
    }), i, w, priv);
    assert.deepEqual(moved, { private: true, sameSession: true });
    // and back: that window closes, the session lasts while a window of it is open
    assert.equal(await app.eval((ctx, i, w, priv) => ctx.mgr(i).moveTabTo(ctx.mgr(w), priv), i, w, priv), true);
    await app.waitFor((ctx) => ctx.windows().length === 3, { what: 'the emptied window to close' });
    assert.equal(await inTab(app, w, priv, () => document.cookie), 'kept=1');

    await app.eval((ctx, w) => ctx.hotkey('agent.shareTab', w), w);
    await app.waitForToast('not shared with agents', w);

    // The title bar says it, and shows no extension icons
    const strip = await app.waitFor((ctx, w) => ctx.win(w).webContents.executeJavaScript(`(() => {
      const badge = document.getElementById('private');
      return badge && !badge.hidden && { extensions: !document.getElementById('extension-icons').hidden };
    })()`), { what: 'the Private badge' }, w);
    assert.deepEqual(strip, { extensions: false });
    const normalStrip = await app.eval((ctx) => ctx.win(0).webContents.executeJavaScript(`document.getElementById('private').hidden`));
    assert.equal(normalStrip, true, 'not in the other window');
    running.delete(app);
    await app.quit();
  });

  test('asks for permissions without remembering, and inherits blocks only', async () => {
    const app = await start();
    const site = server.url('').replace(/\/$/, '');
    // Allowed in the profile: a private window asks again
    await app.inOverlay((site) => (window as any).browserAPI.permissionsSet(site, 'notifications', 'allow'), site);
    await app.poll(() => app.readProfileJson('site-permissions.json')?.[site]?.notifications === 'allow', { what: 'the decision saved' });
    const w = await newPrivateWindow(app);
    const priv = await app.openTab(server.url('/page'), w);
    await app.stubDialogs([{ response: 1 }]);
    assert.equal(await inTab(app, w, priv, () => Notification.requestPermission()), 'denied');
    const dialogs = await app.dialogs();
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].checkboxLabel, undefined, 'no "Remember"');
    assert.equal(await inTab(app, w, priv, () => Notification.requestPermission()), 'denied', 'decided for the private session');
    assert.equal((await app.dialogs()).length, 1);
    assert.equal(app.readProfileJson('site-permissions.json')?.[site]?.notifications, 'allow', 'the profile\'s decision stays');

    // Blocked in the profile: blocked in a private window, unasked
    await app.inOverlay((site) => (window as any).browserAPI.permissionsSet(site, 'geolocation', 'block'), site);
    await app.poll(() => app.readProfileJson('site-permissions.json')?.[site]?.geolocation === 'block', { what: 'the block saved' });
    const geo = await inTab(app, w, priv, () => new Promise((resolve) => navigator.geolocation.getCurrentPosition(
      () => resolve('granted'), (e) => resolve(e.code === e.PERMISSION_DENIED ? 'denied' : 'granted'))));
    assert.equal(geo, 'denied');
    assert.equal((await app.dialogs()).length, 1, 'not asked');
    running.delete(app);
    await app.quit();
  });
});
