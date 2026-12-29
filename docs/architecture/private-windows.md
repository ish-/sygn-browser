# Private windows (`src/main/privateBrowsing.ts`)

A private window works like Chrome's Incognito window: File → New Private Window, ⌘⇧N (`window.newPrivate`). Its pages run in a session of its own kept in memory, and the window leaves nothing on disk: no history, no place in `session.json`, nothing on ⌘⇧T's file, no archive, no remembered permission or certificate decision, and no cookies, storage or cache in the profile.

## The session

- **In memory.** `newPrivateSession()` is `session.fromPartition('sygn-private-<n>')`, without `persist:`, so Chromium writes nothing of it to `userData` (its `getStoragePath()` is `null`). Tested in `tests/e2e/private.test.ts`: after quit, no file of the profile holds the private page's cookie, `localStorage` value or address. The same scan finds the normal window's cookie and storage, so it does detect data on disk.
- **A session per window.** ⌘⇧N always makes a new session, under a new partition name: a site signed in to in one private window is not signed in in another, and its cookies and storage cannot link the two (tested). Safari goes further and keeps each private tab apart ("Browsing initiated in one tab is isolated from browsing initiated in another tab", [Apple](https://support.apple.com/guide/safari/browse-privately-ibrw1069/mac)); Chrome and Firefox share one session among all private windows (from memory, not checked).
- **A window split off from a private window keeps its session**, since its pages come from there: Move Tab to New Window (tested) and Open Link in New Window (not tested). The space holds its session (`TabManager.privateSession`, given to `makePrivateSpace` in `main.ts`), and a tab moves only between spaces of one session.
- **The session ends with its last window** (`endPrivateSession`, from the window's `closed` in `main.ts`): its data is cleared (`clearData`, `clearCache`, `clearAuthCache`, `closeAllConnections`), and what its windows left in memory goes (`onPrivateSessionEnd`). The other private windows keep theirs (tested). At quit nothing is cleared: the sessions go with the process.
- **Only web pages.** `TabManager.initTabView` gives the space's private session to its web tabs. Its `browser://` pages stay in the default session: they keep no site data, and their IPC and `crx://` icons need it. A popup (`window.open`) runs in its opener's session (tested on plain Electron 45.8). A typed address never loads in a `browser://` tab's own view: `navigateActiveTab` opens a new tab for it.
- **The default session's handlers**, installed on each private session as it is made (`onPrivateSession`):
  - permissions (`sitePermissions.ts`). Without a handler Electron grants every permission (tested: `Notification.requestPermission()` → `granted`);
  - downloads (`downloads.ts`);
  - screen sharing (`displayCapture.ts`);
  - the DNT, third-party cookie and image listeners (`syncWebRequestHandlers`, over `livePrivateSessions()`). They cost nothing there: a private session has no extensions to lose `chrome.webRequest`.
- **No extensions.** Electron refuses to load one into a session in memory ("Extensions cannot be loaded in a temporary session", tested), so none runs in a private window. TabManager does not track a private space's tabs with the library (`trackTab`, `markActiveTab`; the library throws for a page of another session). `windowFor` in `extensions.ts` never gives an extension's new tab a private window. The title bar strip shows no extension icons there.

## The space

A private window shows a private space: a `TabManager` whose `SpaceInfo.private` is set (`isPrivate`), made by `makePrivateSpace` in `main.ts`. Its icon is 🕶️, and its colour `#3f3366` goes to the title bar strip and the page border, as a space's colour does ([spaces.md](spaces.md)). The strip also says "Private" before the title.

- **It stays in `allSpaces()`**, so IPC routing, the lifecycle (freeze and sleep), zoom and the task manager reach its tabs. It is left out of `session.json` (`saveSession`), out of the row and ⌃1 – ⌃9 of other windows (`listedSpaces` in `spaces.ts`), and out of ⌘P's and ⌘T's search across spaces (`otherSpacesTabs`).
- **One window, one space.** A private window's row shows its own space alone: no "+", no editor, no menu, and "Private window" for a name. `showSpace` refuses to show another space in a private window, or a private space elsewhere, with the toast "A private window shows no other space". This covers New Space and the row's "+" too (`newSpaceIn`). ⌃N in a private window still brings forward a window that already shows space N (not tested: a test window is never key). The task manager opens a tab of a hidden space from a private window in a new window.
- **Closing the window** removes the space. It is not offered to ⌘⇧T, and its pages close with the window. The session ends if no other window has it.
- **Tabs move only between the windows of one session.** `TabManager.moveTabTo` refuses a move between spaces of different sessions (`privateSession`): a private window and another, or two private windows that ⌘⇧N made (tested), because a page cannot change its session. Move Tab to New Window from a private window opens a private window of the same session (tested), and the tab can move back (tested: the window it leaves closes, and the session stays). Move Tab to Other Window goes to the window of the same session in front before this one (`previousWindow`). Open Link in New Window from a private page opens a private window of its session (`openInNewWindow` gets the page, and looks up its space; not tested, as the native menu is not driven by tests).
- **Links from other apps** (`openFromOtherApp`) never go to a private window, as in Chrome.

## What it leaves out, module by module

- **History:** `TabManager.recordVisit` skips a private space's visits (tested). The omnibar of a private window still suggests from the profile's history, which it only reads.
- **⌘⇧T:** a private window's closed tabs go onto its session's own stack in `closedTabs.ts` (`pushClosed(…, privateSession)`). It lives in memory, holds 25 at most, and goes when the session ends. ⌘⇧T in a private window reopens from its session's stack alone: never from the profile's, nor from another private window's (tested).
- **Archive:** `archiveTab` refuses a private tab. Private tabs only freeze and sleep, in memory.
- **Permissions:** each private session's decisions (`PrivateScope` in `sitePermissions.ts`) are kept in memory and forgotten with it. The prompt has no "Remember". A block remembered in the profile holds in a private window, and an Allow asks again (tested). This follows Chrome's incognito as remembered, not checked against Chrome. Private decisions are not listed on `browser://settings` or Site Settings.
- **Certificates:** a certificate accepted in a private window is kept in `privateExceptions` in `loadErrors.ts`, in memory, and holds for the pages of that session only. The profile's exceptions hold there too. Not tested.
- **Downloads:** the files are saved as any (in Chrome too), and listed on `browser://downloads` of every window while their session lasts (`DownloadEntry.private`); Retry downloads again in that session. They never go into `downloads.json`, and leave the list when their session ends, unless still running. Not tested.

## Agents

A private window's tabs are shared with agents as any ([AGENT_MCP.md](../AGENT_MCP.md)): Share Tab with Agent, or Allow in an agent's prompt. The agent then works with that window's cookies and logins (tested: it reads the private page's cookie, not the profile's). `open_tab` opens in the window in front, a private one too, and its prompt then says "in a new tab of this private window". With no window focused (the user is in the agent's terminal) it opens in a window that is not private, if there is one (`targetManager` in `agentAccess.ts`; not tested).

Not done: the main process's log (stdout) still prints private tabs' URLs (`[TabManager] Initializing view for tab`), as it does every tab's. The app writes it nowhere itself, only a terminal that started it shows it.
