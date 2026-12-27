import { EXACT_TAB_RELEVANCE, MAX_RAISED_TABS, historyRelevance, preferHistory, raisedTabRelevance, type Ranked } from './omniboxRank';
import type { Ranges, WordMatch } from './wordSearch';

/**
 * Open tabs in ⌘T's omnibar: a page it finds that is open already is a row that switches to its tab
 * instead of opening it again. One row per page, whether history, the open tabs or both have it.
 *
 * What the first row is (Enter) stays decided by the address typed, as for history: a tab does not
 * get there by its title, or by being a deeper page of the site typed ("gith" is github.com, not
 * the pull request open in a tab). Only the exact address of an open tab always does. A tab of
 * another space is never first: Enter would change the space the window shows.
 */

export interface OpenTab {
  id: string;
  title: string;
  url: string;
  favicon?: string;
  /** A tab of another space (src/main/spaces.ts). */
  otherSpace?: { name?: string; icon?: string };
}

export interface OpenTabs {
  /** One tab per page. */
  list: OpenTab[];
  byAddress: Map<string, OpenTab>;
}

/**
 * What two addresses of one page share: a web address without its scheme, `www.` and the slash at
 * the end of its path. The query and the fragment count: another search, another screen of an app.
 */
export function addressKey(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username) return u.href;
  return u.host.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '') + u.search + u.hash;
}

/**
 * The tabs to offer, `own` those of the window's space, each list best first: of a page open twice
 * the first is kept, of the window's own space if it is there. No browser:// pages: Enter on their
 * row goes to the open tab anyway (TabManager.openInternalPage).
 */
export function openTabs(own: readonly OpenTab[], others: readonly OpenTab[]): OpenTabs {
  const byAddress = new Map<string, OpenTab>();
  for (const tab of [...own, ...others]) {
    const key = addressKey(tab.url);
    if (!tab.url.startsWith('browser://') && !byAddress.has(key)) byAddress.set(key, tab);
  }
  return { list: [...byAddress.values()], byAddress };
}

export const tabKey = (tab: OpenTab) => `tab:${tab.id}`;

/** A page of history, or the open tab that has it; `ranges` are the matches in its title and address. */
export type PageRow<P> = { page: P; tab?: undefined; ranges?: Ranges[] } | { tab: OpenTab; page?: undefined; ranges?: Ranges[] };

type Found<P> = Ranked<PageRow<P>> & { inline?: number; score: number };

/**
 * The omnibar's rows for the pages of history and the open tabs that match `query`, one per page.
 * `typedUrl` is the address the text is, if it is one. The best tabs that match at a word's start
 * go right below the Search row, the window's own first; other matches stay among history's.
 */
export function pageCandidates<P extends { url: string; visitCount: number; visitTime: number }>(
  { query, typedUrl, now }: { query: string; typedUrl?: string; now: number },
  history: ReadonlyArray<WordMatch<P>>,
  tabs: ReadonlyArray<WordMatch<OpenTab>>,
  open: OpenTabs,
): Ranked<PageRow<P>>[] {
  const terms = new Set(query.toLowerCase().split(/\s+/)).size;
  const found = new Map<string, Found<P>>();
  const addTab = (tab: OpenTab, c: { relevance: number; inline?: number; score: number; ranges?: Ranges[] }) => {
    const inline = tab.otherSpace ? undefined : c.inline;
    const had = found.get(tabKey(tab));
    if (!had) {
      found.set(tabKey(tab), { key: tabKey(tab), row: { tab, ranges: c.ranges }, relevance: c.relevance, inline, score: c.score });
      return;
    }
    had.relevance = Math.max(had.relevance, c.relevance);
    had.score = Math.max(had.score, c.score);
    if (inline !== undefined) had.inline = Math.max(had.inline ?? 0, inline);
  };

  for (const { item: tab, score, ranges } of tabs) {
    addTab(tab, { ...historyRelevance({ url: tab.url, visitCount: 1, visitTime: now }, score, terms, query, now), score, ranges });
  }
  for (const { item: page, score, ranges } of history) {
    const key = `url:${page.url}`;
    if (found.has(key)) continue;
    const weight = historyRelevance(page, score, terms, query, now);
    const tab = open.byAddress.get(addressKey(page.url));
    if (tab && !tab.otherSpace) addTab(tab, { ...weight, score });
    else found.set(key, { key, row: { page, ranges }, ...weight, score });
  }
  // Word search may not find it by the text: `https://` is not searched.
  const typed = typedUrl ? open.byAddress.get(addressKey(typedUrl)) : undefined;
  if (typed) addTab(typed, { relevance: 0, inline: EXACT_TAB_RELEVANCE, score: terms });

  preferHistory([...found.values()]);

  // A page open in another space: that tab's row, but the first row opens the page here.
  for (const c of [...found.values()]) {
    const tab = c.row.page && !c.canDefault ? open.byAddress.get(addressKey(c.row.page.url)) : undefined;
    if (!tab) continue;
    found.delete(c.key);
    addTab(tab, { relevance: c.relevance, score: c.score });
  }

  // A part found at a word's start scores 1 or more, inside a word less (wordSearch.ts).
  [...found.values()]
    .filter((c) => c.row.tab && !c.canDefault && c.score >= terms)
    .sort((a, b) => Number(!!a.row.tab!.otherSpace) - Number(!!b.row.tab!.otherSpace) || b.relevance - a.relevance)
    .slice(0, MAX_RAISED_TABS)
    .forEach((c, i) => { c.relevance = raisedTabRelevance(i); });

  return [...found.values()];
}
