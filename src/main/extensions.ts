import { BaseWindow, BrowserWindow, dialog, session, type Session } from 'electron';
import * as path from 'path';
import { ElectronChromeExtensions, type ChromeExtensionOptions } from 'electron-chrome-extensions';
import { installChromeWebStore } from 'electron-chrome-web-store';
import { openExtensionPopup, type PopupAnchorRect } from './extensionPopup';
import { extensionsDir, uninstallInstalledExtension } from './installedExtensions';
import { asksForAllSites, prepareOnLoad } from './extensionSiteAccess';
import { setupExtensionOmnibox } from './extensionOmnibox';
import { enforceLibraryPermissions } from './extensionPermissions';
import { setupExtensionIconInk, setupExtensionIconPaths } from './extensionIcons';
import { agreeToPractices, fetchPrivacyPractices, practicesText } from './extensionPrivacy';
import type { PrivacyPractices } from './privacyPractices';
import type { TabManager } from './TabManager';

/**
 * Chrome extension support: chrome.* APIs from electron-chrome-extensions,
 * install/update from the Chrome Web Store via electron-chrome-web-store.
 *
 * Extensions live in the default session, next to every tab and the overlay.
 * The overlay lists their actions in the 'extensions' UI mode (Cmd+Shift+E).
 * Private windows (privateBrowsing.ts) are out of their reach: a tab an extension opens goes
 * elsewhere. Those allowed in private windows run a copy of their own in a private session on disk,
 * with a library of its own (startPrivateLibrary, privateExtensions.ts); a private session in memory
 * has none, and its tabs are never tracked.
 */

export interface ExtensionsHost {
  /** The TabManager that owns the given window, if any. */
  getManager(win: BaseWindow): TabManager | undefined;
  /** The space a tab belongs to (TabManager's tabOwner): extensions keep a hidden space's tabs in the window that showed it last. */
  tabOwner(wc: Electron.WebContents): TabManager | undefined;
  /** Open a new browser window showing the given URLs as tabs; with `privateSession`, a private one of that session. */
  createWindow(urls: string[], bounds?: Partial<Electron.Rectangle>, privateSession?: Session | null): BrowserWindow;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  /** Has a toolbar action (MV3 `action` / MV2 `browser_action`). */
  hasAction: boolean;
}

/** The parts of the library's (unexported) PopupView we use. */
interface LibraryPopup {
  browserWindow?: BrowserWindow;
  parent?: BaseWindow;
  extensionId: string;
  destroy(): void;
}

export const CHROME_WEB_STORE_URL = 'https://chromewebstore.google.com/';

let extensions: ElectronChromeExtensions | null = null;
let extensionsHost: ExtensionsHost | null = null;

/**
 * Our own addTab/selectTab calls echo back through the library's selectTab
 * hook (it calls impl.selectTab whenever the active tab changes). While we
 * are the ones telling the library, ignore that echo.
 */
let syncDepth = 0;
function syncing<T>(fn: () => T): T {
  syncDepth++;
  try {
    return fn();
  } finally {
    syncDepth--;
  }
}

function windowFor(host: ExtensionsHost, windowId?: number): BrowserWindow {
  // Never a private window: an extension's tab there would run in the private session.
  const usable = (win: BrowserWindow | null | undefined): win is BrowserWindow => !!win && !host.getManager(win)?.isPrivate;
  const byId = typeof windowId === 'number' ? BrowserWindow.fromId(windowId) : null;
  const focused = BrowserWindow.getFocusedWindow();
  return (usable(byId) ? byId : null) || (usable(focused) ? focused : null) || BrowserWindow.getAllWindows().find((w) => usable(w) && host.getManager(w)) || host.createWindow([]);
}

/**
 * Before an install from the Web Store: what it can do, where it reads pages, and the data it
 * handles as its listing discloses it (extensionPrivacy.ts). Add extension agrees to that data.
 */
async function confirmInstall(details: {
  id: string;
  localizedName: string;
  manifest: chrome.runtime.Manifest;
  icon: Electron.NativeImage;
  browserWindow?: BrowserWindow;
}): Promise<{ action: 'allow' | 'deny' }> {
  const manifest = details.manifest as chrome.runtime.Manifest & { host_permissions?: string[] };
  const permissions = [...(manifest.permissions ?? []), ...(manifest.host_permissions ?? [])].map(String);
  let practices: PrivacyPractices | null = null;
  let practicesError: string | undefined;
  try {
    practices = await fetchPrivacyPractices(details.id);
  } catch (err) {
    practicesError = err instanceof Error ? err.message : String(err);
    console.warn(`[Extensions] Privacy practices of ${details.id} not read:`, practicesError);
  }
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    buttons: ['Add extension', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: `Add “${details.localizedName}”?`,
    detail: [
      permissions.length > 0 ? `It can:\n${permissions.map((p) => `• ${p}`).join('\n')}` : '',
      // The default of extensionSiteAccess.ts
      asksForAllSites(manifest) ? 'It asks for every site: it will read and change a site only when you click it there, until you allow more in its menu or on browser://extensions.' : '',
      practicesText(practices, practicesError),
    ].filter(Boolean).join('\n\n') || undefined,
    icon: details.icon.isEmpty() ? undefined : details.icon,
  };
  const { response } = details.browserWindow
    ? await dialog.showMessageBox(details.browserWindow, options)
    : await dialog.showMessageBox(options);
  if (response !== 0) return { action: 'deny' };
  if (practices) agreeToPractices(details.id, practices);
  return { action: 'allow' };
}

/** What every session with extensions gets: the library, its checks, crx://, our preload, our popups. */
function newLibrary(host: ExtensionsHost, options: ChromeExtensionOptions & { session: Session }): ElectronChromeExtensions {
  const ses = options.session;
  const library = new ElectronChromeExtensions(options);
  // cookies, contextMenus, notifications, webNavigation only with their permission, before workers listen
  enforceLibraryPermissions(library);
  // action.setIcon with runtime.getURL() paths, which the library cannot find; one-tone icons in the strip's ink (extensionIcons.ts)
  setupExtensionIconPaths(() => library);
  setupExtensionIconInk(() => library);

  // Extension icons in the overlay are served from crx://extension-icon/…
  ElectronChromeExtensions.handleCRXProtocol(ses);

  // `browser` → patched `chrome` in extension contexts (see the preload for why).
  const compatPreload = path.join(__dirname, '../preload/preload-extension-compat.js');
  for (const type of ['service-worker', 'frame'] as const) {
    ses.registerPreloadScript({ id: `sygn-webext-compat-${type}`, type, filePath: compatPreload });
  }

  // chrome.action.openPopup() from an extension makes the library create its own
  // popup: frameless, unmovable, closing on blur. Keep it invisible, take its URL
  // as soon as the page commits (the library shows it on the first layout, which
  // comes later) and reopen it as a regular window. The overlay does not go
  // through here: it calls openPopupWindow directly, so the page loads once.
  // The library then logs ERR_FAILED for the load we cut short; that is expected.
  library.on('browser-action-popup-created', (popup: LibraryPopup) => {
    const libraryWindow = popup.browserWindow;
    const parent = popup.parent ? BrowserWindow.fromId(popup.parent.id) : null;
    if (!libraryWindow || !parent) return;
    libraryWindow.setOpacity(0);
    libraryWindow.webContents.once('did-navigate', (_event, url) => {
      // Not from inside this webContents' own event.
      setImmediate(() => {
        popup.destroy();
        if (parent.isDestroyed()) return;
        host.getManager(parent)?.hideUi();
        openExtensionPopup({ parent, extensionId: popup.extensionId, url, session: ses });
      });
    });
  });
  return library;
}

export async function setupExtensions(host: ExtensionsHost): Promise<void> {
  const ses = session.defaultSession;
  extensionsHost = host;

  extensions = newLibrary(host, {
    session: ses,

    async createTab(details) {
      const win = windowFor(host, details.windowId);
      const manager = host.getManager(win);
      const wc = manager?.openTabForExtension(details.url || 'browser://home', details.active !== false);
      if (!wc) throw new Error('Sygn: could not create tab');
      // Asked for in a page's popup window, it opened in the window of the popup's opener (pagePopups.ts)
      return [wc, host.tabOwner(wc)?.window() ?? win];
    },

    // The tab's own space, which the window may no longer show (spaces.ts): its active tab changes there.
    selectTab(wc, win) {
      if (syncDepth > 0) return;
      (host.tabOwner(wc) ?? host.getManager(win))?.switchToTabByWebContentsId(wc.id);
    },

    removeTab(wc, win) {
      (host.tabOwner(wc) ?? host.getManager(win))?.closeTabByWebContentsId(wc.id);
    },

    async createWindow(details) {
      const urls = details.url ? (Array.isArray(details.url) ? details.url : [details.url]) : [];
      return host.createWindow(urls, {
        x: details.left,
        y: details.top,
        width: details.width,
        height: details.height,
      });
    },

    removeWindow(win) {
      if (!win.isDestroyed()) win.close();
    },
  });

  // chrome.omnibox's calls, before any extension loads: workers call setDefaultSuggestion as they start
  setupExtensionOmnibox(extensions, host);

  // Before anything loads: every load gets the manifest its site access gives it (extensionSiteAccess.ts)
  prepareOnLoad(ses.extensions, extensionsDir());

  try {
    await installChromeWebStore({
      session: ses,
      beforeInstall: confirmInstall,
      // Its updater installs whatever it finds, unasked and unverified: extensionUpdates.ts offers them instead
      autoUpdate: false,
    });
  } catch (err) {
    console.error('[Extensions] Chrome Web Store setup failed:', err);
  }

  const loaded = ses.extensions.getAllExtensions();
  console.log(`[Extensions] Loaded ${loaded.length}: ${loaded.map((e) => `${e.name} ${e.version}`).join(', ') || '—'}`);
}

/**
 * The library of a private session on disk, for the copies of the extensions allowed there
 * (privateExtensions.ts). Its chrome.tabs and chrome.windows know that session's windows alone, and
 * a tab or window its extensions open is one of that session. No chrome.omnibox: the omnibar asks
 * the default session's extensions.
 */
export function startPrivateLibrary(ses: Session): ElectronChromeExtensions | null {
  const host = extensionsHost;
  if (!host) return null;
  const ofSession = (win: BrowserWindow | null | undefined): win is BrowserWindow =>
    !!win && !win.isDestroyed() && host.getManager(win)?.privateSession === ses;
  return newLibrary(host, {
    session: ses,

    async createTab(details) {
      const byId = typeof details.windowId === 'number' ? BrowserWindow.fromId(details.windowId) : null;
      const win = [byId, BrowserWindow.getFocusedWindow(), ...BrowserWindow.getAllWindows()].find(ofSession);
      if (!win) throw new Error('Sygn: no private window of this session is open');
      // Not browser://home: our pages run in the default session, which this library cannot track
      const wc = host.getManager(win)?.openTabForExtension(details.url || 'about:blank', details.active !== false);
      if (!wc || wc.session !== ses) throw new Error('Sygn: could not create tab');
      return [wc, host.tabOwner(wc)?.window() ?? win];
    },

    selectTab(wc, win) {
      if (syncDepth > 0) return;
      (host.tabOwner(wc) ?? host.getManager(win))?.switchToTabByWebContentsId(wc.id);
    },

    removeTab(wc, win) {
      (host.tabOwner(wc) ?? host.getManager(win))?.closeTabByWebContentsId(wc.id);
    },

    async createWindow(details) {
      const urls = details.url ? (Array.isArray(details.url) ? details.url : [details.url]) : [];
      return host.createWindow(urls, { x: details.left, y: details.top, width: details.width, height: details.height }, ses);
    },

    removeWindow(win) {
      if (!win.isDestroyed()) win.close();
    },
  });
}

/**
 * The session whose extensions act in `win`: the default one, that of a private window on disk
 * (with its own copies, privateExtensions.ts), or null for a private window in memory, which has none.
 */
export function extensionSessionOf(win: BrowserWindow): Session | null {
  const privateSession = extensionsHost?.getManager(win)?.privateSession;
  if (!privateSession) return session.defaultSession;
  return ElectronChromeExtensions.fromSession(privateSession) ? privateSession : null;
}

/** The library acting in `win` (extensionSessionOf), for what its public API does not cover. */
export function libraryOfWindow(win: BrowserWindow): unknown {
  const ses = extensionSessionOf(win);
  return ses ? ElectronChromeExtensions.fromSession(ses) ?? null : null;
}

/**
 * Open an extension's action popup as a window (overlay → Enter).
 * `popupPath` is the action's popup for the active tab, as browserAction state
 * reports it; resolved like the library's getPopupUrl, and only ever to a page
 * of that same extension.
 */
export function openPopupWindow(
  parent: BrowserWindow,
  extensionId: string,
  popupPath: string,
  anchorRect?: PopupAnchorRect,
  alignment?: string,
): boolean {
  const ses = extensionSessionOf(parent);
  if (!ses?.extensions.getExtension(extensionId)) return false;
  const origin = `chrome-extension://${extensionId}`;
  let url: URL;
  try {
    url = new URL(popupPath, `${origin}/`);
  } catch {
    return false;
  }
  // URL.origin is "null" for non-special schemes, so compare the parts.
  if (url.protocol !== 'chrome-extension:' || url.host !== extensionId) return false;
  openExtensionPopup({ parent, extensionId, url: url.href, anchorRect, alignment, session: ses });
  return true;
}

/** The library instance, for what its public API does not cover (see extensionCommands.ts). */
export function extensionsLibrary(): unknown {
  return extensions;
}

/** The library of the session `wc` runs in, if extensions run there (none in a private session in memory). */
function libraryOf(wc: Electron.WebContents): ElectronChromeExtensions | undefined {
  return wc.isDestroyed() ? undefined : ElectronChromeExtensions.fromSession(wc.session);
}

/** Make a tab's webContents visible to chrome.tabs / chrome.windows, those of its session's library. */
export function trackTab(wc: Electron.WebContents, win: BaseWindow) {
  // The library throws for a page of another session than its own.
  const library = libraryOf(wc);
  if (library) syncing(() => library.addTab(wc, win));
}

/**
 * A tab that moved to another window with its page (TabManager.moveTabTo): chrome.tabs and
 * chrome.windows place it there. The library has no API for this, nor Chrome's tabs.onDetached /
 * onAttached, so its internal map changes (not public API). Removing the tab and adding it again
 * would not do: each addTab makes the library observe the page once more, and every event of
 * chrome.tabs and chrome.webNavigation for it would then come twice.
 */
export function moveTrackedTab(wc: Electron.WebContents, win: BaseWindow) {
  const store = (libraryOf(wc) as unknown as { ctx?: { store?: LibraryStore } } | undefined)?.ctx?.store;
  if (!store?.tabs.has(wc)) return;
  store.tabToWindow.set(wc, win);
  store.addWindow(win);
}

/** The parts of the library's tab store that moveTrackedTab uses. */
interface LibraryStore {
  tabs: Set<Electron.WebContents>;
  tabToWindow: WeakMap<Electron.WebContents, BaseWindow>;
  addWindow(win: BaseWindow): void;
}

/** Tell extensions which tab is now active in its window. */
export function markActiveTab(wc: Electron.WebContents) {
  const library = libraryOf(wc);
  if (library) syncing(() => library.selectTab(wc));
}

/** chrome.contextMenus items for a right-click in a tab. */
export function getExtensionContextMenuItems(wc: Electron.WebContents, params: Electron.ContextMenuParams): Electron.MenuItem[] {
  const library = libraryOf(wc);
  if (!library) return [];
  try {
    return library.getContextMenuItems(wc, params);
  } catch {
    // The library throws for webContents it does not track (e.g. the overlay).
    return [];
  }
}

/** The extensions loaded in `ses` (extensionSessionOf a window); none for null, a private window in memory. */
export function listExtensions(ses: Session | null = session.defaultSession): ExtensionInfo[] {
  if (!ses) return [];
  return ses.extensions.getAllExtensions().map((ext) => {
    const manifest = ext.manifest as { action?: unknown; browser_action?: unknown };
    return {
      id: ext.id,
      name: ext.name,
      version: ext.version,
      hasAction: Boolean(manifest.action || manifest.browser_action),
    };
  });
}

export async function removeExtension(id: string): Promise<void> {
  await uninstallInstalledExtension(id);
}
