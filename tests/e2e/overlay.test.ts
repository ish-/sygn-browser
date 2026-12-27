/**
 * The overlay: what commands open, the omnibar, find in page and reassigned hotkeys
 * (docs/architecture/overlay.md, commands.md, settings-and-search.md).
 */
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { html, TestServer } from './lib/server.ts';

let app: App;
let server: TestServer;
let home: string;

before(async () => {
  server = await new TestServer().start();
  server.route('/search', (req, res) => {
    const q = new URL(req.url!, 'http://x').searchParams.get('q') ?? '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html(`results for ${q}`));
  });
  server.route('/needles', html('needles', '<p>needle one</p><p>Needle two</p><p>needle three</p><p>haystack</p>'));
  // Typed text searches with an engine on the test server; no suggestions go out.
  app = await launch({
    settings: {
      searchEngines: [{ id: 'test', name: 'Test', keyword: 'tt', url: server.url('/search?q=%s') }],
      defaultSearchEngine: 'test',
      searchSuggestions: false,
    },
  });
  home = (await app.state()).openOrder[0];
});

after(async () => {
  await app?.quit();
  await server?.stop();
});

beforeEach(async () => {
  await app.eval((ctx, home) => {
    const m = ctx.mgr();
    m.hideUi();
    for (const id of [...m.openOrder]) if (id !== home) m.closeTab(id, true, false);
    m.switchToTab(home);
  }, home);
});

const mode = () => app.eval((ctx) => ctx.uiMode());
const overlayShown = () => app.eval((ctx) => ctx.win().contentView.children.includes(ctx.mgr().uiView));
/** Waits for the overlay's element `selector` to be in its DOM. */
const overlayHas = (selector: string) =>
  app.poll(() => app.inOverlay((s) => !!document.querySelector(s), selector), { what: `${selector} in the overlay` });

describe('commands open the overlay', () => {
  for (const [command, expected, selector] of [
    ['tab.new', 'omnibar', '.Omnibar'],
    ['page.openUrl', 'omnibar', '.Omnibar'],
    ['tab.switch', 'tab-switcher', '.TabSwitcher'],
    ['tab.search', 'tab-switcher', '.TabSwitcher'],
    ['view.commandPalette', 'tab-switcher', '.TabSwitcher'],
    ['page.find', 'find', '.FindBar'],
    ['view.history', 'history', null],
    ['view.extensions', 'extensions', null],
    ['view.taskManager', 'tasks', null],
  ] as const) {
    test(`${command} → ${expected}`, async () => {
      await app.openTab(server.url('/p/page'));
      await app.command(command);
      assert.equal(await mode(), expected);
      assert.equal(await overlayShown(), true, 'the overlay is on the window');
      if (selector) await overlayHas(selector);
      await app.inOverlay(() => (window as any).browserAPI.hideUi());
      await app.poll(async () => (await mode()) === 'hidden', { what: 'the overlay to hide' });
      assert.equal(await overlayShown(), false, 'hidden by taking the view off the window');
    });
  }

  test('Escape closes the omnibar and gives the keyboard back to the page', async () => {
    const t = await app.openTab(server.url('/p/page'));
    await app.command('tab.new');
    await overlayHas('.Omnibar__input');
    // Whether the page has the keyboard depends on the window being key, which a test window in
    // the background is not: record that the page was given it instead.
    await app.eval((ctx, t) => {
      const wc = ctx.wc(t)! as any;
      (globalThis as any).__e2eFocused = false;
      const focus = wc.focus;
      wc.focus = function (this: unknown) { (globalThis as any).__e2eFocused = true; return focus.apply(this); };
    }, t);
    await app.press('overlay', 'Escape');
    await app.poll(async () => (await mode()) === 'hidden', { what: 'the overlay to hide' });
    assert.equal(await app.eval(() => (globalThis as any).__e2eFocused), true, 'the page got the keyboard');
    await app.eval((ctx, t) => { delete (ctx.wc(t) as any).focus; }, t);
  });

  test('the title bar\'s New Tab, between Tabs and Pin Tab, is ⌘T; the URL turns the same omnibar into ⌘L', async () => {
    const url = server.url('/p/page');
    const t = await app.openTab(url);
    const inStrip = <T>(js: string) => app.eval((ctx, js) => ctx.win().webContents.executeJavaScript(js), js) as Promise<T>;
    const input = () => app.inOverlay(() => document.querySelector<HTMLInputElement>('.Omnibar__input')?.value);
    assert.deepEqual(await inStrip<string[]>("[...document.querySelectorAll('#tab-buttons .btn')].map((b) => b.id)"), ['tabs', 'new-tab', 'pin-tab']);

    await inStrip("document.getElementById('page').click()");
    await app.poll(async () => (await input()) === url, { what: 'the omnibar with the URL' });
    await inStrip("document.getElementById('new-tab').click()");
    await app.poll(async () => (await input()) === '', { what: 'the omnibar turned to a new tab' });
    await inStrip("document.getElementById('new-tab').click()");
    await app.poll(async () => (await mode()) === 'hidden', { what: 'a second click to close the omnibar' });

    await inStrip("document.getElementById('new-tab').click()");
    await overlayHas('.Omnibar__input');
    await app.type('overlay', server.url('/p/typed'));
    await app.press('overlay', 'Enter');
    const state = await app.poll(async () => { const s = await app.state(); return s.tabs.length === 3 && s; }, { what: 'the new tab' });
    assert.notEqual(state.activeTabId, t);
    assert.equal(await app.waitForLoad(state.activeTabId!), server.url('/p/typed'));
  });

  test('browser:// pages open as tabs', async () => {
    await app.command('view.settings');
    const s = await app.state();
    assert.equal(s.tabs.find((t) => t.id === s.activeTabId)!.url, 'browser://settings');
  });
});

describe('omnibar', () => {
  async function typeInOmnibar(command: 'tab.new' | 'page.openUrl', text: string) {
    await app.command(command);
    await overlayHas('.Omnibar__input');
    await app.poll(() => app.inOverlay(() => document.activeElement?.classList.contains('Omnibar__input')), { what: 'the omnibar input to have focus' });
    await app.type('overlay', text);
    await app.poll(async () => (await app.inOverlay(() => (document.querySelector('.Omnibar__input') as HTMLInputElement).value)) === text, { what: 'the typed text' });
    await app.press('overlay', 'Enter');
  }

  test('a typed URL opens in a new tab (⌘T)', async () => {
    const count = (await app.state()).tabs.length;
    await typeInOmnibar('tab.new', server.url('/p/typed'));
    const s = await app.waitFor((ctx, count) => ctx.state().tabs.length === count + 1 && ctx.state(), {}, count);
    assert.equal(await app.waitForLoad(s.activeTabId!), server.url('/p/typed'));
    assert.equal(await mode(), 'hidden');
  });

  test('a typed URL opens in the current tab (⌘L)', async () => {
    const t = await app.openTab(server.url('/p/before'));
    await typeInOmnibar('page.openUrl', server.url('/p/after'));
    await app.poll(async () => (await app.eval((ctx, t) => ctx.wc(t)?.getURL(), t)) === server.url('/p/after'), { what: 'the tab to navigate' });
    assert.equal((await app.state()).activeTabId, t);
  });

  test('browser:// pages: by name below the Search row, by address first, which Enter opens', async () => {
    /** The rows' titles and second lines, in order. */
    const rows = () => app.inOverlay(() => Array.from(document.querySelectorAll('.Omnibar__suggestion')).map((li) =>
      [li.querySelector('.Omnibar__suggestion-title')?.textContent ?? '', li.querySelector('.Omnibar__suggestion-url')?.textContent ?? '']));
    const typed = async (text: string) => {
      await app.inOverlay(() => {
        const input = document.querySelector<HTMLInputElement>('.Omnibar__input')!;
        input.value = '';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      });
      await app.type('overlay', text);
      await app.poll(async () => (await app.inOverlay(() => document.querySelector<HTMLInputElement>('.Omnibar__input')!.value)) === text, { what: 'the typed text' });
    };

    await app.command('tab.new');
    await overlayHas('.Omnibar__input');
    await typed('sett');
    await app.poll(async () => (await rows())[1]?.[0] === 'Settings', { what: 'Settings below the Search row' });
    assert.deepEqual((await rows()).slice(0, 2), [['Search "sett"', ''], ['Settings', 'browser://settings']]);

    await typed('browser://');
    await app.poll(async () => (await rows()).filter(([, url]) => url.startsWith('browser://')).length === 4, { what: 'every page' });
    assert.equal((await rows())[0][0], 'Search "browser://"');

    await typed('browser://do');
    await app.poll(async () => (await rows())[0]?.[0] === 'Downloads', { what: 'Downloads first' });
    await app.press('overlay', 'Enter');
    await app.poll(async () => {
      const s = await app.state();
      return s.tabs.find((t) => t.id === s.activeTabId)?.url === 'browser://downloads';
    }, { what: 'browser://downloads in front' });
  });

  test('text that is no address searches with the default engine', async () => {
    await typeInOmnibar('tab.new', 'hello world');
    const s = await app.waitFor((ctx) => {
      const url = ctx.activeWc()?.getURL() ?? '';
      return url.includes('/search') && ctx.state();
    }, { what: 'the search page' });
    const url = new URL(await app.waitForLoad(s.activeTabId!));
    assert.equal(url.searchParams.get('q'), 'hello world');
  });

  test('mailto: goes to the system\'s mail app; no tab opens or changes', async () => {
    // The app is stubbed: the test records what would have opened.
    await app.eval((ctx) => {
      const g = globalThis as any;
      g.__opened = [];
      g.__openExternal ??= ctx.electron.shell.openExternal;
      ctx.electron.shell.openExternal = async (url: string) => { g.__opened.push(url); };
    });
    try {
      const t = await app.openTab(server.url('/p/stays'));
      const before = await app.state();
      await typeInOmnibar('tab.new', 'mailto:someone@example.test?subject=hi');
      await app.waitFor(() => (globalThis as any).__opened.length > 0, { what: 'openExternal' });
      assert.deepEqual(await app.eval(() => (globalThis as any).__opened), ['mailto:someone@example.test?subject=hi']);
      assert.equal(await mode(), 'hidden');
      const after = await app.state();
      assert.deepEqual(after.openOrder, before.openOrder);
      assert.equal(after.activeTabId, t);
      assert.equal(await app.eval((ctx, t) => ctx.wc(t)?.getURL(), t), server.url('/p/stays'));
    } finally {
      await app.eval((ctx) => { ctx.electron.shell.openExternal = (globalThis as any).__openExternal; });
    }
  });

  test('about:blank opens in the current tab (⌘L)', async () => {
    const t = await app.openTab(server.url('/p/before'));
    await typeInOmnibar('page.openUrl', 'about:blank');
    await app.poll(async () => (await app.eval((ctx, t) => ctx.wc(t)?.getURL(), t)) === 'about:blank', { what: 'about:blank in the tab' });
  });

  test('a data: URL with spaces opens as a page', async () => {
    await typeInOmnibar('tab.new', 'data:text/html,<p id=x>hello world</p>');
    const s = await app.poll(async () => { const s = await app.state(); return s.tabs.length === 2 && s; }, { what: 'the new tab' });
    await app.waitForLoad(s.activeTabId!);
    assert.equal(await app.inTab(s.activeTabId!, () => document.getElementById('x')?.textContent), 'hello world');
  });

  test('an IPv6 address in brackets opens over http', async (t) => {
    const v6 = http.createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>over v6</title>'); });
    const listening = await new Promise<boolean>((resolve) => { v6.once('error', () => resolve(false)); v6.listen(0, '::1', () => resolve(true)); });
    if (!listening) return t.skip('no ::1 on this machine');
    try {
      const { port } = v6.address() as AddressInfo;
      await typeInOmnibar('tab.new', `[::1]:${port}/v6`);
      const s = await app.poll(async () => { const s = await app.state(); return s.tabs.length === 2 && s; }, { what: 'the new tab' });
      assert.equal(await app.waitForLoad(s.activeTabId!), `http://[::1]:${port}/v6`);
      assert.equal(await app.inTab(s.activeTabId!, () => document.title), 'over v6');
    } finally {
      v6.close();
    }
  });
});

describe('find in page', () => {
  const find = (query: string, opts = { regex: false, caseSensitive: false }) =>
    app.inOverlay((q, o) => (window as any).browserAPI.findQuery(q, o), query, opts);

  test('counts matches, case-insensitively by default, and steps through them', async () => {
    await app.openTab(server.url('/needles'));
    await app.command('page.find');
    const r = await find('needle');
    assert.equal(r.count, 3);
    assert.equal(r.active, 1);
    const next = await app.inOverlay(() => (window as any).browserAPI.findStep(1));
    assert.equal(next.active, 2);
    const back = await app.inOverlay(() => (window as any).browserAPI.findStep(-1));
    assert.equal(back.active, 1);
    // Back from the first match wraps to the last, and forward from there to the first.
    await app.inOverlay(() => (window as any).browserAPI.findStep(-1));
    assert.equal((await app.inOverlay(() => (window as any).browserAPI.findStep(1))).active, 1);
  });

  test('case-sensitive and regex queries', async () => {
    await app.openTab(server.url('/needles'));
    await app.command('page.find');
    assert.equal((await find('Needle', { regex: false, caseSensitive: true })).count, 1);
    assert.equal((await find('needle (one|three)', { regex: true, caseSensitive: false })).count, 2);
    const bad = await find('needle (', { regex: true, caseSensitive: false });
    assert.equal(bad.count, 0);
    assert.ok(bad.error, 'a regex that does not compile says why');
  });

  test('no match', async () => {
    await app.openTab(server.url('/needles'));
    await app.command('page.find');
    const r = await find('absent');
    assert.deepEqual([r.count, r.active], [0, 0]);
  });

  const filler = Array.from({ length: 60 }, (_, i) => `<p>filler ${i}</p>`).join('');
  const longBody = `${filler}<p id="a">needle one</p>${filler}<p id="b">needle two</p>${filler}<p id="c">needle three</p>${filler}`;
  const focusedBar = async () => {
    await app.hotkey('page.find');
    await app.poll(() => app.inOverlay(() => !!document.activeElement?.classList.contains('FindBar__input')), { what: 'the find bar to take the keyboard' });
    await app.inOverlay(() => document.querySelector<HTMLInputElement>('.FindBar__input')!.select());
  };
  /** The bar, empty, on a new tab at `path`. It keeps its query and searches for it as it opens: emptied on the tab before. */
  const openBar = async (path: string) => {
    await focusedBar();
    await app.press('overlay', 'Backspace');
    await app.poll(() => app.inOverlay(() => document.querySelector<HTMLInputElement>('.FindBar__input')!.value === ''), { what: 'the query to empty' });
    const t = await app.openTab(server.url(path));
    await focusedBar();
    return t;
  };
  /** Waits until the bar counts `count` and only the paragraph `id` is in view. */
  const waitForMatch = (t: string, count: string, id: string) => app.poll(async () => {
    const shown = await app.inOverlay(() => document.querySelector('.FindBar__count')?.textContent);
    const inView = await app.inTab(t, () => ['a', 'b', 'c'].filter((id) => {
      const r = document.getElementById(id)!.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    }).join());
    return shown === count && inView === id;
  }, { what: `match ${count} (${id}) in view` });

  // Each page scrolls in its own way, or replaces its text while the bar is open.
  for (const [name, page] of [
    ['a page', html('long', longBody)],
    ['a scroll container that scrolls smoothly', html('smooth',
      `<div style="height:100vh;overflow:auto;scroll-behavior:smooth">${longBody}</div>`, '<style>body{margin:0}</style>')],
    ['a page that keeps replacing its text', html('live',
      `<div id="root"></div><script>const h = ${JSON.stringify(longBody)}; const draw = () => { document.getElementById('root').innerHTML = h; }; draw(); setInterval(draw, 100);</script>`)],
  ] as const) {
    test(`typing goes to the first match, Enter to the next, ⇧Enter back: ${name}`, async () => {
      server.route('/find', page);
      const t = await openBar('/find');
      await app.type('overlay', 'need');
      await waitForMatch(t, '1/3', 'a');
      await app.press('overlay', 'Enter');
      await waitForMatch(t, '2/3', 'b');
      await app.press('overlay', 'Enter');
      await waitForMatch(t, '3/3', 'c');
      await app.press('overlay', 'Enter');
      await waitForMatch(t, '1/3', 'a');
      await app.press('overlay', 'Enter', ['shift']);
      await waitForMatch(t, '3/3', 'c');
      await app.inOverlay(() => document.querySelector<HTMLInputElement>('.FindBar__input')!.select());
      await app.type('overlay', 'needle two');
      await waitForMatch(t, '1/1', 'b');
    });
  }

  test('Enter searches again after a reload', async () => {
    server.route('/find', html('long', longBody));
    const t = await openBar('/find');
    await app.type('overlay', 'needle');
    await waitForMatch(t, '1/3', 'a');
    await app.eval((ctx, t) => new Promise<void>((resolve) => {
      ctx.wc(t)!.once('did-finish-load', () => resolve());
      ctx.wc(t)!.reload();
    }), t);
    assert.equal(await mode(), 'find', 'a reload leaves the bar open');
    await app.inTab(t, () => scrollTo(0, 0));
    await app.press('overlay', 'Enter');
    await waitForMatch(t, '1/3', 'a');
  });

  // Wheel events do not reach a test window: what is checked is that no view lies over the page there.
  test('the overlay covers only the bar, and all of the window again in the next dialog', async () => {
    await openBar('/needles');
    const layout = () => app.eval((ctx) => ({ ui: ctx.mgr().uiView.getBounds(), all: ctx.mgr().viewBounds() }));
    const { ui, all } = await layout();
    assert.deepEqual([ui.x + ui.width, ui.y], [all.x + all.width, all.y], 'in the top right corner');
    assert.ok(ui.width < 500 && ui.height < 130, `the bar's size, not ${ui.width}×${ui.height}`);
    const bar = await app.poll(() => app.inOverlay((width) => {
      if (innerWidth !== width) return null;
      const r = document.querySelector('.FindBar')!.getBoundingClientRect();
      return { left: r.left, top: r.top, right: innerWidth - r.right, bottom: innerHeight - r.bottom };
    }, ui.width), { what: 'the overlay to take its size' });
    assert.ok(Object.values(bar).every((gap) => gap >= 12), `the whole bar fits, with its shadow: ${JSON.stringify(bar)}`);
    await app.eval((ctx) => { const [w, h] = ctx.win().getSize(); ctx.win().setSize(w - 100, h - 50); });
    const small = await app.poll(async () => { const l = await layout(); return l.all.width < all.width && l; }, { what: 'the window to resize' });
    assert.deepEqual([small.ui.x + small.ui.width, small.ui.width, small.ui.height], [small.all.width, ui.width, ui.height]);
    await app.eval((ctx) => { const [w, h] = ctx.win().getSize(); ctx.win().setSize(w + 100, h + 50); });
    await app.hotkey('tab.new');
    const next = await layout();
    assert.deepEqual(next.ui, next.all);
  });

  test('Escape in the page closes the bar and leaves the page its focused field', async () => {
    server.route('/field', html('field', '<a href="/p/other">needle</a> <input id="f">'));
    const t = await openBar('/field');
    await app.type('overlay', 'needle');
    await app.poll(() => app.inOverlay(() => document.querySelector('.FindBar__count')?.textContent === '1/1'), { what: 'the match' });
    await app.click(t, '#f');
    assert.equal(await mode(), 'find', 'a click in the page leaves the bar open');
    await app.press(t, 'Escape');
    await app.poll(async () => (await mode()) === 'hidden', { what: 'the bar to close' });
    assert.equal(await app.inTab(t, () => document.activeElement?.id), 'f');
    assert.equal(await app.inTab(t, () => String(getSelection())), '');
  });

  test('the keyboard goes back to the page or the bar, whichever had it', async () => {
    const t = await openBar('/needles');
    // A test window is never key, so its pages get no focus event: sent by hand.
    const given = (had: 'page' | 'bar') => app.eval((ctx, t, had) => {
      const page = ctx.wc(t)! as any, bar = ctx.overlay() as any;
      (had === 'page' ? page : bar).emit('focus');
      let to = '';
      page.focus = () => { to = 'page'; };
      bar.focus = () => { to = 'bar'; };
      try { ctx.mgr().focusFront(); } finally { delete page.focus; delete bar.focus; }
      return to;
    }, t, had);
    assert.equal(await given('page'), 'page');
    assert.equal(await given('bar'), 'bar');
  });

  test('a link clicked in the page closes the bar as the page leaves', async () => {
    server.route('/link', html('link', '<a id="l" href="/p/next">needle</a>'));
    const t = await openBar('/link');
    await app.type('overlay', 'needle');
    await app.poll(() => app.inOverlay(() => document.querySelector('.FindBar__count')?.textContent === '1/1'), { what: 'the match' });
    await app.click(t, '#l');
    await app.poll(async () => (await mode()) === 'hidden', { what: 'the bar to close' });
    assert.equal(await app.waitForLoad(t), server.url('/p/next'));
  });
});

describe('reassigned hotkeys', () => {
  const set = (id: string, keys: string | null) => app.inOverlay((id, keys) => (window as any).browserAPI.keyBindingSet(id, keys), id, keys);
  const reset = (id?: string) => app.inOverlay((id) => (window as any).browserAPI.keyBindingReset(id), id);
  /** The accelerator of the application menu's item `label`. */
  const menuKeys = (label: string) => app.eval((ctx, label) => {
    const walk = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (item.label === label) return item;
        const found = item.submenu && walk(item.submenu.items);
        if (found) return found;
      }
    };
    const item = walk(ctx.electron.Menu.getApplicationMenu()!.items);
    return item ? item.accelerator ?? null : 'no such item';
  }, label);

  after(() => reset());

  test('new keys bind the menu item and are saved; reset puts the default back', async () => {
    assert.deepEqual(await set('view.history', 'F6'), { ok: true });
    assert.equal(await menuKeys('History'), 'F6');
    assert.equal(app.readProfileJson('keybindings.json')['view.history'], 'F6');
    await reset('view.history');
    assert.notEqual(await menuKeys('History'), 'F6');
    assert.equal(app.readProfileJson('keybindings.json')['view.history'], undefined);
  });

  test('keys another command has move over and say whose they were', async () => {
    const r = await set('view.history', 'CmdOrCtrl+T');
    assert.equal(r.ok, true);
    assert.equal(r.tookFrom, 'tab.new');
    assert.equal(await menuKeys('New Tab'), null);
    // Resetting New Tab takes its keys back.
    const back = await reset('tab.new');
    assert.equal(back.tookFrom, 'view.history');
    assert.equal(await menuKeys('New Tab'), 'CmdOrCtrl+T');
  });

  test('keys of the overlays and the Edit menu are refused, and so are keys without a modifier', async () => {
    const copy = await set('view.history', 'CmdOrCtrl+C');
    assert.equal(copy.ok, false);
    assert.equal(copy.error, 'reserved');
    assert.deepEqual(await set('view.history', 'K'), { ok: false, error: 'modifier' });
  });
});
