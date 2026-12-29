/**
 * Links to a new tab, window.open and background tabs (docs/architecture/tabs.md#openers-and-popups),
 * and the popup windows of window.open with a size (docs/architecture/popups.md).
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { html, TestServer } from './lib/server.ts';

let app: App;
let server: TestServer;
let home: string;

before(async () => {
  server = await new TestServer().start();
  server.route('/opener', html('opener', `
    <a id="blank" target="_blank" href="/p/child">new tab</a>
    <a id="link" href="/p/target">link</a>
    <button id="open" onclick="window.open('/popup')">a tab</button>
    <button id="sized" onclick="window.open('/popup', 'pop', 'width=400,height=300')">a popup window</button>
    <script>
      window.addEventListener('message', (e) => { document.title = 'got:' + e.data; });
    </script>`));
  server.route('/popup', html('popup', `
    <button id="close" onclick="window.close()">close</button>
    <a id="blank" target="_blank" href="/p/child">new tab</a>
    <button id="nested" onclick="window.open('/p/nested', 'nested', 'width=300,height=200')">its own popup</button>
    <script>window.opener && window.opener.postMessage('hello', '*');</script>`));
  // Opens its popup while it loads
  server.route('/eager', html('eager', '', `<script>window.open('/popup', 'pop', 'width=400,height=300')</script>`));
  // Leaves the page where it is, as a download does
  server.route('/nothing', (_req, res) => { res.writeHead(204); res.end(); });
  app = await launch();
  home = (await app.state()).openOrder[0];
});

after(async () => {
  await app?.quit();
  await server?.stop();
});

beforeEach(async () => {
  await app.eval((ctx, home) => {
    for (const w of ctx.windows().slice(1)) w.close();
    const m = ctx.mgr();
    m.hideUi();
    for (const id of [...m.openOrder]) if (id !== home) m.closeTab(id, true, false);
    m.switchToTab(home);
  }, home);
});

/** Waits until window 0 has `n` tabs and returns its state. */
const tabsCount = (n: number) => app.waitFor((ctx, n) => ctx.state().tabs.length === n && ctx.state(), { what: `${n} tabs` }, n);

describe('links to a new tab', () => {
  test('target=_blank opens a foreground tab right after the current one, the current one its opener', async () => {
    const opener = await app.openTab(server.url('/opener'));
    const other = await app.openTab(server.url('/p/other'));
    await app.eval((ctx, id) => ctx.mgr().switchToTab(id), opener);
    await app.click(opener, '#blank');
    const s = await tabsCount(4);
    const child = s.activeTabId!;
    assert.notEqual(child, opener);
    assert.deepEqual(s.openOrder, [home, opener, child, other]);
    assert.equal(s.tabs.find((t) => t.id === child)!.openerId, opener);
    assert.equal(await app.waitForLoad(child), server.url('/p/child'));
  });

  test('⌘-click opens a background tab after the current one and says so', async () => {
    const opener = await app.openTab(server.url('/opener'));
    await app.click(opener, '#link', { modifiers: ['meta'] });
    const s = await tabsCount(3);
    assert.equal(s.activeTabId, opener, 'the current tab stays in front');
    const bg = s.openOrder[2];
    assert.equal(s.switchHistory[1], bg, 'Ctrl+Tab goes to it next');
    assert.equal(s.tabs.find((t) => t.id === bg)!.openerId, opener);
    await app.waitForToast('Opened in a background tab');
    assert.equal(await app.waitForLoad(bg), server.url('/p/target'));
  });

  test('a middle click opens a background tab too', async () => {
    const opener = await app.openTab(server.url('/opener'));
    await app.click(opener, '#link', { button: 'middle' });
    const s = await tabsCount(3);
    assert.equal(s.activeTabId, opener);
  });
});

describe('window.open without a size', () => {
  test('is a tab that keeps window.opener: postMessage reaches the opener', async () => {
    const opener = await app.openTab(server.url('/opener'));
    await app.click(opener, '#open');
    const s = await tabsCount(3);
    const popup = s.activeTabId!;
    assert.notEqual(popup, opener);
    assert.equal(s.tabs.find((t) => t.id === popup)!.openerId, opener);
    await app.waitForLoad(popup);
    assert.equal(await app.inTab(popup, () => window.opener !== null), true);
    await app.poll(async () => (await app.inTab(opener, () => document.title)) === 'got:hello', { what: 'the message in the opener' });
  });

  test('its window.close() closes the tab and returns to the opener', async () => {
    const opener = await app.openTab(server.url('/opener'));
    await app.click(opener, '#open');
    const popup = (await tabsCount(3)).activeTabId!;
    await app.waitForLoad(popup);
    await app.click(popup, '#close');
    const s = await tabsCount(2);
    assert.equal(s.tabs.some((t) => t.id === popup), false);
    assert.equal(s.activeTabId, opener);
  });

  test('the tab stays when its opener reloads or closes', async () => {
    const opener = await app.openTab(server.url('/opener'));
    await app.click(opener, '#open');
    const popup = (await tabsCount(3)).activeTabId!;
    await app.waitForLoad(popup);
    await app.eval((ctx, id) => ctx.mgr().reloadTab(id), opener);
    await app.waitForLoad(opener);
    await app.eval((ctx, id) => ctx.mgr().closeTab(id), opener);
    const s = await tabsCount(2);
    assert.ok(s.tabs.some((t) => t.id === popup));
    assert.equal(await app.inTab(popup, () => document.title), 'popup');
  });
});

/** Tab sets of popup windows, shown or not: none may outlive its window. */
const popupSpaces = () => app.eval(() => (globalThis as any).__sygnE2E.spaces().filter((s: any) => s.isPopup).length);
const windowCount = () => app.eval((ctx) => ctx.windows().length);
async function popupsClosed(what: string) {
  await app.poll(async () => (await windowCount()) === 1, { what: `no popup window: ${what}` });
  assert.equal(await popupSpaces(), 0, `no tab set of a popup left: ${what}`);
}

/** Runs `fn` in the page of window `i`, with a user gesture. */
const inWindow = <T>(i: number, fn: () => T) =>
  app.eval((ctx, i, src) => ctx.inPage(ctx.activeWc(i)!, src as any), i, String(fn)) as Promise<Awaited<T>>;

/** The page of window `i` once it has loaded. */
const windowLoaded = (i: number, path: string) => app.waitFor((ctx, i, path) => {
  const wc = ctx.windows()[i] && ctx.activeWc(i);
  return !!wc && !wc.isLoading() && wc.getURL().endsWith(path);
}, { what: `window ${i} at ${path}` }, i, path);

/** Opens /opener in a tab and its popup window from there; the popup is window 1. */
async function openPopup(): Promise<string> {
  const opener = await app.openTab(server.url('/opener'));
  await app.click(opener, '#sized');
  await windowLoaded(1, '/popup');
  return opener;
}

/** The popup is still open once a close would have gone through. */
async function popupStays(what: string) {
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await windowCount(), 2, `the popup stays: ${what}`);
}

/**
 * Records what the app does to window `i`: 'show' and 'hide'. A test window is on no screen
 * (lib/background.cjs), so isVisible() says nothing.
 */
async function recordShown(i: number): Promise<() => Promise<string[]>> {
  const id = await app.eval((ctx, i) => {
    const w = ctx.win(i) as any;
    w.__calls = [];
    const { showInactive, hide } = w;
    w.showInactive = () => { w.__calls.push('show'); showInactive.call(w); };
    w.hide = () => { w.__calls.push('hide'); hide.call(w); };
    return w.id as number;
  }, i);
  return () => app.eval((ctx, id) => (ctx.electron.BrowserWindow.fromId(id) as any).__calls.splice(0) as string[], id);
}

describe('window.open with a size: a popup window', () => {
  test('a small window over the opener\'s, its page the size it asked for, with window.opener', async () => {
    const opener = await openPopup();
    assert.equal((await app.state()).openOrder.length, 2, 'no new tab');
    const seen = await app.eval((ctx) => {
      const w = ctx.win(1);
      return { over: w.getParentWindow()?.id === ctx.win(0).id, tabs: ctx.state(1).openOrder.length };
    });
    assert.deepEqual(seen, { over: true, tabs: 1 });
    assert.deepEqual(await inWindow(1, () => [innerWidth, innerHeight, window.opener !== null]), [400, 300, true]);
    await app.poll(async () => (await app.inTab(opener, () => document.title)) === 'got:hello', { what: 'the message in the opener' });
  });

  test('its strip shows the address, Back, Forward and Reload alone', async () => {
    await openPopup();
    const strip = () => app.eval((ctx) => ctx.win(1).webContents.executeJavaScript(`({
      url: document.getElementById('url').textContent,
      title: document.getElementById('title-text').textContent,
      buttons: [...document.querySelectorAll('.btn')].filter((b) => b.offsetWidth > 0).map((b) => b.id).filter((id) => !['minimize', 'maximize', 'close'].includes(id)),
    })`));
    await app.poll(async () => (await strip()).url === server.url('/popup'), { what: 'the address in the strip' });
    const { title, buttons } = await strip();
    assert.deepEqual({ title, buttons }, { title: '', buttons: ['back', 'forward', 'reload'] });
  });

  test('window.close(), Close Tab and the close button close it, and nothing of it is kept', async () => {
    await openPopup();
    await inWindow(1, () => { setTimeout(() => window.close()); });
    await popupsClosed('window.close()');

    await openPopup();
    await app.hotkey('tab.close', 1);
    await popupsClosed('Close Tab');

    await openPopup();
    await app.eval((ctx) => ctx.win(1).close());
    await popupsClosed('the close button');

    await app.command('tab.reopenClosed');
    const s = await app.state();
    assert.equal(s.tabs.some((t) => t.url.endsWith('/popup')), false, '⌘⇧T does not bring it back');
  });

  test('closes when the page that opened it goes: a reload, another address, a failed load, its tab closed', async () => {
    let opener = await openPopup();
    await app.command('page.reload');
    await popupsClosed('reload');
    await app.waitForLoad(opener);

    opener = await openPopup();
    await app.eval((ctx, id, url) => { void ctx.wc(id)!.loadURL(url); }, opener, server.url('/p/next'));
    await popupsClosed('another address');

    opener = await openPopup();
    await app.eval((ctx, id) => { ctx.wc(id)!.loadURL('http://127.0.0.1:1/').catch(() => {}); }, opener);
    await popupsClosed('an error page');

    opener = await openPopup();
    await app.eval((ctx, id) => ctx.mgr().closeTab(id), opener);
    await popupsClosed('its tab closed');
  });

  test('stays while the page that opened it does: pushState, a navigation that brings no page, what other tabs do', async () => {
    const other = await app.openTab(server.url('/p/other'));
    const opener = await openPopup();
    await app.inTab(opener, () => { history.pushState(null, '', '/opener?waiting'); });
    await popupStays('pushState');
    await app.inTab(opener, () => { location.href = '/nothing'; });
    await popupStays('a 204');
    await app.eval((ctx, id) => ctx.mgr().reloadTab(id), other);
    await popupStays('another tab reloads');
    await app.inTab(opener, () => { (window as any).open('', 'pop').location.href = '/p/second'; });
    await windowLoaded(1, '/p/second');
  });

  test('a page that opens it while it loads keeps it', async () => {
    await app.openTab(server.url('/eager'));
    await windowLoaded(1, '/popup');
    await popupStays('the page finished loading');
  });

  test('hides with its opener\'s tab, and under a panel of the overlay, and shows again', async () => {
    const other = await app.openTab(server.url('/p/other'));
    const opener = await openPopup();
    const calls = await recordShown(1);
    await app.eval((ctx, id) => ctx.mgr().switchToTab(id), other);
    assert.deepEqual(await calls(), ['hide'], 'another tab in front');
    await app.eval((ctx, id) => ctx.mgr().switchToTab(id), opener);
    assert.deepEqual(await calls(), ['show'], 'its opener back');
    await app.eval((ctx) => ctx.hotkey('tab.switch'));
    assert.deepEqual(await calls(), ['hide'], 'the tab switcher');
    await app.eval((ctx) => ctx.mgr().hideUi());
    assert.deepEqual(await calls(), ['show'], 'the switcher closed');
    await app.eval((ctx) => ctx.hotkey('page.find'));
    assert.deepEqual(await calls(), [], 'the find bar leaves it');
    assert.equal(await windowCount(), 2);
  });

  test('goes with its opener\'s tab to another window, and with its space', async () => {
    const opener = await openPopup();
    await app.command('tab.moveToNewWindow');
    await app.waitFor((ctx, id) => ctx.windows().length === 3 && ctx.windows().some((w, i) => ctx.activeId(i) === id && ctx.win(1).getParentWindow()?.id === w.id && i === 2), { what: 'the popup over the new window' }, opener);
    await app.eval((ctx) => ctx.win(2).close());
    await popupsClosed('the window of its opener');

    await openPopup();
    const calls = await recordShown(1);
    await app.command('space.new');
    assert.deepEqual(await calls(), ['hide'], 'another space');
    await app.command('space.select1');
    assert.deepEqual(await calls(), ['show'], 'its space back');
  });

  test('of a space its window switched away from, it outlives that window and shows in the next one', async () => {
    const opener = await openPopup();
    await app.command('space.new');
    await app.hotkey('window.new');
    await app.waitFor((ctx) => !!ctx.windows()[2] && !ctx.overlay(2).isLoading() && ctx.activeId(2) !== null, { what: 'another window' });
    const calls = await recordShown(1);
    await app.eval((ctx) => ctx.win(0).close());
    await app.poll(async () => (await windowCount()) === 2, { what: 'the first window closed' });
    // The popup is window 0 now, the window left window 1.
    await app.eval((ctx, opener) => {
      const space = (globalThis as any).__sygnE2E.spaces().find((s: any) => s.hasTab(opener));
      return ctx.overlay(1).executeJavaScript(`window.browserAPI.spacesShow(${JSON.stringify(space.space.id)})`);
    }, opener);
    await app.waitFor((ctx, opener) => ctx.activeId(1) === opener && ctx.win(0).getParentWindow()?.id === ctx.win(1).id, { what: 'the popup over that window' }, opener);
    assert.deepEqual(await calls(), ['show']);
    await app.eval((ctx) => ctx.win(0).close());
    await popupsClosed('closed by itself');
    home = (await app.state()).openOrder[0];
  });

  test('a link to a new tab in it opens a tab of its opener\'s window; its own popup is a window over it', async () => {
    const opener = await openPopup();
    const popupTab = (await app.state(1)).activeTabId!;
    await app.eval((ctx) => { void ctx.inPage(ctx.activeWc(1)!, () => { (document.querySelector('#nested') as HTMLElement).click(); }); });
    await windowLoaded(2, '/p/nested');
    assert.equal(await app.eval((ctx) => ctx.win(2).getParentWindow()?.id === ctx.win(1).id), true);
    const calls = await recordShown(2);

    await app.eval((ctx) => { void ctx.inPage(ctx.activeWc(1)!, () => { (document.querySelector('#blank') as HTMLElement).click(); }); });
    const s = await tabsCount(3);
    assert.equal(s.tabs.find((t) => t.id === s.activeTabId)!.openerId, opener, 'back returns to the page that opened the popup');
    assert.deepEqual((await app.state(1)).openOrder, [popupTab]);
    assert.deepEqual(await calls(), ['hide'], 'the popup\'s popup hides with it');

    await app.eval((ctx) => ctx.win(1).close());
    await popupsClosed('a popup takes its own along');
  });

  test('commands about tabs run in the opener\'s window, those about the page in the popup', async () => {
    const opener = await openPopup();
    await app.hotkey('page.openUrl', 1);
    await app.waitForToast('Not in a popup window', 1);
    assert.equal(await app.eval((ctx) => ctx.uiMode(0)), 'hidden');
    await app.hotkey('tab.togglePin', 1);
    assert.equal((await app.state()).tabs.find((t) => t.id === opener)!.pinned, undefined, 'the opener is not pinned');
    await app.hotkey('page.find', 1);
    assert.deepEqual(await app.eval((ctx) => [ctx.uiMode(0), ctx.uiMode(1)]), ['hidden', 'find']);
    await app.hotkey('tab.new', 1);
    assert.equal(await app.eval((ctx) => ctx.uiMode(0)), 'omnibar');
  });

  test('is not saved in the session', async () => {
    await openPopup();
    await app.poll(() => {
      const session = app.readProfileJson('session.json');
      return session?.spaces?.some((s: any) => s.tabs.some((t: any) => t.url.endsWith('/opener')));
    }, { what: 'the session saved with the opener' });
    const session = app.readProfileJson('session.json');
    assert.equal(session.windows.length, 1);
    assert.equal(JSON.stringify(session).includes('/popup"'), false);
  });

  test('from a private window it runs in that window\'s session', async () => {
    await app.eval((ctx) => ctx.hotkey('window.newPrivate'));
    await app.waitFor((ctx) => !!ctx.windows()[1] && !ctx.overlay(1).isLoading() && ctx.activeId(1) !== null, { what: 'the private window' });
    const id = await app.openTab(server.url('/opener'), 1);
    await app.eval((ctx, id) => { void ctx.inPage(ctx.wc(id, 1)!, () => { (document.querySelector('#sized') as HTMLElement).click(); }); }, id);
    await windowLoaded(2, '/popup');
    assert.deepEqual(await app.eval((ctx) => [ctx.activeWc(2)!.session === ctx.activeWc(1)!.session, ctx.activeWc(2)!.session === ctx.electron.session.defaultSession]), [true, false]);
    await app.eval((ctx) => ctx.win(1).close());
    await popupsClosed('the private window closed');
  });
});
