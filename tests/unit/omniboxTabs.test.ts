/**
 * Open tabs among the omnibar's rows (src/renderer/search/omniboxTabs.ts): which page is which tab,
 * and what the first row, the one Enter takes, can be.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { rank, TYPED_RELEVANCE, type Ranked } from '../../src/renderer/search/omniboxRank.ts';
import { addressKey, openTabs, pageCandidates, type OpenTab } from '../../src/renderer/search/omniboxTabs.ts';
import { PAGE_FIELDS, wordIndex } from '../../src/renderer/search/wordSearch.ts';

// pageAddress asks the preload for the home folder.
(globalThis as any).window ??= {};

const NOW = 1_800_000_000_000;
const page = (url: string, title = '', visitCount = 1) => ({ url, title, visitCount, visitTime: NOW });
const tab = (id: string, url: string, title = '', space?: string): OpenTab =>
  ({ id, url, title, ...(space && { otherSpace: { name: space } }) });

/** The rows for `query`, best first, with the Search row: `tab:<id>`, `url:<address>` or `typed`. */
function rows(query: string, { history = [], own = [], others = [], typedUrl }: {
  history?: ReturnType<typeof page>[]; own?: OpenTab[]; others?: OpenTab[]; typedUrl?: string;
}): string[] {
  const open = openTabs(own, others);
  const found = pageCandidates({ query, typedUrl, now: NOW },
    wordIndex(history, PAGE_FIELDS).search(query), wordIndex(open.list, PAGE_FIELDS).search(query), open);
  const candidates: Ranked<string>[] = found.map((c) => ({ ...c, row: c.key }));
  return rank([...candidates, { key: 'typed', row: 'typed', relevance: TYPED_RELEVANCE, canDefault: true }]);
}

describe('addressKey', () => {
  test('the scheme, www. and the slash at the end make no other page', () => {
    const key = addressKey('https://example.com/docs');
    for (const url of ['http://example.com/docs', 'https://www.example.com/docs/', 'HTTPS://Example.com/docs']) assert.equal(addressKey(url), key, url);
    assert.equal(addressKey('https://example.com'), addressKey('http://www.example.com/'));
  });

  test('the path, its case, the query, the fragment and the port do', () => {
    const urls = ['https://a.test/x', 'https://a.test/X', 'https://a.test/x?q=1', 'https://a.test/x?q=2', 'https://a.test/x#/one', 'https://a.test:8080/x', 'https://b.a.test/x'];
    assert.equal(new Set(urls.map(addressKey)).size, urls.length);
  });

  test('other schemes and addresses with a user name are kept whole', () => {
    assert.equal(addressKey('file:///Users/me/a.html'), 'file:///Users/me/a.html');
    assert.notEqual(addressKey('https://me:pw@a.test/'), addressKey('https://a.test/'));
    assert.equal(addressKey('not a url'), 'not a url');
  });
});

describe('openTabs', () => {
  test('one tab per page, the first given, the own space before the others; no browser:// pages', () => {
    const open = openTabs(
      [tab('b', 'https://a.test/'), tab('c', 'http://www.a.test'), tab('h', 'browser://home')],
      [tab('x', 'https://a.test/', '', 'Work'), tab('y', 'https://b.test/', '', 'Work')],
    );
    assert.deepEqual(open.list.map((t) => t.id), ['b', 'y']);
  });
});

describe('the first row', () => {
  test('a page of history that would be first and is open switches to its tab, one row for both', () => {
    const history = [page('https://github.com/', 'GitHub', 9)];
    assert.deepEqual(rows('gith', { history }), ['url:https://github.com/', 'typed']);
    assert.deepEqual(rows('gith', { history, own: [tab('t', 'https://github.com/', 'GitHub')] }), ['tab:t', 'typed']);
  });

  test('a deeper page open in a tab does not take the place of the site typed', () => {
    const history = [page('https://github.com/', 'GitHub', 9), page('https://github.com/a/b/pull/1', 'Fix it', 1)];
    assert.deepEqual(rows('gith', { history, own: [tab('pr', 'https://github.com/a/b/pull/1', 'Fix it')] }),
      ['url:https://github.com/', 'typed', 'tab:pr']);
  });

  test('a tab found by its title stays below the Search row', () => {
    assert.deepEqual(rows('invoice', { own: [tab('t', 'https://mail.test/42', 'Invoice March')] }), ['typed', 'tab:t']);
  });

  test('the exact address of a tab is first, with its scheme or not, visited once', () => {
    const own = [tab('t', 'https://a.test/x/1', 'One')];
    const history = [page('https://a.test/x/1', 'One'), page('https://a.test/x/12', 'Twelve', 30)];
    assert.equal(rows('https://a.test/x/1', { history, own, typedUrl: 'https://a.test/x/1' })[0], 'tab:t');
    assert.equal(rows('a.test/x/1', { history, own, typedUrl: 'https://a.test/x/1' })[0], 'tab:t');
  });

  test('another query is another page: its tab is only offered', () => {
    const own = [tab('t', 'https://a.test/x?q=1', 'One')];
    assert.deepEqual(rows('a.test/x', { own, typedUrl: 'https://a.test/x' }), ['typed', 'tab:t']);
  });

  test('never a tab of another space: the page opens here, the tab is offered below', () => {
    const others = [tab('w', 'https://github.com/', 'GitHub', 'Work')];
    assert.deepEqual(rows('gith', { history: [page('https://github.com/', 'GitHub', 9)], others }), ['url:https://github.com/', 'typed', 'tab:w']);
    assert.deepEqual(rows('https://a.test/x', { others: [tab('w', 'https://a.test/x', 'X', 'Work')], typedUrl: 'https://a.test/x' }), ['typed', 'tab:w']);
  });
});

describe('the rows below', () => {
  test('a page of history open in another space is that tab\'s row', () => {
    const history = [page('https://a.test/report', 'Report')];
    assert.deepEqual(rows('report', { history, others: [tab('w', 'https://a.test/report', 'Report', 'Work')] }), ['typed', 'tab:w']);
  });

  test('three tabs at most go above history, the window\'s own space first', () => {
    const history = [page('https://h.test/notes', 'Notes', 50)];
    const own = [1, 2].map((n) => tab(`o${n}`, `https://o.test/${n}`, `Notes ${n}`));
    const others = [1, 2].map((n) => tab(`w${n}`, `https://w.test/${n}`, `Notes ${n}`, 'Work'));
    assert.deepEqual(rows('notes', { history, own, others }), ['typed', 'tab:o1', 'tab:o2', 'tab:w1', 'url:https://h.test/notes', 'tab:w2']);
  });

  test('a tab that matches only inside a word is not raised', () => {
    const history = [page('https://h.test/hub', 'Hub', 50)];
    assert.deepEqual(rows('hub', { history, own: [tab('t', 'https://x.test/', 'Datahubs')] }), ['typed', 'url:https://h.test/hub', 'tab:t']);
  });
});
