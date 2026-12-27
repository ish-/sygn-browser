/**
 * browser://settings?search=<text>: Settings with <text> in its search, as Chrome's
 * chrome://settings/?search=…. The page's Translate opens it so the first time (contextMenu.ts).
 * There is one Settings tab: TabManager.openInternalPage shows the search in the open one.
 *
 * Imported by the main process and the renderer alike.
 */

/** Settings, with `search` in its search when given. */
export function settingsUrl(search?: string): string {
  return search ? `browser://settings?${new URLSearchParams({ search })}` : 'browser://settings';
}

/** Whether `url` is Settings, with a search or without. */
export function isSettingsUrl(url: string): boolean {
  return /^browser:\/\/settings(\?|$)/.test(url);
}

/** The search of a settings URL (`browser://…` or the renderer's `#/…` hash); null if it has none. */
export function settingsSearchOf(url: string): string | null {
  const match = /^(?:browser:\/\/|#\/)settings\?(.*)$/.exec(url);
  return match ? new URLSearchParams(match[1]).get('search') : null;
}
