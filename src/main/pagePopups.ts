/**
 * Popup windows of web pages: window.open with a size (popupFeatures.ts), as sign-in and payment
 * pages call it. Each is a small browser window (createWindow in main.ts) over the window of the
 * page that opened it, with a tab set of its own that holds the popup's page alone
 * (SpaceInfo.popup): the page has all a tab's page has, extensions, permissions and agents too.
 * window.open without a size, and links to a new tab, open tabs. See docs/architecture/popups.md.
 *
 * A popup belongs to the page that opened it, its opener. It closes when that page goes: another
 * document in its tab, a reload, its tab closed. It hides while the page is out of sight: another
 * tab or space in front, or a panel of the overlay, which the popup would cover.
 *
 * This module keeps the list; TabManager says when an opener goes, hides or shows.
 */
import { screen, type BrowserWindow, type Rectangle, type WebContents } from 'electron';
import { pageBorderWidth } from './pageBorder';
import type { PopupFeatures } from './popupFeatures';
import type { TabManager } from './TabManager';
import { titleBarInset } from './windowControls';

interface PagePopup {
  opener: WebContents;
  win: BrowserWindow;
  /** The opener is in sight. */
  wanted: boolean;
  shown: boolean;
}

/** In the order they opened: a popup's own popups after it. */
const popups = new Set<PagePopup>();

/** A page's window.open for a popup window. */
export interface PagePopupRequest {
  /** The page that called it, and the tab set it is in, shown in a window. */
  opener: WebContents;
  from: TabManager;
  /** The webContents Chromium created for the popup. */
  page: WebContents;
  url: string;
  features: string;
}

let open: ((request: PagePopupRequest) => void) | null = null;

/** main.ts, which makes the windows. */
export function onPagePopup(handler: (request: PagePopupRequest) => void) {
  open = handler;
}

export function openPagePopup(request: PagePopupRequest) {
  if (!open) throw new Error('Sygn: no handler for popup windows');
  open(request);
}

/** `win`, not shown yet, is a popup of `opener`: it shows now, and goes with its opener. */
export function trackPagePopup(opener: WebContents, win: BrowserWindow) {
  const popup: PagePopup = { opener, win, wanted: true, shown: true };
  popups.add(popup);
  const openerGone = () => closePagePopups(opener);
  opener.once('destroyed', openerGone);
  win.once('closed', () => {
    popups.delete(popup);
    if (!opener.isDestroyed()) opener.off('destroyed', openerGone);
  });
  win.show();
}

/** Whether the page has a popup window open: it is not put to sleep then (tabLifecycle.ts). */
export function hasPagePopups(opener: WebContents): boolean {
  for (const p of popups) if (p.opener === opener) return true;
  return false;
}

/** The page has gone: its popup windows go too, and theirs with them. */
export function closePagePopups(opener: WebContents) {
  for (const p of [...popups]) if (p.opener === opener && !p.win.isDestroyed()) p.win.close();
}

/**
 * `win` is closing. A window takes its child windows down with it without their 'close' (measured,
 * macOS), and their tab sets stayed behind: the popups over it let go of it first. Those whose
 * opener goes with the window then close as it does; those of a space the window no longer shows
 * stay hidden until another window shows it.
 */
export function releasePagePopups(win: BrowserWindow) {
  for (const p of popups) if (!p.win.isDestroyed() && p.win.getParentWindow() === win) p.win.setParentWindow(null);
}

/** The page's popup windows show over `parent`, the window it is in front of; null: they hide until it is in sight again. */
export function showPagePopups(opener: WebContents, parent: BrowserWindow | null) {
  let changed = false;
  for (const p of popups) {
    if (p.opener !== opener || p.win.isDestroyed()) continue;
    // Its tab moved to another window, or its space did
    if (parent && p.win.getParentWindow() !== parent) p.win.setParentWindow(parent);
    if (p.wanted !== !!parent) changed = true;
    p.wanted = !!parent;
  }
  if (changed) apply();
}

/** Show and hide: a popup of a popup only shows while that one does. */
function apply() {
  const shown = new Map<BrowserWindow, boolean>();
  for (const p of popups) {
    if (p.win.isDestroyed()) continue;
    const parent = p.win.getParentWindow();
    const show = p.wanted && (!parent || shown.get(parent) !== false);
    shown.set(p.win, show);
    if (p.shown === show) continue;
    p.shown = show;
    // The keyboard stays with the page that came in front.
    if (show) p.win.showInactive();
    else p.win.hide();
  }
}

/** The page's size when window.open names none (`popup` alone). */
const DEFAULT_SIZE = { width: 500, height: 600 };
/** The smallest page: the strip still has room for its buttons and the start of an address. */
const MIN_SIZE = { width: 240, height: 100 };

const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, n)));

/**
 * The popup window's bounds: the page gets the size it asked for, below the strip and inside the
 * page border, where it asked, else over the middle of `parent`; all of it on the screen.
 */
export function pagePopupBounds(win: BrowserWindow, parent: BrowserWindow, features: PopupFeatures): Rectangle {
  const border = 2 * pageBorderWidth(win);
  let width = Math.max(MIN_SIZE.width, features.width ?? DEFAULT_SIZE.width) + border;
  let height = Math.max(MIN_SIZE.height, features.height ?? DEFAULT_SIZE.height) + border + titleBarInset(win);
  const over = parent.getBounds();
  const x = features.left ?? over.x + (over.width - width) / 2;
  const y = features.top ?? over.y + (over.height - height) / 2;
  const area = screen.getDisplayMatching({ x: Math.round(x), y: Math.round(y), width, height }).workArea;
  width = Math.min(width, area.width);
  height = Math.min(height, area.height);
  return {
    x: clamp(x, area.x, area.x + area.width - width),
    y: clamp(y, area.y, area.y + area.height - height),
    width,
    height,
  };
}
