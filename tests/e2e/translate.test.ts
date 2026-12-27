/**
 * Translate Page (docs/architecture/translate.md) against a translator of the test's own on the
 * test server, which answers as Google's endpoint does: each text piece in capitals, its tags
 * where they were, except for the answers in SPECIAL (moved tags, lost tags), and Russian text
 * as already Russian. The page keeps its own text nodes and elements; the original comes back.
 * The page's right-click menu is kept instead of shown, as in mediamenu.test.ts.
 */
import assert from 'node:assert/strict';
import type * as http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { launch, sleep, type App } from './lib/app.ts';
import { html, TestServer } from './lib/server.ts';

let app: App;
let server: TestServer;
let home: string;
/** Every request the translator got: its segments. */
let requests: string[][] = [];
let refuse = false;

/** Answers to given segments: tags moved (a translation's word order), tags lost. */
const SPECIAL: Record<string, string> = {
  '<span i=0>red</span> car is <span i=1>fast</span>.': '<span i=1>FAST</span> CAR <span i=0>RED</span> .',
  'Read <span i=0>the guide</span> lose-tags': 'READ THE GUIDE LOSE-TAGS',
};

const upper = (src: string) => src.split(/(<[^>]*>)/).map((part, i) => (i % 2 ? part : part.toUpperCase())).join('');

function translator(req: http.IncomingMessage, res: http.ServerResponse) {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const qs = new URLSearchParams(body).getAll('q');
    requests.push(qs);
    if (refuse) {
      res.writeHead(429, { 'content-type': 'text/html' });
      res.end('<html><title>Sorry...</title></html>');
      return;
    }
    const out = qs.map((q) => [SPECIAL[q] ?? (/[а-я]/i.test(q) ? q : upper(q)), /[а-я]/i.test(q) ? 'ru' : 'en']);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(out));
  });
}

const ARTICLE = html('The article', `
  <h1>Hello there</h1>
  <p id="intro">Hello <a href="#x">world</a>, run <code>npm install</code> now.</p>
  <p id="swap"><span>red</span> car is <span>fast</span>.</p>
  <p id="lost">Read <b>the guide</b> lose-tags</p>
  <p id="keep" class="notranslate">Keep this</p>
  <p translate="no">And this</p>
  <pre>code block</pre>
`);

before(async () => {
  server = await new TestServer().start();
  server.route('/translate', translator);
  server.route('/article', ARTICLE);
  server.route('/second', html('Second page', '<p id="second">Another page</p>'));
  server.route('/russian', html('Статья', '<p>Это уже по-русски, переводить не нужно.</p>'));
  app = await launch({
    settings: { translateTarget: 'ru' },
    env: { SYGN_TRANSLATE_URL: server.url('/translate') },
  });
  home = (await app.state()).openOrder[0];
  // Menus kept, not shown
  await app.eval((ctx) => {
    const g = globalThis as any;
    g.__e2eMenus = [];
    ctx.electron.Menu.prototype.popup = function (this: Electron.Menu) { g.__e2eMenus.push(this); };
  });
});

after(async () => {
  await app?.quit();
  await server?.stop();
});

beforeEach(async () => {
  requests = [];
  refuse = false;
  await app.eval((ctx, home) => {
    const m = ctx.mgr();
    m.hideUi();
    for (const id of [...m.openOrder]) if (id !== home) m.closeTab(id, true, false);
    m.switchToTab(home);
  }, home);
});

const text = (id: string, selector: string) => app.inTab(id, (s) => document.querySelector(s)?.textContent ?? null, selector);
const title = (id: string) => app.eval((ctx, id) => ctx.wc(id)?.getTitle(), id);

test('translates in place: text nodes and elements stay the page\'s, code and notranslate stay as they are', async () => {
  const tab = await app.openTab(server.url('/article'));
  // Held in the page's own world: the same nodes must be there after translation
  await app.inTab(tab, () => {
    const w = window as any;
    w.__link = document.querySelector('#intro a');
    w.__first = document.querySelector('#intro')!.firstChild;
    w.__spans = Array.from(document.querySelectorAll('#swap span'));
  });

  await app.hotkey('page.translate');
  await app.waitForToast('Translated from English');
  await app.poll(async () => (await text(tab, '#intro')) === 'HELLO WORLD, RUN npm install NOW.', { what: 'the intro translated' });

  assert.equal(await text(tab, 'h1'), 'HELLO THERE');
  assert.equal(await title(tab), 'THE ARTICLE');
  assert.deepEqual(await app.inTab(tab, () => {
    const w = window as any;
    const intro = document.querySelector('#intro')!;
    return [intro.querySelector('a') === w.__link, intro.firstChild === w.__first, (intro.firstChild as Text).nodeValue];
  }), [true, true, 'HELLO ']);
  assert.equal(await text(tab, '#keep'), 'Keep this');
  assert.equal(await text(tab, '[translate="no"]'), 'And this');
  assert.equal(await text(tab, 'pre'), 'code block');
  // The segment for the intro: its link and its code as tags, the code as context only
  assert.ok(requests.flat().includes('Hello <span i=0>world</span>, run <span i=1 class=notranslate>npm install</span> now.'), JSON.stringify(requests));
  assert.ok(!requests.flat().some((q) => /Keep this|And this|code block/.test(q)));
});

test('elements move where the translation puts them, and back with the original', async () => {
  const tab = await app.openTab(server.url('/article'));
  await app.inTab(tab, () => { (window as any).__spans = Array.from(document.querySelectorAll('#swap span')); });
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, '#swap')) === 'FAST CAR RED.', { what: 'the reordered sentence' });
  assert.equal(await app.inTab(tab, () => {
    const [red, fast] = (window as any).__spans;
    return red.isConnected && fast.isConnected && fast.compareDocumentPosition(red) === Node.DOCUMENT_POSITION_FOLLOWING;
  }), true);

  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, '#swap')) === 'red car is fast.', { what: 'the original order' });
  assert.equal(await app.inTab(tab, () => {
    const spans = Array.from(document.querySelectorAll('#swap span'));
    const [red, fast] = (window as any).__spans;
    return spans[0] === red && spans[1] === fast;
  }), true);
});

test('a run whose translation lost its tags is translated node by node', async () => {
  const tab = await app.openTab(server.url('/article'));
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, '#lost')) === 'READ THE GUIDE LOSE-TAGS', { what: 'the run translated node by node' });
  assert.equal(await app.inTab(tab, () => document.querySelector('#lost b')?.textContent), 'THE GUIDE');
  assert.ok(requests.flat().includes('the guide'), JSON.stringify(requests));
});

test('the original comes back whole: text, title, no nodes left over', async () => {
  const tab = await app.openTab(server.url('/article'));
  const before = await app.inTab(tab, () => document.body.innerHTML);
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, 'h1')) === 'HELLO THERE', { what: 'the translation' });
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, 'h1')) === 'Hello there', { what: 'the original' });
  assert.equal(await app.inTab(tab, () => document.body.innerHTML), before);
  assert.equal(await title(tab), 'The article');
});

test('text the page adds later is translated too', async () => {
  const tab = await app.openTab(server.url('/article'));
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, 'h1')) === 'HELLO THERE', { what: 'the translation' });
  await app.inTab(tab, () => {
    const p = document.createElement('p');
    p.id = 'later';
    p.textContent = 'Loaded later';
    document.body.append(p);
  });
  await app.poll(async () => (await text(tab, '#later')) === 'LOADED LATER', { what: 'the added paragraph translated' });
  // The page rewrites a translated text node: translated again
  await app.inTab(tab, () => { document.querySelector('h1')!.firstChild!.nodeValue = 'Hello again'; });
  await app.poll(async () => (await text(tab, 'h1')) === 'HELLO AGAIN', { what: 'the rewritten heading translated' });
});

test('the tab stays translated on the next page, until the command runs again', async () => {
  const tab = await app.openTab(server.url('/article'));
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, 'h1')) === 'HELLO THERE', { what: 'the translation' });
  await app.eval((ctx, id, url) => ctx.wc(id)!.loadURL(url), tab, server.url('/second'));
  await app.poll(async () => (await text(tab, '#second')) === 'ANOTHER PAGE', { what: 'the next page translated' });

  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, '#second')) === 'Another page', { what: 'the original' });
  await app.eval((ctx, id, url) => ctx.wc(id)!.loadURL(url), tab, server.url('/article'));
  await app.waitForLoad(tab);
  const sent = requests.length;
  // Not translated any more: no request, the heading as it is
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await text(tab, 'h1'), 'Hello there');
  assert.equal(requests.length, sent);
});

test('a page in the target language is left as it is', async () => {
  const tab = await app.openTab(server.url('/russian'));
  await app.hotkey('page.translate');
  await app.waitForToast('This page is already in Russian');
  assert.equal(await text(tab, 'p'), 'Это уже по-русски, переводить не нужно.');
  // The mode ended: the command asks the translator again rather than showing the original
  await app.hotkey('page.translate');
  await app.poll(() => requests.length === 2, { what: 'a second request' });
});

test('a refused request says so and leaves the page as it was', async () => {
  refuse = true;
  const tab = await app.openTab(server.url('/article'));
  await app.hotkey('page.translate');
  const toast = await app.waitForToast('Google Translate refused the request');
  assert.match(toast.detail, /try again later/i);
  assert.equal(await text(tab, 'h1'), 'Hello there');
  // Nothing was translated, so the mode ended: the next run tries again
  refuse = false;
  await app.hotkey('page.translate');
  await app.poll(async () => (await text(tab, 'h1')) === 'HELLO THERE', { what: 'the translation on the second try' });
});

test('browser:// pages are not translated', async () => {
  await app.hotkey('page.translate');
  await app.waitForToast('This page cannot be translated');
  assert.equal(requests.length, 0);
});

/**
 * Right-clicks the tab's page at `selector`'s middle, or near its bottom right corner where the
 * article has nothing, and returns the labels of the menu's items. Sent again while no menu comes,
 * as mediamenu.test.ts does: a page that has just come to the front may drop the mouse down.
 */
async function menuAt(tab: string, selector?: string): Promise<string[]> {
  const zoom = await app.eval((ctx, tab) => ctx.wc(tab)!.getZoomFactor(), tab);
  const p = await app.inTab(tab, (s) => {
    if (!s) return { x: innerWidth - 30, y: innerHeight - 30 };
    const r = document.querySelector(s)!.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, selector ?? null);
  const point = { x: Math.round(p.x * zoom), y: Math.round(p.y * zoom) };
  const count = await app.eval(() => (globalThis as any).__e2eMenus.length as number);
  const deadline = Date.now() + 5000;
  for (;;) {
    await app.eval((ctx, tab, p) => {
      const wc = ctx.wc(tab)!;
      const base = { x: p.x, y: p.y, button: 'right', clickCount: 1 } as const;
      wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
      wc.sendInputEvent({ ...base, type: 'mouseDown' });
      wc.sendInputEvent({ ...base, type: 'mouseUp' });
    }, tab, point);
    const sentAt = Date.now();
    while (Date.now() - sentAt < 500) {
      const labels = await app.eval((ctx, count) => {
        const menus = (globalThis as any).__e2eMenus as Electron.Menu[];
        return menus.length > count ? menus[menus.length - 1].items.map((i) => (i.type === 'separator' ? '-' : i.label)) : null;
      }, count);
      if (labels) return labels;
      await sleep(25);
    }
    if (Date.now() > deadline) throw new Error(`No menu at ${selector ?? 'an empty spot'} in 5 s`);
  }
}

/** Clicks the item `label` of the last menu. */
const choose = (label: string) => app.eval((ctx, label) => {
  const menus = (globalThis as any).__e2eMenus as Electron.Menu[];
  const item = menus[menus.length - 1].items.find((i) => i.label === label);
  if (!item) throw new Error(`no item ${label}`);
  (item as any).click();
}, label);

/** As before the page's Translate was ever chosen. */
const firstTime = () => app.eval((ctx) => { ctx.electron.ipcMain.emit('settings:set', {}, 'translateLanguageShown', false); });

/** The text in the search of the Settings tab, once its page shows one. */
const settingsSearch = (tab: string) => app.inTab(tab, () => (document.querySelector('.Settings__search-input') as HTMLInputElement | null)?.value ?? null);

test('the page\'s menu: the first time Settings searched for Translate, then Translate and Show Original', async () => {
  await firstTime();
  const tab = await app.openTab(server.url('/article'));
  assert.deepEqual(await menuAt(tab), ['Translate to Russian…']);
  await choose('Translate to Russian…');

  // Settings, after the page, the search typed and the language's row in it
  const settings = await app.poll(() => app.eval((ctx) => {
    const id = ctx.activeId();
    return id && ctx.tab(id).url === 'browser://settings?search=Translate' ? id : null;
  }), { what: 'Settings in front' });
  assert.equal(await app.poll(() => settingsSearch(settings), { what: 'the search of Settings' }), 'Translate');
  await app.poll(async () => (await app.pageText(settings)).includes('Translate pages to'), { what: 'the language row' });
  assert.deepEqual(await app.eval((ctx, tab) => {
    const m = ctx.mgr();
    return [m.openOrder.indexOf(ctx.activeId()) - m.openOrder.indexOf(tab), ctx.tab(ctx.activeId()!).title, ctx.settings().translateLanguageShown];
  }, tab), [1, 'Settings', true]);
  assert.equal(requests.length, 0, 'nothing translated yet');

  // From now on it translates, and shows the original again
  await app.eval((ctx, tab) => ctx.mgr().switchToTab(tab), tab);
  assert.deepEqual(await menuAt(tab), ['Translate to Russian']);
  await choose('Translate to Russian');
  await app.poll(async () => (await text(tab, 'h1')) === 'HELLO THERE', { what: 'the translation' });
  assert.deepEqual(await menuAt(tab), ['Show Original']);
  await choose('Show Original');
  await app.poll(async () => (await text(tab, 'h1')) === 'Hello there', { what: 'the original' });

  // Not on a link, nor in a selection
  assert.ok(!(await menuAt(tab, '#intro a')).some((l) => l.startsWith('Translate')));
  await app.inTab(tab, () => getSelection()!.selectAllChildren(document.querySelector('h1')!));
  assert.deepEqual(await menuAt(tab, 'h1'), ['Copy']);
});

test('an open Settings tab gets the search, and stays the one Settings tab', async () => {
  await firstTime();
  const settings = await app.eval((ctx) => { ctx.mgr().showSettings(); return ctx.activeId()!; });
  await app.poll(async () => (await settingsSearch(settings)) !== null, { what: 'the search of Settings' });
  // The user's own search, typed before
  await app.inTab(settings, () => {
    const input = document.querySelector('.Settings__search-input') as HTMLInputElement;
    input.value = 'dark';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await settingsSearch(settings), 'dark');

  const tab = await app.openTab(server.url('/article'));
  await menuAt(tab);
  await choose('Translate to Russian…');
  await app.poll(async () => (await app.eval((ctx) => ctx.activeId())) === settings, { what: 'the open Settings in front' });
  await app.poll(async () => (await settingsSearch(settings)) === 'Translate', { what: 'the search replaced' });

  // Settings without a search goes to the same tab, its search as it is
  await app.eval((ctx, tab) => ctx.mgr().switchToTab(tab), tab);
  await app.eval((ctx) => ctx.mgr().showSettings());
  assert.deepEqual(await app.eval((ctx) => [ctx.activeId(), ctx.mgr().openOrder.filter((id: string) => ctx.tab(id).url.startsWith('browser://settings')).length]), [settings, 1]);
  assert.equal(await settingsSearch(settings), 'Translate');
});
