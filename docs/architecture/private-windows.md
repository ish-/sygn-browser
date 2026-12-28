# Private windows (`src/main/privateBrowsing.ts`)

A private window works like Chrome's Incognito window: File → New Private Window, ⌘⇧N (`window.newPrivate`). Its pages run in a session kept in memory, and the window leaves nothing on disk: no history, no place in `session.json`, nothing on ⌘⇧T's file, no archive, no remembered permission or certificate decision, and no cookies, storage or cache in the profile.

## The session

- **In memory.** `privateSession()` is `session.fromPartition('sygn-private-<n>')`, without `persist:`, so Chromium writes nothing of it to `userData` (its `getStoragePath()` is `null`). Tested in `tests/e2e/private.test.ts`: after quit, no file of the profile holds the private page's cookie, `localStorage` value or address. The same scan finds the normal window's cookie and storage, so it does detect data on disk.
- **One session for all private windows**, as in Chrome: a site you sign in to in one private window is signed in in the others. When the last private window closes (`endPrivateSession`, from the window's `closed` in `main.ts`), the session's data is cleared (`clearData`, `clearCache`, `clearAuthCache`, `closeAllConnections`). The next private window gets a new partition, so nothing of the old one reaches it (tested). At quit nothing is cleared: the session goes with the process.
- **Only web pages.** `TabManager.initTabView` gives the private session to a private space's web tabs. Its `browser://` pages stay in the default session: they keep no site data, and their IPC and `crx://` icons need it. A popup (`window.open`) runs in its opener's session (tested on plain Electron 45.8). A typed address never loads in a `browser://` tab's own view: `navigateActiveTab` opens a new tab for it.
- **The default session's handlers**, installed on each private session as it is made (`onPrivateSession`):
  - permissions (`sitePermissions.ts`). Without a handler Electron grants every permission (tested: `Notification.requestPermission()` → `granted`);
  - downloads (`downloads.ts`);
  - screen sharing (`displayCapture.ts`);
  - the DNT, third-party cookie and image listeners (`syncWebRequestHandlers`). They cost nothing there: the private session has no extensions to lose `chrome.webRequest`.
- **No extensions.** Electron refuses to load one into a session in memory ("Extensions cannot be loaded in a temporary session", tested), so none runs in a private window. TabManager does not track a private space's tabs with the library (`trackTab`, `markActiveTab`; the library throws for a page of another session). `windowFor` in `extensions.ts` never gives an extension's new tab a private window. The title bar strip shows no extension icons there.

## The space

A private window shows a private space: a `TabManager` whose `SpaceInfo.private` is set (`isPrivate`), made by `makePrivateSpace` in `main.ts`. Its icon is 🕶️, and its colour `#3f3366` goes to the title bar strip and the page border, as a space's colour does ([spaces.md](spaces.md)). The strip also says "Private" before the title.

- **It stays in `allSpaces()`**, so IPC routing, the lifecycle (freeze and sleep), zoom and the task manager reach its tabs. It is left out of `session.json` (`saveSession`), out of the row and ⌃1 – ⌃9 of other windows (`listedSpaces` in `spaces.ts`), and out of ⌘P's and ⌘T's search across spaces (`otherSpacesTabs`).
- **One window, one space.** A private window's row shows its own space alone: no "+", no editor, no menu, and "Private window" for a name. `showSpace` refuses to show another space in a private window, or a private space elsewhere, with the toast "A private window shows no other space". This covers New Space and the row's "+" too (`newSpaceIn`). ⌃N in a private window still brings forward a window that already shows space N (not tested: a test window is never key). The task manager opens a tab of a hidden space from a private window in a new window.
- **Closing the window** removes the space. It is not offered to ⌘⇧T, and its pages close with the window.
- **Tabs move only between private windows.** `TabManager.moveTabTo` refuses a move between a private space and another, because a page cannot change its session. Move Tab to New Window from a private window opens a private window (tested). Move Tab to Other Window goes to the private window in front before this one (`previousWindow`). Open Link in New Window from a private page opens a private window (`openInNewWindow` gets the page; not tested, as the native menu is not driven by tests).
- **Links from other apps** (`openFromOtherApp`) never go to a private window, as in Chrome.

## What it leaves out, module by module

- **History:** `TabManager.recordVisit` skips a private space's visits (tested). The omnibar of a private window still suggests from the profile's history, which it only reads.
- **⌘⇧T:** a private window's closed tabs go onto a stack of their own in `closedTabs.ts` (`pushClosed(…, true)`). It lives in memory, holds 25 at most, and is emptied when the last private window closes. ⌘⇧T in a private window reopens from it alone, and ⌘⇧T elsewhere never does (tested).
- **Archive:** `archiveTab` refuses a private tab. Private tabs only freeze and sleep, in memory.
- **Permissions:** `privateDecisions` in memory, forgotten with the session. The prompt has no "Remember". A block remembered in the profile holds in a private window, and an Allow asks again (tested). This follows Chrome's incognito as remembered, not checked against Chrome. Private decisions are not listed on `browser://settings` or Site Settings.
- **Certificates:** a certificate accepted in a private window is kept in `privateExceptions` in `loadErrors.ts`, in memory, and holds for private pages only. The profile's exceptions hold there too. Not tested.
- **Downloads:** the files are saved as any (in Chrome too), and listed on `browser://downloads` of every window while the session lasts (`DownloadEntry.private`). They never go into `downloads.json`, and leave the list when the last private window closes, unless still running. Not tested.
- **Agents:** Share Tab with Agent refuses a private tab ("Tabs of a private window are not shared with agents", tested), and `open_tab` never opens in a private window (`targetManager` in `agentAccess.ts`; not tested).

Not done: the main process's log (stdout) still prints private tabs' URLs (`[TabManager] Initializing view for tab`), as it does every tab's. The app writes it nowhere itself, only a terminal that started it shows it.
