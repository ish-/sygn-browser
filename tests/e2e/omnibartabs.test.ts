/**
 * Open tabs in ⌘T's omnibar: a page that is open is a row that switches to its tab
 * (src/renderer/search/omniboxTabs.ts, docs/architecture/settings-and-search.md#open-tabs-in-t).
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { TestServer } from './lib/server.ts';

let app: App;
let server: TestServer;
let home: string;

before(async () => {
  server = await new TestServer().start();
  // Typed text searches on the test server; no suggestions go out.
  app = await launch({
    settings: {
      searchEngines: [{ id: 'test', name: 'Test', keyword: 'tt', url: server.url('/p/search?q=%s') }],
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

interface Row { title: string; address: string; switches: boolean; selected: boolean }

const rows = (): Promise<Row[]> => app.inOverlay(() => Array.from(document.querySelectorAll('.Omnibar__suggestion')).map((li) => ({
  title: li.querySelector('.Omnibar__suggestion-title')?.textContent ?? '',
  address: li.querySelector('.Omnibar__suggestion-url')?.textContent ?? '',
  switches: !!li.querySelector('.Omnibar__suggestion-switch'),
  selected: li.classList.contains('--selected'),
})));

/** Opens the omnibar with `command`, types `text` and waits for its rows. */
async function typed(command: 'tab.new' | 'page.openUrl', text: string): Promise<Row[]> {
  await app.command(command);
  await app.poll(() => app.inOverlay(() => document.activeElement?.classList.contains('Omnibar__input')), { what: 'the omnibar input to have focus' });
  await app.type('overlay', text);
  await app.poll(() => app.inOverlay((text) => document.querySelector<HTMLInputElement>('.Omnibar__input')!.value === text, text), { what: 'the typed text' });
  return app.poll(async () => { const r = await rows(); return r.length > 0 && r; }, { what: 'the rows' });
}

const hidden = () => app.waitFor((ctx) => ctx.uiMode() === 'hidden', { what: 'the omnibar closed' });

/** Opens a page in a tab and waits for it, so that history has it and the tab its title. */
async function open(path: string): Promise<string> {
  const id = await app.openTab(server.url(path));
  await app.waitForLoad(id);
  return id;
}

describe('the address of an open tab in ⌘T', () => {
  test('Enter switches to the tab', async () => {
    const a = await open('/p/first');
    await open('/p/second');
    const before = await app.state();
    const list = await typed('tab.new', server.url('/p/first'));
    assert.deepEqual([list[0].address, list[0].switches, list[0].selected], [server.url('/p/first'), true, true]);
    assert.ok(!list[1].switches && list[1].title.startsWith('Search "'), 'the Search row, which opens the address anew, is next');
    assert.equal(list.filter((r) => r.address === server.url('/p/first')).length, 1, 'history has the page too: one row');
    await app.press('overlay', 'Enter');
    await app.waitFor((ctx, a) => ctx.activeId() === a, { what: 'the open tab in front' }, a);
    await hidden();
    assert.deepEqual((await app.state()).openOrder, before.openOrder, 'no tab opened');
  });

  test('⌥Enter opens it again in front, ⌘Enter in the background', async () => {
    const a = await open('/p/twice');
    const b = await open('/p/other');
    await typed('tab.new', server.url('/p/twice'));
    await app.press('overlay', 'Enter', ['alt']);
    const s = await app.waitFor((ctx) => ctx.state().tabs.length === 4 && ctx.state(), { what: 'a new tab' });
    assert.ok(![a, b, home].includes(s.activeTabId!), 'the new tab is in front');
    assert.equal(await app.waitForLoad(s.activeTabId!), server.url('/p/twice'));

    await app.eval((ctx, b) => ctx.mgr().switchToTab(b), b);
    await typed('tab.new', server.url('/p/twice'));
    await app.press('overlay', 'Enter', [process.platform === 'darwin' ? 'meta' : 'control']);
    const after = await app.waitFor((ctx) => ctx.state().tabs.length === 5 && ctx.state(), { what: 'a background tab' });
    assert.equal(after.activeTabId, b);
  });

  test('of two copies, the one used last', async () => {
    const a = await open('/p/copy');
    const b = await open('/p/copy');
    await open('/p/elsewhere');
    for (const id of [a, b, a]) await app.eval((ctx, id) => ctx.mgr().switchToTab(id), id);
    await open('/p/front');
    const list = await typed('tab.new', server.url('/p/copy'));
    assert.equal(list.filter((r) => r.switches).length, 1);
    await app.press('overlay', 'Enter');
    await app.waitFor((ctx, a) => ctx.activeId() === a, { what: 'the copy used last' }, a);
  });

  test('the tab in front is not offered: its address opens a second one', async () => {
    const a = await open('/p/here');
    const list = await typed('tab.new', server.url('/p/here'));
    assert.ok(list.every((r) => !r.switches));
    await app.press('overlay', 'Enter');
    const s = await app.waitFor((ctx) => ctx.state().tabs.length === 3 && ctx.state(), { what: 'a new tab' });
    assert.notEqual(s.activeTabId, a);
  });

  test('⌘L navigates the tab in front all the same', async () => {
    await open('/p/target');
    const b = await open('/p/from');
    const list = await typed('page.openUrl', server.url('/p/target'));
    assert.ok(list.every((r) => !r.switches));
    await app.press('overlay', 'Enter');
    await app.poll(async () => (await app.eval((ctx, b) => ctx.wc(b)?.getURL(), b)) === server.url('/p/target'), { what: 'the tab to navigate' });
    assert.equal((await app.state()).activeTabId, b);
  });
});

describe('words in ⌘T', () => {
  test('a tab found by its title is right below the Search row; a click switches to it, ⌥-click opens it again', async () => {
    const id = await open('/p/x1');
    await app.inTab(id, () => { document.title = 'Zebra crossing'; });
    await app.waitFor((ctx, id) => ctx.tab(id).title === 'Zebra crossing', { what: 'the title' }, id);
    await open('/p/x2');
    const list = await typed('tab.new', 'zebra');
    assert.deepEqual(list.slice(0, 2).map((r) => [r.title, r.switches]), [['Search "zebra"', false], ['Zebra crossing', true]]);
    assert.ok(list[0].selected);
    await app.inOverlay(() => document.querySelectorAll<HTMLElement>('.Omnibar__suggestion')[1].click());
    await app.waitFor((ctx, id) => ctx.activeId() === id, { what: 'the tab in front' }, id);
    await hidden();

    const b = await open('/p/x3');
    await typed('tab.new', 'zebra');
    await app.inOverlay(() => document.querySelectorAll<HTMLElement>('.Omnibar__suggestion')[1].dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true })));
    const s = await app.waitFor((ctx) => ctx.state().tabs.length === 5 && ctx.state(), { what: 'a new tab' });
    assert.ok(![id, b].includes(s.activeTabId!), 'the new tab is in front');
    assert.equal(await app.waitForLoad(s.activeTabId!), server.url('/p/x1'));
  });

  test('a tab closed while the omnibar is open is no longer offered', async () => {
    const id = await open('/p/y1');
    await app.inTab(id, () => { document.title = 'Walrus tusk'; });
    await app.waitFor((ctx, id) => ctx.tab(id).title === 'Walrus tusk', { what: 'the title' }, id);
    await open('/p/y2');
    assert.ok((await typed('tab.new', 'walrus')).some((r) => r.switches));
    await app.eval((ctx, id) => ctx.mgr().closeTab(id, true, true), id);
    await app.poll(async () => (await rows()).every((r) => !r.switches), { what: 'its row to go' });
  });
});

describe('tabs of other spaces in ⌘T', () => {
  test('offered below the Search row with the space, never first; choosing one shows its space', async () => {
    const a = await open('/p/otter');
    const first = await app.eval((ctx) => { const m = ctx.mgr(); m.space.name = 'Work'; m.space.icon = '💼'; return m.space.id as string; });
    await app.command('space.new');
    await app.waitFor((ctx, first) => ctx.mgr().space.id !== first, { what: 'a new space' }, first);
    await open('/p/seal');

    const address = server.url('/p/otter');
    await typed('tab.new', address);
    const list = await app.poll(async () => { const r = await rows(); return r.some((x) => x.switches) && r; }, { what: "the other space's tab" });
    assert.ok(!list[0].switches, 'Enter opens the address in this space');
    const at = list.findIndex((r) => r.switches);
    assert.equal(list[at].address, `💼 Work · ${address}`);
    for (let i = 0; i < at; i++) await app.press('overlay', 'Down');
    await app.poll(async () => (await rows())[at].selected, { what: 'its row selected' });
    await app.press('overlay', 'Enter');
    await app.waitFor((ctx, first) => ctx.mgr().space.id === first, { what: 'its space in the window' }, first);
    assert.equal(await app.eval((ctx) => ctx.activeId()), a);
    await hidden();
  });
});
