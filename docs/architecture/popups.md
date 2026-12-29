# Popup windows of web pages (`src/main/pagePopups.ts`)

`window.open` with a size (`width=400,height=300`) opens a small window over the page's, as sign-in and payment pages expect. Everything else a page opens is a tab: `window.open` without features, links to a new tab ([tabs.md](tabs.md#openers-and-popups)). An extension's action popup is another thing: `extensionPopup.ts`, [EXTENSIONS.md](../EXTENSIONS.md).

## What becomes one

`asksForPopupWindow` (`popupFeatures.ts`): Chromium's disposition is `new-window` and the features are not empty. Chromium decides which features ask for a popup (a size, `popup`, `toolbar=no` …). A Shift+click on a link is `new-window` too, without features, and opens a tab (not tested).

Only while its opener is the tab in front of a window. Opened by a page in the background, it is a tab, as before: a window would lie over another page.

## The window

- A browser window (`createWindow` with `popupOver`) and a child of the opener's: it stays over that window and moves with it. It shows a `TabManager` of its own with one tab, the webContents Chromium created (`TabData.adopt`), so `window.opener`, `postMessage` and named targets work, and the page goes through the code every tab's page does: extensions, passkeys, permission prompts, HTTP sign-in, error pages, agents (not tested one by one in a popup).
- That tab set is a space with `SpaceInfo.popup` (`isPopup`), made by `makePopupSpace` in `main.ts`, in the opener's session (a private window's too, tested) and its space's colour. It is in `allSpaces()`, but not in `session.json`, the row of spaces, ⌃1 – ⌃9, ⌘P's search, ⌘⇧T, or among the windows a tab or a link from another app goes to.
- The page gets the size it asked for (`pagePopupBounds`; at least 240 × 100, 500 × 600 without one), at `left`/`top` or over the middle of the opener's window, all of it on the screen. `window.resizeTo` and `moveTo`: not tested.
- The title bar strip is always pinned, and shows the address with Back, Forward and Reload alone: the page may pose as another, and there is room for little else. The title is in the tooltip.

## It goes with its opener

`TabManager` tells the module about the opener's tab:

- **Closes** when the page that opened it goes: another document commits in the tab (a link, the omnibar, back/forward, a reload, an error page), or the tab closes. At the commit, not at the navigation's start, where extension popups close: a download or a 204 leaves the page there. Not at a `pushState` either: the page that waits for the popup is still running. Chrome leaves the popup open in all these cases.
- **Hides** while the page is out of sight (`syncPagePopups`): another tab or space in front, or a panel of the overlay, which the popup would lie over. It shows again with the page. An extension's popup closes there; this one may hold a half-done sign-in whose code is in another tab.
- Moves over to the window its opener's tab or space moves to.
- A page with a popup window open is not put to sleep, frozen or archived (`hasPagePopups` in `tabLifecycle.ts`; not tested): the popup would close with it.

A window takes its child windows down with it without their `close` event (measured on macOS, Electron 45.8), which left the popup's tab set behind and its page's `destroyed` handler on a destroyed window. So a window that closes lets go of its popups first (`releasePagePopups`), and they close as their openers' pages do. The popups of a space the window no longer shows stay, hidden, until another window shows that space.

## What opens from it

The window keeps its one page. A link to a new tab, Site Settings, a dropped file or `chrome.tabs.create` there opens in the tab set of the page that opened the popup, through other popups (`popupHost`), with that page's tab as the opener. A popup of its own is a window over it, which hides and closes with it.

Commands (`runCommand`) act on the popup's page where they can (`IN_POPUP`: Close Tab, Reload, Find, Copy URL …); those about tabs, spaces and panels run in the opener's window (⌘T, ⌘P). Those that would change the opener's tab instead of the popup's only say "Not in a popup window" (`NOT_IN_POPUP`: ⌘L, Pin Tab …).

## Tests

`tests/e2e/popups.test.ts` (the size, the strip, closing, hiding, moving, the session, private windows) and `tests/unit/popupFeatures.test.ts`. A test window is on no screen, so hiding is checked by the calls to `hide()` and `showInactive()`. Not tested: a real sign-in or payment, a window in full screen, an agent working in a popup that is hidden, Windows and Linux.
