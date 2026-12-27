/**
 * Translate Page (docs/architecture/translate.md) against a translator of the test's own on the
 * test server, which answers as Google's endpoint does: each text piece in capitals, its tags
 * where they were, except for the answers in SPECIAL (moved tags, lost tags), and Russian text
 * as already Russian. The page keeps its own text nodes and elements; the original comes back.
 */
import assert from 'node:assert/strict';
import type * as http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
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
