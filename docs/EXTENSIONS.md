# Web Extensions

Status as of 2026-12-16. Chrome extensions are supported: install from the Chrome Web Store,
content scripts, MV3 service workers, `chrome.tabs`/`chrome.windows` wired to our tab model, and
action popups behind a keyboard overlay. Request blocking by filter lists (uBlock Origin Lite) does
not work yet, because of an upstream Electron bug; see [Known gaps](#4-known-gaps).

Items marked *(unverified)* come from docs, PRs or reading code, not from running them here.

---

## 1. Stack

| Piece | Version | Role |
|---|---|---|
| Electron | 45.8 (Chromium 156) | `session.extensions` loader, native subset of `chrome.*`, MV3 service workers |
| [`electron-chrome-extensions`](https://github.com/samuelmaddock/electron-browser-shell/tree/master/packages/electron-chrome-extensions) | 4.10.0, MIT | `chrome.tabs`, `windows`, `action`, `contextMenus`, `cookies`, `notifications`, `webNavigation`, popups |
| [`electron-chrome-web-store`](https://github.com/samuelmaddock/electron-browser-shell/tree/master/packages/electron-chrome-web-store) | 0.13.0, MIT | "Add to Chrome" on chromewebstore.google.com, unpack to `userData/Extensions/`, load at startup. Its auto-update is off (`autoUpdate: false`): it installed every update unasked and verified no signature; see Updates in §2 |

Why Electron ≥ 45.1: MV3 service workers only receive extension events from 45.1.0
([electron#55154](https://github.com/electron/electron/pull/55154)). Service worker preload
scripts, which the library builds on, arrived in 35 ([electron#44411](https://github.com/electron/electron/pull/44411)).

`electron-chrome-extensions` was GPL-3.0 or a paid Patron license until 2026-10-25, when it
switched to MIT (commit `62d7a6a` in samuelmaddock/electron-browser-shell).

---

## 2. How it is wired

| File | What it does |
|---|---|
| `src/main/extensions.ts` | Creates `ElectronChromeExtensions` and `installChromeWebStore` on `session.defaultSession`. Maps library hooks to `TabManager`. Install confirmation dialog. `crx://` protocol for icons. Exposes `trackTab`, `markActiveTab`, `listExtensions`, `removeExtension`, `getExtensionContextMenuItems`, `openPopupWindow`. |
| `src/main/extensionCommands.ts` | `chrome.commands`: manifest shortcuts, or the keys the user gave them (`userData/extension-shortcuts.json`), as items of the **Extensions** application menu; `_execute_action` opens the popup, other commands go to `commands.onCommand`; fills in `commands.getAll`. See §2 below. |
| `src/main/extensionInstallEvents.ts` | `chrome.runtime.onInstalled`, which Electron never fires: `install` for an extension id not seen before, `update` with `previousVersion` for a new version. Versions seen are kept in `userData/extension-installs.json`. See §2 below. |
| `src/main/extensionOmnibox.ts` | `chrome.omnibox`, which neither Electron nor the library has: an extension's `omnibox.keyword` (Raindrop.io: `rd`) is a shortcut in the omnibar, or with none set by the user its rows come into every search; the router's handlers for `setDefaultSuggestion` and `suggest`, IPC `omnibox:start`, `input`, `enter`, `cancel` for the omnibar. See §2 below. |
| `src/main/extensionLocale.ts` | `__MSG_key__` lookup in an extension's `_locales`, for names and command descriptions. |
| `src/main/extensionIcons.ts` | `action.setIcon({ path })` given as the extension's own URLs (`runtime.getURL()`): turned into paths inside the extension before the library's handler sees them, which otherwise finds no file and serves an empty icon. One-tone icons come inverted where the title bar strip would hide them (`iconInk.ts`, [title-bar.md](architecture/title-bar.md#colours)). |
| `src/main/installedExtensions.ts` | Backend of `browser://extensions`: details of every installed extension, on/off, uninstall (also used by the overlay), options page, show in folder. Sends `extensions:changed` to internal pages on every load/unload. |
| `src/main/extensionUpdates.ts` | Updates: asks the Web Store's update server, offers newer versions on the page, installs one when asked or by the extension's Auto-update option. State in `userData/extension-updates.json`, packages in `userData/Extension Updates/`. See Updates below. |
| `src/main/crx.ts` | CRX3 verification as Chrome does it (developer and Web Store signatures) and a zip reader that refuses paths outside the target folder. |
| `src/main/extensionSiteAccess.ts` | Site access ("This Can Read and Change Site Data"): the saved choice (`userData/extension-site-access.json`), the default (a click for extensions that ask for every site), grants of a click until quit, site rules typed on the page, and the narrowed `manifest.json` each load gets (`prepareOnLoad`, `prepareManifest`), content scripts kept off search results pages included. See Site access and Search results pages below. |
| `src/main/extensionAsk.ts` | Ask mode of site access: on the main-frame navigation of a window's active tab, a question for each extension in Ask mode that wants the page's site and may not read it (`promptToast.ts`); For a Day / Always grant it, Not Now keeps it quiet there until quit. See Site access below. |
| `src/main/extensionPermissions.ts` | API permissions taken from an extension on the page and whether it may run on search results pages (`userData/extension-permissions.json`), left out of the `manifest.json` `prepareManifest` writes; `enforceLibraryPermissions` makes the library's router refuse `cookies`, `contextMenus`, `notifications` and `webNavigation` to an extension whose loaded manifest lacks them. See Permissions below. |
| `src/main/extensionMenu.ts` | An extension's right-click menu (title bar icon, overlay row), which replaces the library's; changing site access from the menu or the page (reload of the extension, from the menu also of the page in front); the grant of a click on a restricted extension. |
| `src/main/extensionVisibility.ts` | Extensions hidden from the title bar strip (`userData/extension-title-bar.json`): Hide from Title Bar in the menu, In title bar on the page. |
| `src/main/extensionPopup.ts` | Action popups as small windows with the browser's title bar strip (see Popups below). |
| `src/main/popupTitleBarPage.ts` | The popups' strip: the extension's icon and name in the `titleBarColor` colours. |
| `src/main/TabManager.ts` | `initTabView` calls `trackTab` for every tab view (internal pages too, so there is always an active tab). `switchToTab` calls `markActiveTab`. `closeTab(id)` clears state before closing the view. `openTabForExtension`, `switchToTabByWebContentsId`, `closeTabByWebContentsId` serve `chrome.tabs.create/update/remove`. UI mode `'extensions'`. |
| `src/main/main.ts` | Awaits `setupExtensions` before any window is created, so content scripts reach restored tabs. `createWindowWithUrls` serves `chrome.windows.create`. IPC `extensions:list`, `extensions:remove`, `extensions:open-popup`, `extensions:click`, `extensions:menu`, `show-extensions`, and for the page `extensions:installed`, `set-enabled`, `uninstall`, `open-options`, `show-in-folder`, `updates`, `check-updates`, `install-update`, `set-auto-update`, `set-site-access`, `add-site`, `remove-site`, `set-hidden`. Menu item **Extensions** on `Cmd+Shift+E`. **Close Tab** (`Cmd/Ctrl+W`) closes a tab in a browser window and closes any other window (popups) outright. |
| `src/main/contextMenu.ts` | Appends `chrome.contextMenus` items to the tab context menu. |
| `src/preload/preload-ui.ts` | Calls `injectBrowserAction()`, which exposes `window.browserAction` (action state, badges, `activate`). Bridge methods `showExtensions`, `extensionsList`, `extensionsOpenPopup`, `extensionsRemove`; for the page `extensionsInstalled`, `extensionsSetEnabled`, `extensionsUninstall`, `extensionsUpdate`, `extensionsOpenOptions`, `extensionsShowInFolder`, `onExtensionsChanged`. |
| `src/preload/preload-extension-compat.ts` | Session preload for service workers and `chrome-extension://` pages: aliases `browser` to the patched `chrome`, forwards `runtime.lastError`, makes `runtime.onInstalled` an event of the library's router (see §4), and gives an extension with `omnibox.keyword` a `chrome.omnibox` (see §2). |
| `src/renderer/components/Extensions/` | The overlay. |
| `src/renderer/components/ExtensionsPage/` | The `browser://extensions` page. |

Things to know when changing this code:

- **Tab ID = `webContents.id`.** The library keeps its own tab store keyed by `WebContents`.
- **Echo guard.** The library calls our `selectTab` hook whenever its active tab changes, including
  when we told it. `extensions.ts` ignores the hook while it is inside its own `addTab`/`selectTab`
  call (`syncDepth`).
- **Closing.** The library listens for `destroyed` on tabs and then calls our `removeTab` hook.
  `closeTab` removes the tab from our maps first, so that second call finds nothing. The echo cannot
  close a tab whose page was destroyed from elsewhere (a popup's `window.close()`): `view.webContents`
  is `undefined` by then and the lookup finds nothing. `TabManager`'s own `destroyed` handler,
  registered before `trackTab`, does.
- **No always-on `session.webRequest` listeners.** Any listener disables `chrome.webRequest` and
  `declarativeNetRequest` for all extensions (electron/electron#55700; see §4, Request blocking).
- **Lazy tabs are invisible.** A restored tab has no `WebContents` until first shown, so
  `chrome.tabs.query` does not see it.
- **Popups** are our own child `BrowserWindow`s (`extensionPopup.ts`), not the library's frameless
  `PopupView`. They are frameless, like browser windows, with a 28 px strip in the title bar's
  colours (setting `titleBarColor`; "Match page" takes the popup page's own colour): traffic lights
  on macOS, a close button elsewhere, and the extension's icon and name, which is also the window's
  title. The page is a `WebContentsView` below the strip. They can be dragged by the strip, take the
  page's preferred size (clamped to Chrome's 25–800 × 25–600) and close with `Cmd/Ctrl+W`, the close
  button or the page's `window.close()`. Unlike Chrome they stay open on blur. One window per
  extension; activating it again brings it forward. Such windows have no `TabManager`; the Close Tab
  handler in `commands.ts` closes them with `win.close()`. The strip (`popupTitleBarPage.ts`) takes
  its colours from `STRIP_COLOR_CSS` / `STRIP_COLOR_SCRIPT` of `titleBarPage.ts` and `titleBarColor` /
  `onTitleBarColorChange` of `windowControls.ts`; it takes the keyboard as in a browser window, and
  `extensionPopup.ts` hands it to the page. The page's `window.close()` destroys its webContents,
  which closes the window; closing the window closes the page.
  Opened from a window whose title bar and page border are both dark (`frameIsDark` in
  `windowControls.ts`; the title bar alone without a border), the page gets
  `prefers-color-scheme: dark` in a light system too, from its first paint and until it closes
  (`Emulation.setEmulatedMedia` through the popup's own debugger, `preferDarkScheme`). On a light
  title bar it keeps the system's scheme. Tested in `tests/e2e/extensionTheme.test.ts`.
  - A popup belongs to the page it was opened over and closes when that page goes
    (`TabManager.closeExtensionPopups` → `closePopupsOver`): the tab in front starts to load another
    document (a link, the omnibar, back/forward, a reload, one the extension itself asks for too),
    another tab or space comes in front of the window, or the page opens another page of its own
    (`pushState`, back/forward within the document). Not at a `replaceState` or a change of the
    fragment alone, nor for what background tabs do. It closes as the load starts, so a popup opened
    while a page loads stays. Tested in `tests/e2e/extensionPopup.test.ts`.
  - Overlay `Enter` → `extensionsOpenPopup` → `openPopupWindow`, which accepts only a page of that
    same extension, then opens the window below the palette's top-left corner.
  - `chrome.action.openPopup()` from an extension still makes the library create its `PopupView`.
    The `browser-action-popup-created` handler makes it transparent, takes the URL on `did-navigate`,
    destroys it and opens ours (no anchor, so it lands where the OS puts it). The library then logs
    `ERR_FAILED` for the aborted load; that is expected.
- **Off is a folder.** Electron has no disabled state, only loaded or not. Turning an extension off
  unloads it and moves `userData/Extensions/<id>` to `userData/Disabled Extensions/<id>`; on moves it
  back, loads it and starts its MV3 worker, as the Web Store loader does at startup. The loader reads
  only `Extensions/`, so an extension that is off never runs, not even at startup, and is not
  auto-updated. If the Web Store installs it again while it is off, the fresh copy wins and the old
  one is deleted (`extension-loaded` listener). Uninstall through `uninstallInstalledExtension`
  (the overlay's `removeExtension` does), so the disabled copy and an open popup go too.
- **Keyboard shortcuts (`chrome.commands`).** The library only lists them (`getAll`, with an empty
  shortcut) and never fires `onCommand`. `extensionCommands.ts` reads `commands.*.suggested_key`
  (per platform, `Ctrl` = ⌘ on macOS, `MacCtrl` = Control), and `setupMenu` adds an **Extensions**
  menu with every command, rebuilt on each load/unload. A shortcut is bound only if no menu item of
  ours, no default key of a menu role and no overlay key (`OVERLAY_KEYS`, kept by hand like
  `hotkeyGroups.ts`) has it; then the keys the user gave commands come first, then the suggested
  ones, each in load order; the page shows who has it otherwise. The user's keys
  (`extension-shortcuts.json`, `{ id: { command: "Command+Shift+L" | null } }`) are recorded on
  `browser://extensions` with the recorder of browser://settings → Keyboard Shortcuts
  (`recordKeys`, see [commands.md](architecture/commands.md)): `setExtensionShortcut` refuses keys
  of our menu and the overlays, naming the item ("New Tab", "Copy"), and takes keys from another
  extension command, which then has none (one the user gave them to is set to `null`; one that had
  them as suggested keys loses to the user's). Keys equal to the suggested ones drop the entry;
  uninstalling drops the extension's entries. Only extensions that are on can be given keys, as in
  Chrome's chrome://extensions/shortcuts. `_execute_action` opens the popup below the window's top-right corner
  (or fires `action.onClicked`), and the same keys on that popup close it. Other commands are sent as
  `commands.onCommand(name, tab)` through the library's internal `ctx.router.sendEvent`, which wakes a
  stopped worker. That and `api.commands.commandMap` (for `getAll`) are not public API; they are
  checked when used, and a library update that changes them stops the commands with a logged error.
  Shortcuts are app-local menu accelerators, so `global: true` is ignored. When the user later
  gives one of our commands keys an extension has, ours wins and the page shows the extension's as
  taken by Sygn.
- **`runtime.onInstalled`.** Electron adds extensions without Chromium's install step, so the
  native event never fires (nor does `onStartup`). `extensionInstallEvents.ts` compares each loaded
  extension with `extension-installs.json` (id → version): an unknown id gets
  `{ reason: 'install' }`, another version `{ reason: 'update', previousVersion }`; turning an
  extension off and on gets nothing, as in Chrome. An extension whose folder is gone 5 s after it
  unloads (uninstalled) is forgotten, so installing it again is an install. The event is sent through
  the library's internal `ctx.router.sendEvent` once the extension has a listener in the router
  (`router.listeners`, polled for up to 15 s after the load). `preload-extension-compat.ts` gives it
  one: on the library's copy of `chrome.runtime` it replaces `onInstalled` with an event that
  subscribes through `crx-add-listener`, as the library's own events do. The native event gets no
  listeners, so it cannot be delivered twice if Electron starts firing it. The first run without the
  file records what is installed and fires nothing (see §4).
- **`chrome.omnibox`.** An extension whose manifest names `omnibox.keyword` gets that shortcut in
  the omnibar, as in Chrome (and is listed on browser://settings → Search Engines, Extensions): the
  shortcut, then Tab (setting `searchKeywordTrigger`; Space too with `space`), puts a chip with
  the extension's icon and name in front of the text, Backspace at the start takes it out. The
  extension hears `onInputStarted`, `onInputChanged(text, suggest)` on every change (not the empty
  text it starts with), `onInputEntered(text, disposition)` with the typed text or the chosen row's
  `content`, and `onInputCancelled` when the omnibar leaves the shortcut or closes without Enter.
  The disposition is `currentTab` from ⌘L, `newForegroundTab` from ⌘T and from ⌘L on a `browser://`
  page, `newBackgroundTab` with ⌘Enter, a ⌘-click or a middle click (Ctrl elsewhere); the extension
  then opens what it likes with `chrome.tabs`. The first row is the typed text
  with `setDefaultSuggestion`'s description (`%s` → the text), then the rows `suggest` gave, their
  `<url>`, `<match>` and `<dim>` drawn (parsed as XML, `src/renderer/search/omniboxDescription.ts`).
  `preload-extension-compat.ts` makes the API: its events are of the router's kind, as `onInstalled`
  is, its calls (`setDefaultSuggestion`, and `suggest` with the request id main sent along with the
  text) go to handlers `extensionOmnibox.ts` registers on the router (`ctx.router.handle`, not public
  API) before any extension loads. The library ends its preload with `Object.freeze(chrome)`, but the
  global binding is writable, so `chrome` becomes a frozen copy with `omnibox` added; the copy holds
  the same API objects. Main starts a stopped worker and waits up to 3 s for its listener; only the
  answer to the latest text counts, and one that takes more than 8 s is dropped.

  The shortcut is the user's to change on browser://settings → Search Engines (a row's menu: Edit
  Shortcut…, its own shortcut back, Suggest in Every Search), saved as `searchExtensionKeywords` in
  settings.json and applied in `searchEnginesInfo`. An extension left without one gets, unasked,
  every search typed in the omnibar with a run of 3 characters without a space (`MIXED_MIN_RUN`,
  `mixedQuery` in `Omnibar.tsx`) that the default engine would search (no address, path or
  engine shortcut), 150 ms after typing stops: `onInputStarted` once per omnibar, `onInputChanged`,
  and `onInputCancelled` when the omnibar closes unless Enter went to it. Its first 4 rows, without
  those history already lists, are ranked with history and the search engine's suggestions
  (`src/renderer/search/omniboxRank.ts`: 850 for its first, 30 less for each next; never the top
  row, which Enter takes); they stay until its next answer. This is ours: Chrome has no such mode, and the extension cannot
  tell it from its shortcut.
- **Packaging.** Both packages are `external` in `vite.main.config.ts`. They locate their session
  preload scripts with `require.resolve`, so `node_modules` must ship with the app *(unverified: the
  app is not packaged yet)*.

### Updates (`extensionUpdates.ts`, `crx.ts`)

An update is offered, not installed. A hijacked developer account or a sold extension reaches its
users through an update signed correctly, so no signature check stops it; time and a look at what
the update asks for do.

- **Check.** 30 s after startup, then whenever 5 h have passed (a 30-min timer looks, since timers
  stop while the Mac sleeps), and from **Check for updates**. One POST to
  `update.googleapis.com/service/update2/json` for every extension with the Web Store's
  `update_url`, loaded from `Extensions/` or off in `Disabled Extensions/`, sent without `version`
  (the server then always answers with its newest version). Through Node's `fetch`, as the library
  did, not the session, which extensions can observe and block. Extensions that are off are asked
  about for Google's verdicts only: they are offered no update.
- **Offer.** A newer version is downloaded at once into `Extension Updates/<id>_<version>.crx` and
  checked: size and `hash_sha256` from the server's answer, then every CRX3 proof (RSA and ECDSA)
  over the signed data and the archive, the developer's key (its hash is the ID) and the Web Store's
  publisher key (`kPublisherKeyHash` of Chromium's `crx_verifier.cc`) both required. Its
  `manifest.json` must carry the offered version, and is compared with the installed one: new
  `permissions`, `optional_permissions`, `host_permissions`, `optional_host_permissions`, content
  script `matches` and `externally_connectable` matches are listed as what the update adds. The date
  a version was first offered is kept; it restarts when the offered version changes. At every check
  the extension's Web Store listing is read too, for the data it handles (see Data it handles).
- **Install.** **Update to X** on the card, or Auto-update (below). The package is verified again,
  unzipped into `Extension Updates/`, `manifest.key` set to the developer key (as the library does,
  so the unpacked extension keeps its ID), moved to `Extensions/<id>/<version>_0`, the old version
  unloaded, the new one loaded with its MV3 worker started (`loadAndStart`), the old folder deleted.
  If the new one fails to load, the old one is loaded again. `withExtensionLock` keeps the on/off
  switch away meanwhile. `extensionInstallEvents.ts` then sends `runtime.onInstalled` `update`.
- **Auto-update**, a choice per extension (`AutoUpdateMode`), **No auto-update** by default:
  - **Auto-update after N days** (`wait`): at a check, an offer installs itself when the store still
    offers that same version and first offered it at least `extensionsMinimumReleaseAge` days ago
    (browser://settings → Privacy & Security, default 10, 0–365). An extension that ships every day
    therefore never updates by itself.
  - **Auto-update** (`now`): at the check that offers it, once downloaded and verified; choosing it
    installs an offer that is ready at once.
  - Neither installs an update that adds anything, one whose listing names a kind of data the user
    did not agree to or could not be read, or one of an extension Google flags: those wait for
    **Update to X**. Saved as `autoUpdate` (wait) and `autoUpdateNow` in
    `extension-updates.json`; a file from before has only `autoUpdate`, read as `wait`.
- **Google's verdicts** (`applyVerdicts`). The same answer carries Omaha attributes, acted on as
  Chrome does (`chrome/browser/extensions/omaha_attributes_handler.cc`, `ExtensionRegistrar`'s
  `OnBlocklistStateAdded` / `OnGreylistStateAdded` / `…Removed`):
  - `_malware` turns the extension off, and `extensions:set-enabled` refuses to turn it on while the
    verdict stands (`assertMayEnable`; the page greys the switch out). An extension the user had
    turned off stays off and is locked the same way.
  - `_policy_violation`, `_potentially_uws`: a verdict not acted on yet turns the extension off once,
    and all current ones count as acted on (`actedOn`, Chrome's acknowledged states). The user may
    turn it on again, and the same verdicts leave it alone; once none is left they are forgotten, so a
    later one turns it off again.
  - What was turned off (`turnedOff`) comes back on when Google drops every verdict that held it,
    unless the user switched it meanwhile (`extensionSwitchedByUser` clears the record).
  - `error-unknownApplication` (an ID the store does not know) is only shown on the card.
- **Title bar.** While an update is ready or an extension is flagged (malware, or off because of
  Google), the strip shows a button left of Search Tabs (`setExtensionNotice` in
  `windowControls.ts`, action `extension-notice`): an arrow with a blue dot, or a shield with a red
  dot when Google flagged something; its tooltip counts both. It opens `browser://extensions`,
  which lists those extensions first.

### Data it handles (`extensionPrivacy.ts`, `privacyPractices.ts`)

Chrome shows a listing's **Privacy practices** on the Web Store page and asks nothing about them;
Sygn makes them part of the consent to install and to update. The listing
(`chromewebstore.google.com/detail/<id>?hl=en`, through Node's `fetch`, without the profile's
cookies, 10 s at most) is rendered on the server; its class names are generated, so
`parsePrivacyPractices` goes by its English text: the developer's statement ("has disclosed that it
will not collect or use your data", or "has disclosed the following information…"), the kinds of
data after "… handles the following:" up to **See details**, and the list after "This developer
declares that your data is". An ID the store does not have redirects to its front page: "not in the
Web Store". A page where none of it is found (a listing taken down shows an empty shell), or where
"handles the following" has no kind under it, reads as nothing, never as "collects nothing".

- **Install.** `confirmInstall` reads the listing before its dialog, which then also shows the
  statement, the kinds of data and the declarations, or that they could not be read. **Add
  extension** agrees to them: `extension-privacy.json`, `{ id: { kind, handles, at } }`. Not read:
  nothing is saved, and the first update asks.
- **Update.** At every check, an offered update's listing is read again (`offer.practices`). The
  kinds of data it names that the user did not agree to (`newlyHandled`; all of them when nothing was
  agreed to, as for an extension installed before this) are `dataAdded`: the card says "Handles data
  you did not agree to, its Web Store listing says: …", and Auto-update leaves it to **Update to X**,
  as an update that adds permissions. So does a listing that could not be read (`dataError`). An
  update installed, by hand or by itself, agrees to what its listing said at the last check.
- **Limits.** The listing describes the extension as published now, not a given version, and is the
  developer's own declaration, which Google does not verify. A listing in another layout or wording
  (a redesign of the store) reads as nothing: updates then wait for the user, installs show "could
  not be read". "has not provided any information" (a developer who disclosed nothing) is matched
  as remembered, not seen on a live listing.

### Site access and the extension's menu (`extensionSiteAccess.ts`, `extensionMenu.ts`, `extensionVisibility.ts`)

A right click on an extension's icon in the title bar strip or on its row in the overlay shows its
menu: its name (its homepage, else its Web Store page), its `chrome.contextMenus` items for the
action, **This Can Read and Change Site Data** ▸ **When You Click the Extension** / **Ask When You
Open a Site It Wants** / **On &lt;site&gt; for a Day** / **On &lt;site&gt;** / **On All Sites** /
**Learn more about site access** (Chrome's help), **Hide from
Title Bar** (**Show in Title Bar** for a hidden one), **Options**, **Manage Extension**. It replaces
the library's menu (`BrowserActionAPI.activateContextMenu`): the strip sends `extensions:menu`
instead of `browserAction.activate('contextmenu')`. Everything it sets is also set on
`browser://extensions` (see The page).

- **Sites** are rules: `example.com` covers the host and its `www.`, `*.example.com` the host and
  every subdomain. On the page a site is typed as such a rule or as a URL or match pattern of one
  (scheme, port and path dropped; IDN to punycode; `parseSiteRule`). Not regular expressions:
  Chromium restricts an extension only through match patterns, which a regex cannot become; the
  page says so when one is typed.
- **The default**, with no choice made: an extension that asks for every site (a pattern of any
  host: `<all_urls>`, `*://*/*`, `https://*/*`…) reads a site only when clicked there; one that asks
  for some sites has them. The install prompt says so. A choice is saved in
  `userData/extension-site-access.json`, `{ id: { all?, sites, days?, ask? } }`; `all: true` keeps
  On All Sites against the default.
- **The menu's choices** follow Chrome's `ExtensionContextMenuModel`: On All Sites lifts the
  restriction; On &lt;site&gt; adds the active tab's site (host without `www.`); When You Click
  takes away every rule and click grant that covers the page and restricts the extension. Sites
  allowed elsewhere stay. The checkmark: All Sites if unrestricted, the site if a rule covers it,
  for a Day if a day grant does, else Ask or When You Click. On &lt;site&gt; (for a Day) is greyed
  out where the extension asks for no access (another site, `browser://`, `file:`). An extension
  that asks for no site shows **This Can't Read or Change Site Data**, greyed out.
- **For a day** (Sygn's own): On &lt;site&gt; for a Day allows the site until this time tomorrow
  (`days: { rule: ends }`, ms since the epoch), replacing a rule for the site, as On &lt;site&gt;
  replaces a day grant. The notice says until when. A timer for the next end
  (`scheduleExpiry`) drops the ended grants and loads their extensions again
  (`onDayGrantsExpired` → `reloadExtension`); grants that ended while Sygn was closed are dropped
  when the file is read, before anything loads. The page lists them under **For a day** with
  their end and ×.
- **Ask** (Sygn's own, `ask: true`): the extension keeps its sites and day grants, and when the
  page in front of a window opens (main-frame `did-navigate` of the active tab) on a site it asks
  for but may not read, a notice with buttons asks (`extensionAsk.ts`, `promptToast.ts`):
  "&lt;extension&gt; wants to read and change &lt;site&gt;": **Not Now** / **Always** / **For a
  Day**. Always and For a Day allow the site as the menu does (`grantFromPrompt`) and load the page
  again, if it is still on that site. Not Now, or no answer in 20 s, keeps that extension quiet on
  that site until quit (in memory). Questions wait in a queue per window, one shown at a time, at
  the top right where notices show. Not asked: a tab opened in the background, even when it comes
  to the front later; pages of a private window (Ask follows the profile's tabs only). The buttons take the mouse
  only, no keys. When You Click turns Ask off; On All Sites makes it moot.
- **How.** Electron 45 cannot withhold host permissions from a loaded extension (no API in
  `session.extensions`, no `activeTab` grant on a click; `Preferences` holds no `active_permissions`).
  So a restricted extension loads with a narrowed `manifest.json`: `host_permissions`, MV2 host
  `permissions` and `content_scripts[].matches` cut down to the allowed sites (the hosts both the
  pattern and the rule match, the pattern's own scheme, port and path kept), a content script left
  with no match dropped, patterns of other schemes (`file:`) kept, and `<all_urls>` leaves its
  `file:///*` part (see File URLs). The published manifest waits
  beside it as `manifest.sygn-original.json` (no `_` prefix: Chromium reserves those) and goes back
  when the extension has all sites again. `prepareOnLoad` wraps `session.extensions.loadExtension`
  (the library uses that same object) so that `prepareManifest` runs before every load: the Web
  Store's loader at startup, an install (which has no hook between unpacking and loading), turning
  it on, an update. Chromium then enforces it: content scripts do not run, `scripting.executeScript`
  fails with "Cannot access contents of the page". Read the published manifest with
  `originalManifest(dir)`, not `ext.manifest`, wherever its permissions matter (the page's site
  list, the update diff).
- **A change** reloads the extension (`reloadExtension` in `installedExtensions.ts`: unload, load,
  start the MV3 worker). From the menu, also the active tab when the extension had or now has access
  to it, so its content scripts arrive or go, and a notice says what it may read now. If the
  extension fails to load, the old choice is put back and loaded (`changeSiteAccess`). An extension
  that is off only gets the new choice saved; it applies when it is turned on.
- **A click** on a restricted extension (its icon, the overlay's Enter, its `_execute_action` keys)
  on a page it asks for but may not read gives it that site until quit (`ensureClickAccess`), as
  Chrome gives it the tab: reload of the extension and the page, a notice, then the popup opens
  (once that reload has started, `navigationStart` in `beforeUnload.ts`: its start closes popups) or
  `action.onClicked` goes out once the new worker listens (`whenListening`, at most 3 s). Clicks
  without a popup therefore go through main (`extensions:click` → `sendActionClick`, which waits for
  the reloaded worker's `browserAction.onClicked` listener), not straight to the library. These
  grants are not saved; the next start loads the manifest without them.
- **Costs** of a reload, as with turning an extension off and on or updating it:
  `chrome.storage.session` is emptied (a password manager would lock its vault: inferred, not
  tried), its content scripts in every open page lose their extension until the page loads again,
  its pages in tabs unload. The strip orders icons by id, since a reloaded extension goes last in
  the library's list.
- **Hidden** extensions (`userData/extension-title-bar.json`, `{ hidden: [ids] }`) have no icon in
  the strip (main pushes `hiddenExtensions` with the strip's `update()`); the overlay still lists
  them, and their menu there or the page shows them again.

### Search results pages

No extension's content scripts run on the results pages of the built-in search engines (Google,
DuckDuckGo, Bing, Brave Search, Ecosia, Startpage) unless the user allows that extension on the page.
`prepareManifest` adds `SEARCH_RESULTS_GLOBS` (`*://www.google.*/search?*`, `*://duckduckgo.com/?*`,
`*://www.bing.com/search?*`…) to the `exclude_globs` of every content script whose `matches` reach a
results page (tried on sample URLs: `contentScriptsReachSearchPages`); Chromium matches a glob
against the whole URL. `www.google.*` takes the country domains, and also excludes any other host so
named. Allowed (`searchPages: true` in `extension-permissions.json`), the scripts keep their
published globs; the change loads the extension again, as for permissions below. Not kept off
(no lever in the manifest): scripts an extension injects with `scripting.executeScript` or
`registerContentScripts`, and what its host permissions give it there (`webRequest`, `cookies`,
`declarativeNetRequest`). Engines the user added in settings are not covered, nor results URLs
other than those globs (Google's `/webhp`, image search on other paths…).

### Permissions (`extensionPermissions.ts`)

Chrome lets no one take an API permission from an installed extension; Sygn does, on the page. As
with sites, Electron cannot withhold one at run time, so a permission taken away is left out of the
`manifest.json` the extension loads with: `prepareManifest` narrows the sites, then
`adjustManifest` drops the revoked permissions, and keeps the published manifest in
`ORIGINAL_MANIFEST` until nothing is taken away. The change loads the extension again
(`setPermissionFromPage` in `extensionMenu.ts`, through the same path as site access, with the old
state put back if the load fails); an extension that is off gets it when turned on. Saved in
`extension-permissions.json`, `{ id: { revoked: [...] } }`, kept across updates (an update's new
manifest is prepared as it loads) and dropped on uninstall.

What a missing permission does depends on who implements the API:
- Chromium's own (`storage`, `scripting`, `webRequest`, `declarativeNetRequest`, `management`…):
  the namespace is gone from `chrome` (`chrome.storage` is `undefined`).
- electron-chrome-extensions' (`cookies`, `contextMenus`, `notifications`, `webNavigation`, `tabs`,
  `windows`, `action`): its preload puts them in every extension and its router checked only
  `nativeMessaging`. `enforceLibraryPermissions` sets the router's own `handler.permission` on the
  handlers of `cookies.*`, `contextMenus.*`, `notifications.*` and `webNavigation.*`, so a call from
  an extension whose loaded manifest lacks the permission is refused (the library's preload logs it
  and answers `undefined`), and wraps `router.addListener` so such an extension gets none of their
  events. This holds for permissions never declared too: before, any extension could read every
  cookie through `chrome.cookies`. `tabs`, `windows` and `action` need no permission in Chrome;
  the `tabs` permission's gate on `url` and `title` is not enforced (the library gives them to all).
  The handlers and `addListener` are internals, checked at start: a library update that changes them
  logs an error and leaves those APIs open, as before.

`chrome.permissions.getAll` and `contains` follow the loaded manifest, so a revoked permission reads
as not granted; `runtime.getManifest()` returns the narrowed manifest.

**File URLs.** As in Chrome, no extension reads `file://` pages until allowed on the page ("Allow
access to file URLs", shown only for an extension whose published manifest names `<all_urls>` or a
`file:` pattern: `asksForFileUrls`). Saved as `fileAccess: true` in `extension-permissions.json`;
`prepareOnLoad` passes `allowFileAccess` to every `loadExtension` of an installed extension, and a
change loads it again even though its manifest stays the same (`reloadExtension(id, { always })`).
Chromium enforces the rest: content scripts on `file:` matches (tried), host access to local files
(not tried).
Our own pages were `file://` before and are now `sygn-app://app/` (`appPages.ts`,
[overlay.md](architecture/overlay.md)), so allowing file URLs does not reach `window.browserAPI`.

### Private windows (`privateExtensions.ts`)

As in Chrome, no extension runs in a private window until allowed on the page (**Allow in private
windows**, Chrome's Allow in Incognito; `privateWindows: true` in `extension-permissions.json`).
Electron loads no extension into a session in memory, so while an extension that is on is allowed,
a new private window's session is a `persist:` partition on disk, deleted when its last window
closes, at quit and at the next start ([private-windows.md](architecture/private-windows.md)). A
private window opened before stays in memory, without extensions, until it closes.

- **A copy of its own.** Each private session on disk gets its own instance of electron-chrome-extensions
  (`startPrivateLibrary` in `extensions.ts`, made by `newLibrary` as the default one is: permission
  checks, icon fixes, `crx://`, our preload, our popups) and loads every allowed extension that is on
  from its folder, with the manifest its site access gives it and `allowFileAccess` as set, then
  starts its MV3 worker. The copy has storage of its own, empty at first, and gone with the session:
  Chrome's `"incognito": "split"`, for every extension. Chrome runs most extensions `"spanning"`,
  one copy with the profile's storage, which Electron cannot (an extension's pages and worker live
  in one session). An extension that keeps a sign-in or settings in `chrome.storage` is therefore
  signed out and at its defaults in a private window (inferred from the storage test, not tried
  with a real extension).
- **The copies follow the profile's.** `setupPrivateExtensions` listens to the default session's
  `extension-loaded` and `extension-unloaded`: turned on or off, updated, loaded again for its site
  access, permissions or file access, the extension is unloaded from every private session on disk
  and loaded there again if it is on and allowed (`schedule`: one sync per change, in a queue). The
  checkbox does the same at once for that extension. The private session's own copy is unloaded
  before its data and folder go (`endSession`).
- **In a private window**, the title bar strip, the overlay (⌘⇧E, its `extensionsPartition` and
  `extensionsList` answer for the sender's window) and Quick Open show and run the copies of its
  session (`extensionSessionOf`, `libraryOfWindow`): a popup opens in that session
  (`openExtensionPopup({ session })`, one per extension and session), a click without a popup goes
  to the copy's `action.onClicked` with the private tab, an extension's keys act there
  (`extensionCommands.ts` asks for the window's library), its `contextMenus` items show on a private
  page. The copy's `tabs.create` opens a tab in a private window of its session, its
  `windows.create` a private window of that session. Of these, only the strip's icon and the
  overlay's list were tried (§3); the rest is not tested. A private window in memory has none of
  these: no icons, an empty overlay (tested), keys and clicks that do nothing (not tested).
- **Not in a private window**: `chrome.omnibox` (the omnibar asks the profile's extensions), Ask's
  question (`extensionAsk.ts` follows the default session's tabs), `runtime.onInstalled`, the
  Web Store's install button. Site access is shared: a grant made in a private window (a click, a
  day) holds in the profile too, and the other way round, since both load the same `manifest.json`.

### The overlay (`Cmd+Shift+E`)

Type to filter, `↑/↓` to select, `Enter` to activate (opens the popup or fires
`chrome.action.onClicked`), right click for the extension's menu (see Site access),
`⌘⌫` (Shift+Delete outside macOS) twice to uninstall, `Esc` to close. The last two rows open `browser://extensions` and the Chrome Web Store in a tab. Extensions without an action are listed
but inert; extensions that are off are not listed.

### The page (`browser://extensions`)

Opened from the overlay's **Manage extensions…** row, the palette command **Manage Extensions**, or
by typing the URL. One card per installed extension, on or off: icon, name, version, description,
an on/off switch, **Details** (ID with a copy button, version and manifest version, site access,
permissions, homepage, Web Store link, folder with **Show in Finder**), **Options** (the
`options_ui`/`options_page` in a new tab, only while on) and **Remove** (click twice). An offered
update shows under the description ("Version X available since …", what it adds, "Installs by
itself on …" with Auto-update on) with **Update to X** in the actions; Google's verdicts show in red,
with what was done about them. Extensions with an update or a verdict come first, the rest by name.
Each card has an Auto-update menu: **No auto-update** / **Auto-update after N days** / **Auto-update**. The header has a search box, **Check for
updates** (extensions that are on; installs nothing but what Auto-update allows) and a link to the
Web Store. The list follows installs, removals and updates live.

What the extension's menu sets is set here too, for extensions on or off:

- Under the description, one line on where it reads and changes pages now ("when you click it",
  "127.0.0.1; elsewhere when you click it", "all sites", with the sites a click gave it until quit).
- **In title bar** (extensions with an action), beside Auto-update: Hide from Title Bar unchecked.
- In **Details**, **Search results** (only for an extension whose content scripts reach such a page):
  Allow on search results pages of the built-in engines, off by default (see Search results pages
  below).
- In **Details**, **Data it handles**: what the user agreed to and when, "None, its developer says", or
  "Not agreed to yet" (see Data it handles). An offered update lists the kinds of data not agreed to.
- In **Details**, **Private windows**: Allow in private windows, off by default (see Private windows).
- In **Details**, **File URLs** (only for an extension that asks for `file:` or `<all_urls>`): Allow
  access to file URLs, off by default (see File URLs under Permissions).
- In **Details**, **Permissions**: each API permission it asks for as published; a click takes one
  away (struck out) or gives it back, and the extension restarts if it is on (see Permissions below).
  A line under them says the extension may not work without one.
- In **Details** (`src/renderer/components/SiteAccess`): **Site access** with Chrome's three choices
  and Ask (When you click it / Ask when I open a site it wants / On specific sites / On all sites;
  noted when it is the default; On specific sites from Ask keeps the sites and turns Ask off), **Asks for**
  (its host and content script patterns as published, "All sites" for any host), **Allowed sites**
  (each with ×, and a field that adds one: a site of any kind for an extension that asks for every
  site, else one it asks for, refused with a message otherwise), **For a day** (with their end and
  ×), **Until quit** (click grants, with ×), **Optional sites** (`optional_host_permissions`, which Electron never grants). Picking On
  specific sites shows the field; the first site added makes it so. When you click it drops the
  allowed sites and the click grants, as Chrome's details page does.

In **Details → Shortcuts** (`ExtensionShortcuts.tsx`), each command with its keys; while the
extension is on, a click on the keys records new ones (Esc cancels), × takes them away and ↺ (shown
once the user changed them) gives back the suggested ones. Under the row: keys refused and why, or
whose they were. Keys lost to another command show struck through, with who has them.

---

## 3. Verified behaviour

Tested 2026-12-16 and 2026-12-17 on Electron 45.8.0, macOS, built app, isolated profile (see §6).

| Check | Result |
|---|---|
| Install Dark Reader 4.9.135 (MV3) from the Web Store | ✅ |
| Extensions reload on restart before tabs restore | ✅ |
| Content scripts in pages (isolated world) | ✅ Dark Reader darkens gnu.org. On example.com it reports "Dark theme detected" and skips, which is correct in dark mode. |
| `runtime.sendMessage` content script → SW, `sender.tab` filled | ✅ |
| `tabs.sendMessage` SW → content script (plain, `frameId`, `documentId`) | ✅ |
| `chrome.tabs.query` | ✅ returns our tabs with the correct `active` |
| `chrome.tabs.create` / `update({active})` / `remove` | ✅ go through `TabManager`. `openOrder`, MRU and `session.json` stay consistent. |
| Overlay lists the extension with its `crx://` icon (CSP does not block it) | ✅ |
| `Enter` → action popup at the palette position, overlay hidden | ✅ framed window, title "Dark Reader settings", 28 px native title bar, movable, sized to the page (276 × 580 content) |
| `chrome.action.openPopup()` from the SW | ✅ library popup replaced by ours, no other window left over |
| Close Tab menu item with the popup focused | ✅ closes the popup only; main window and its tabs untouched |
| Overlay → **Manage extensions…** | ✅ opens `browser://extensions` in a tab, overlay hidden; the palette command reuses that tab |
| Page lists extensions with name, description, icon | ✅ icons as 96 px PNG data URLs; localized name and description |
| Switch off Dark Reader | ✅ unloaded, folder moved to `Disabled Extensions/`, card greyed, open Details stay open |
| Restart with Dark Reader off | ✅ `Loaded 1: uBlock Origin Lite`; the page lists Dark Reader as off |
| Switch it on again | ✅ folder back in `Extensions/`, service worker running |
| **Options** of Dark Reader | ✅ opens its `options_ui` page (`ui/popup/index.html`) in a tab |
| **Check for updates** (library's updater, before 2026-12-19) | ✅ "No updates found" in about 1 s (Dark Reader 4.9.135, uBOL 2026.1214.1444) |
| CRX3 check of uBOL 2026.1218.1630 from the store (2026-12-19, `crx.ts` run in Node) | ✅ developer and Web Store proofs verify, 18 ms; ❌ refused: wrong ID, one byte flipped in the archive or the header, a truncated file, a CRX signed by its developer only ("lacks the Chrome Web Store's signature") |
| Zip reader on the same archive | ✅ 940 files, byte for byte as adm-zip unpacks them; ❌ refused: an entry `../evil.txt`, nothing written outside |
| uBOL installed as 2026.1201.1 without `scripting`, **Check for updates** (built app) | ✅ 2026.1218.1630 offered, package staged and verified, "Asks for more: scripting", no auto date although Auto-update is on |
| **Update to 2026.1218.1630** clicked | ✅ new version loaded from `2026.1218.1630_0` with `key`, worker running, old folder and staged package deleted, `extension-installs.json` at the new version (uBOL has no `onInstalled` listener, so nothing was sent) |
| Same, with `scripting` kept, Auto-update on, wait 10 days | ✅ offered, "Installs by itself on 29 Dec", not installed |
| Wait set to 0, check | ✅ installed by itself (`Auto-updated … to 2026.1218.1630`) |
| Update server, unknown ID | ✅ answers `"status":"error-unknownApplication"` (curl) |
| Title bar with uBOL's update offered (2026-12-19) | ✅ arrow with a blue dot, "1 extension update available"; clicked on `browser://home`, it switched to the open `browser://extensions` tab; uBOL listed above Dark Reader |
| Verdicts, the server's answer edited in main's `fetch` (Dark Reader 4.9.135) | ✅ `_malware`: turned off, folder in `Disabled Extensions/`, listed first, switch greyed, turning on refused with "Google marked this extension as malware…", shield with a red dot; withdrawn: on again |
| | ✅ `_policy_violation`: off; turned on by the user; same verdict again: stays on; gone, then `_potentially_uws`: off again; gone: on again |
| | ✅ turned off by the user, then `_malware`: stays off, not recorded as Google's; withdrawn: stays off |
| **Remove** an extension that is off | ✅ second click removes it; both folders gone |
| Web Store install of an extension that is off | ✅ fresh copy loaded, `Disabled Extensions/<id>` deleted, page updated live |
| Extensions menu with Bitwarden 2026.11.1, Raindrop 6.8.7, Dark Reader, uBOL | ✅ every command listed with its localized description; ⇧⌘Y, ⇧⌘L, ⇧⌘9 (Bitwarden), ⇧⌘S, ⌘. (Raindrop), ⌥⇧D, ⌥⇧A (Dark Reader) bound |
| `commands.getAll()` in Bitwarden's worker | ✅ `_execute_action` = "⇧⌘Y", `autofill_login` = "⇧⌘L", `generate_password` = "⇧⌘9", the rest "" |
| Dark Reader "Toggle extension" | ✅ `onCommand('toggle', tab)` with the active tab (example.com) |
| Raindrop "Open Raindrop.io website" with its worker stopped | ✅ worker woken, Raindrop opened app.raindrop.io in a new tab |
| Bitwarden "Open vault popup" | ✅ popup window at the window's top-right corner; the same command on the popup closes it |
| Bitwarden "Autofill the last used login" | ✅ `onCommand('autofill_login', tab)` arrives; the autofill itself not tried (no vault) |
| uBlock Origin Lite 2026.1214 service worker starts | ✅ after the `browser` alias; ❌ before (crash on `browser.commands.onCommand`) |
| uBOL static filter lists block ads | ❌ `adsbygoogle.js`, `analytics.js`, `gpt.js` all load, although `testMatchOutcome` matches rule 5229 of `ublock-filters` |
| DNR session rule added by an extension blocks a request | ✅ while no `session.webRequest` listener exists; ❌ as soon as one is registered (DNT on); ✅ again after it is removed |
| `runtime.onInstalled` before the fix (probe MV3 extension loaded with `loadExtension`) | ❌ neither `onInstalled` nor `onStartup` fired; its listeners were registered and `storage` worked |
| Probe loaded fresh / reloaded as 1.1 / reloaded at the same version | ✅ `{reason:'install'}` 19 ms after its worker started / ✅ `{reason:'update', previousVersion:'1.0'}` / ✅ nothing |
| Probe removed, loaded again 6 s later | ✅ `install` again |
| Raindrop switched off for 6.5 s, then on | ✅ nothing sent, still in the record |
| First run without `extension-installs.json` (4 extensions) | ✅ record written, nothing sent (waited past the 15 s limit) |
| Bitwarden 2026.11.1 as a new install (left out of the record) | ✅ its install handler ran: welcome page opened, `inlineMenuVisibility` = 2 (on field focus), inline menu on the email field of a login form ("Unlock your account to view autofill suggestions", vault locked). Before: the setting absent (= off), no menu on any field |
| Other workers with the replaced event (uBOL, Dark Reader, Raindrop, Bitwarden) | ✅ all running, no new errors; `browser.runtime.onInstalled === chrome.runtime.onInstalled` |
| Web Scrobbler 3.24.0 on a YouTube video (2026-12-20, no Last.fm account) | ✅ its `<all_urls>` content script ran, the YouTube connector loaded (`import()` of a web-accessible file), track and album found through Last.fm from the worker |
| `chrome.permissions` with Web Scrobbler (only `optional_host_permissions`: `http://*/`, `https://*/`) | ❌ `contains` → `false`, so its options page says it was not granted access to all sites; the page's "Click here" (`request`) → `true` at once, no prompt, and the notice goes until restart. Chromium got nothing: `scripting.executeScript` into a tab still fails with "Cannot access contents of the page" |
| Site access with a probe MV3 extension (2026-12-20; `<all_urls>` host and content script, a second script on `*://localhost/*`; pages on `127.0.0.1:8765` and `localhost:8765`) | ✅ menu as listed above, checkmark on On All Sites. When You Click: manifest `host_permissions: []`, no content scripts, the page in front reloaded without them, `executeScript` refused on both sites. On 127.0.0.1: `*://127.0.0.1/*` (matches port 8765), its script ran there only, `executeScript` allowed there only. A click (no popup) on localhost: extension and page reloaded, `action.onClicked` with the localhost URL 110 ms after the click, both scripts on the page, nothing saved; after a restart the manifest had 127.0.0.1 only. On All Sites: the published manifest back, the kept copy gone. The same through the popup path (`titlebar:extension-popup`), the strip's right click (menu below the icon), the overlay row's right click (at the pointer) |
| Default, hiding and the page, with three probes (2026-12-20; `<all_urls>`, `*://*/*`, `*://localhost/*` only; fresh profile) | ✅ at the first start the two any-host probes loaded with `host_permissions: []` and no content scripts, the localhost one untouched. A probe loaded at run time with `loadExtension` (as an install does) came up narrowed too. Hide from Title Bar: `extension-title-bar.json` written, the icon gone from the strip; **In title bar** on the page brought it back. On the page: a regex (`.*\.google\.com`) refused with the match-pattern message; `https://127.0.0.1:8765/foo` added as `127.0.0.1`; the localhost-only probe refused `example.com` ("does not ask for") and took `http://localhost:8765/x` as `localhost` after On specific sites; `*.Example.COM` became `*://*.example.com/*`, `bücher.de` `*://xn--bcher-kva.de/*` and its `www.`; × on a click grant dropped it from the manifest; On all sites put the published manifest back, and it stayed so after a restart (`all: true`) |
| `chrome.omnibox` with a probe MV3 extension (2026-12-20; keyword `tt`, suggests after 150 ms; scratch build, fresh profile) | ✅ `tt` → "Tab Omnibox Test" hint; Tab → chip, `onInputStarted`, default row from `setDefaultSuggestion`; typing `a&b` → `onInputChanged` per keystroke, rows with `<match>`, `<url>`, `<dim>` and `&amp;` drawn as styled text; ↓ + Enter → `onInputEntered(content, 'newForegroundTab')` from ⌘T, and the extension's `tabs.create` opened it in front. `tt` + Space enters as Tab does; Backspace at the start → `tt` back as text and `onInputCancelled`; Escape → `onInputCancelled`. In the worker `Object.isFrozen(chrome)`, `chrome.runtime === browser.runtime`, `onInstalled` still ours |
| The same probe without a shortcut (2026-12-20; `searchExtensionKeywords` `''`, scratch build) | ✅ `ab`: no rows of it, not started; `abc`, `abc x`, `exam`, `go abc` (trigger `tab`): its two rows between history and `Search "…"`, which stayed selected (since search suggestions they are ranked with the other rows, below the top one), one `onInputChanged` per pause; `example.org`, `ab cd`, `/Users/x`: none. ↓ pressed before its answer stayed on the same history row after it. Enter on its row → `onInputEntered(content, 'newForegroundTab')`, no `onInputCancelled` after; ⌘Enter → `newBackgroundTab`, the tab it made read `hidden`; Escape → `onInputCancelled`. On the settings page: Edit Shortcut… refused `go` (Google), `RD` (Raindrop.io), `a b`; took `om`; Use Its Own Shortcut dropped the setting; Suggest in Every Search set `''` and the row showed None; an engine could then take `tt` |
| Shortcuts on the page (2026-12-29; `tests/e2e/extensionControls.test.ts`, a probe with `_execute_action` ⇧⌘9 and `probe` ⌥⇧P, macOS) | ✅ a click on `probe`'s keys and ⌃⌥J pressed (`sendInputEvent`) → the menu item bound to `Control+Alt+J`, the file `{ id: { probe: "Control+Alt+J" } }`. ⌘T refused as New Tab, ⌘C as Copy, ⇧J as needing a modifier. ⇧⌘9 moved from `_execute_action` (`tookFrom`), which then showed it struck through, taken by the probe; × left `probe` none (`null`) and the action got its keys back; ↺ gave back ⌥⇧P and emptied the file. Kept across a restart. Not tested: Windows/Linux, a real keypress from the keyboard, an extension's keys taken by a later Sygn hotkey |
| Permissions taken away (2026-12-29; `tests/e2e/extensionControls.test.ts`, a probe asking for `storage`, `contextMenus`, `cookies`, macOS) | ✅ before: `storage.local` and `cookies.getAll` answered, `cookies.onChanged` came for a cookie set in the session, `notifications.getAll` (never asked for) answered `undefined`. Without `cookies`: `manifest.json` lost it, the published one kept in `manifest.sygn-original.json`, `extension-permissions.json` `{ id: { revoked: ["cookies"] } }`; `cookies.getAll` answered `undefined`, no `onChanged` for a new cookie. Without `storage`: `chrome.storage` undefined in the worker. Both given back: `manifest.json` equal to the published one, the kept copy gone, both APIs and `onChanged` back. Not tried: real extensions without a permission, `webNavigation` and `contextMenus` refused (same code path as `cookies`), an update while one is taken away, Windows/Linux |
| Search results pages (2026-12-29; `tests/e2e/extensionControls.test.ts`, a probe with a content script on `*://www.google.com/*`, `www.google.com` mapped to the test server with `--host-resolver-rules`, plain HTTP, macOS) | ✅ by default its `exclude_globs` had the results globs, its other script on 127.0.0.1 none; the script ran on `www.google.com/p/about`, not on `/search?q=…`. Allowed: `manifest.json` equal to the published one, the kept copy gone, the script ran on `/search?q=…`; closed again, it did not. Not tried: real Google over HTTPS, the other engines, an extension with `<all_urls>` scripts, Windows/Linux |
| Ask and day grants (2026-12-29; `tests/e2e/extensionControls.test.ts`, the probe asking for 127.0.0.1 and `www.google.com`, macOS) | ✅ Ask set on the page: `host_permissions: []`. A tab on 127.0.0.1 in front → the question "E2E Controls Probe wants to read and change 127.0.0.1"; For a Day (a synthetic click on its button) → a day grant ending 24 h later, the page loaded again and the content script ran, Ask kept. On google.com: Not Now → the question gone, none on the next google.com page. A grant written to end 5 s after the start: allowed at the start, then dropped and the manifest narrowed again, the file left with `{ sites: [], ask: true }`. Looked at in a capture: the question with its three buttons, the page's card. Once, in a full e2e run (2026-12-29), the script had not come 5 s after For a Day; not reproduced in the runs of the extension files after (four). Maybe the page loaded again before Chromium had the reloaded extension's content scripts: Chrome holds such loads (`UserScriptListener`), whether Electron does was not checked. Not tried: the menu's new items (clicked), Always, the 20 s timeout, two extensions asking at once, Windows/Linux |
| File URLs (2026-12-29; `tests/e2e/extensionControls.test.ts`, the probe with a content script on `file:///*`, macOS) | ✅ off by default: its script did not run on a local `file://` page. Allowed on the page: `extension-permissions.json` `{ id: { fileAccess: true } }`, the script ran on a new `file://` tab; `browser://extensions` was `sygn-app://app/index.html#/extensions` and the overlay `sygn-app://app/index.html`, the script in neither. Off again: it did not run. Not tried: a real extension (a PDF viewer, a JSON viewer), `<all_urls>` host access to files through `fetch`, Windows/Linux |
| Privacy practices from the Web Store (2026-12-29; `tests/unit/privacyPractices.test.ts`, and `parsePrivacyPractices` run in Node over live listings fetched as `fetchPrivacyPractices` does) | ✅ uBlock Origin Lite, Dark Reader, `hfjbmagddngcpeloejdejnfgbamkjaeg`: `none`, three declarations; Grammarly: `some`, 5 kinds (Personally identifiable information, Personal communications, Location, User activity, Website content); Honey: 6 kinds; Google Translate: 3. An ID not in the store: redirected to the front page, refused. uBlock Origin (MV2, taken down): an empty page, nothing read. Each answered in 0.2–0.5 s. Not tried: the install dialog and an update offer in the app (both need the real Web Store), a listing with "has not provided any information", Windows/Linux |
| Private windows (2026-12-29; `tests/e2e/extensionControls.test.ts`, the probe with `storage`, a content script on 127.0.0.1 and an action, macOS) | ✅ not allowed: a private window's session in memory (`getStoragePath()` `null`), its content script did not run in a private tab, the overlay got `null` and no extensions, the strip's icons hidden. Allowed on the page: `extension-permissions.json` `{ id: { privateWindows: true } }`; the window already open stayed without; the next private window's session was under `Partitions/sygn-private-<n>`, the copy loaded there and its content script ran in a private tab. Storage: the profile's copy set `x = 1`, the private copy read nothing, then kept its own `x`. The overlay got `persist:sygn-private-<n>` and the probe, the strip showed one icon. Taken back: the copy left the open private window; given again, it came back. The last window closed: the folder deleted. A folder `Partitions/sygn-private-7` left before a restart: gone after it. Not tried: a popup or a click in a private window, `tabs.create` from a copy, keys, context menu items, a real extension, an update while a private window is open, Windows/Linux |
| Raindrop.io 6.8.7 `rd` (same profile, not signed in to Raindrop) | ✅ `chrome.omnibox` present, its default suggestion "Search" shown; Enter from ⌘L on `browser://home` → `newForegroundTab`, Raindrop opened `app.raindrop.io/…/sygn%20test` (its login page here). Its suggestions (bookmarks found by its server) not seen: without an account its `onInputChanged` never calls `suggest` |
| `action.setIcon` with `runtime.getURL()` paths (Web Scrobbler's state icons) | ❌ before `extensionIcons.ts`: `crx://extension-icon` answered 200 with 0 bytes, a broken image in the title bar that never changed; ✅ after: paths stored as `/icons/action_playing_*.png`, a 38 × 38 PNG served and drawn by the title bar strip |

Not tested: Bitwarden with an unlocked vault (its inline menu was seen only locked, where the password
field shows none: the background asks the page to add the menu and the page's own script does not
keep it, also with Dark Reader off; *unverified* whether Chrome behaves the same), `chrome.windows.create` from an extension, `chrome.contextMenus`
items, `npm run dev` mode, Windows/Linux. The popup's `Cmd+W` was checked by calling the menu item's
`click()` with the popup focused, not by a real keypress, and its frame by window bounds, not by
looking at it. Extension commands were run by clicking their menu items with
`BrowserWindow.getFocusedWindow` stubbed to the browser window (a background app cannot take focus
without stealing it), not by real keypresses; a shortcut lost to a taken key was not seen, since none
of these four collide with ours. On the page, **Copy ID** and **Show in Finder** were not clicked (they would touch the
real clipboard and open Finder). Updates: no real answer with `_malware` or the other attributes was
seen (they are read as Chrome reads them, as booleans or "true", and were tested by editing the
answer), nor a check racing the on/off switch, nor a failed load of a new version (the rollback path).

---

## 4. Known gaps

### Request blocking (ad blockers)

Two Electron problems. Both have open fixes from the library's author, unmerged as of this writing:

1. **Static `declarativeNetRequest` rulesets never load** for extensions added with
   `session.extensions.loadExtension`, because that path skips Chromium's install flow
   ([electron#55729](https://github.com/electron/electron/pull/55729), also fixes
   `runtime.onInstalled`, which we fire ourselves meanwhile, see below). Dynamic and session rules work. uBOL's lists hold about 310k static rules.
   The dynamic-rule cap is far lower, so converting them is not an option.
2. **Any `session.webRequest` listener disables `chrome.webRequest` and DNR for all extensions**
   ([electron#55700](https://github.com/electron/electron/pull/55700), semver-major, backport targets
   45 and 46). The workaround is already in `syncWebRequestHandlers()` (`src/main/main.ts`): DNT/GPC
   headers, third-party cookie stripping and image blocking register their listener only while the
   setting is on. Settings shows a note on those three toggles. A change applies to pages loaded
   afterwards. `tests/e2e/extensions.test.ts` checks it on every run (Electron 45.8.0): a dynamic
   block rule blocks; with Do Not Track on, a reloaded page loads; off again, it is blocked.

Options until #55729 lands:

- wait (uBOL is installable now and will start blocking once the fix ships);
- `@ghostery/adblocker-electron` 2.20 (the renamed `@cliqz/adblocker-electron`) as a built-in
  blocker. It uses `session.webRequest` *(unverified: from memory)*, so it would switch off extension
  request blocking entirely, the same as gap 2;
- a DNR shim in a preload, as some Electron browsers did in 2026 *(unverified)*. That is a large
  piece of work.

Full uBlock Origin (MV2) is no longer offered by the Chrome Web Store *(unverified: third-party
reports)*, and `installChromeWebStore` defaults to `minimumManifestVersion: 3` anyway.

### `browser` namespace

Chromium 156 exposes a native `browser` object separate from `chrome`. `electron-chrome-extensions`
patches only `chrome` and freezes it. Extensions that use `self.browser || self.chrome` saw
`browser.tabs` bypass our tab model, and no `commands`, `contextMenus`, `cookies`, `downloads`,
`notifications`, `privacy`, `topSites`, `webNavigation`, `webRequest` or `windows` at all.
`preload-extension-compat.ts` replaces `browser` with a getter returning the patched `chrome`. Drop it
once the library handles this.

### `chrome.runtime.lastError`

The library builds the patched `chrome.runtime` as a plain `{ ...nativeRuntime }` copy. Chromium sets
`lastError` on the native object while a callback runs, so through the copy it always read
`undefined`: callbacks could not see errors, and every failed callback call (`runtime.sendMessage`,
`tabs.sendMessage` with no receiver, …) was logged as `Unchecked runtime.lastError` even when the
extension checked it. Bitwarden produced three of these on every service-worker start. The promise
form was not affected. `preload-extension-compat.ts` now defines `lastError` on the copy as a getter
forwarding to the native `browser.runtime`, which is the same object as the native `chrome.runtime`
(checked in a content-script world). This relies on our preload running after the library's, which
it does because `setupExtensions` registers it later. Checked 2026-12-17 on a service worker and on a
`chrome-extension://` page.

### `runtime.onInstalled` and `onStartup`

Electron never fires either (checked with a probe extension on Electron 45.8). Extensions do their
first-run setup in `onInstalled`. Bitwarden turns on its inline autofill menu only there: the
setting's default is off, so in Sygn its menu never appeared on login fields, while autofill
by shortcut worked. `extensionInstallEvents.ts` now fires `install` and `update` (§2).

- Extensions installed before this, which were recorded silently on the first run, never get their
  `install`. A late one could reset an extension's settings or open its welcome page. For Bitwarden,
  turn on Settings → Autofill → "Show autofill suggestions on form fields", or remove and install it
  again.
- `onStartup` is still not fired. Chrome sends it at profile start to extensions that registered a
  listener; that would mean waking every worker at startup.
- The event uses the router's internals (`listeners`, `sendEvent`); a library update that changes them
  logs an error and sends nothing.

### Extension errors in the terminal

Electron keeps the default `ExtensionsBrowserClient::ReportError`, which writes every extension error
to stderr with `LOG(ERROR)` (`extensions_browser_client.cc:93`), including `console.error` from
extension contexts. Chrome collects the same errors in chrome://extensions instead *(unverified: from
memory of Chromium's code)*. Bitwarden 2026.11.1 still logs one
`Uncaught (in promise) Error: Could not establish connection. Receiving end does not exist.` per
service-worker start. That is its own bug: `MainBackground` constructs
`InlineMenuFieldQualificationService`, whose constructor sends `getUserPremiumStatus` through
`browser.runtime.sendMessage` without a `catch`, and nothing can receive a message the worker sends
to itself. It is harmless. Since an account was logged in, it also logs
`Uncaught (in promise) Error: Duplicate script ID 'fido2-page-script-registration'` on each start: it
registers its passkey content scripts at every start *(unverified why the previous registration is
still there; perhaps Electron keeps dynamic scripts across restarts where Chrome would not)*.

### Updates

- Outside the title bar strip (hidden in a window with ⌘⇧D, until it slides down) nothing tells the user
  that an update waits or that Google turned an extension off.
- Extensions that are off get no update offers; turned on, they are offered at the next check.
- No going back to the previous version: its folder is deleted after the update loads.

### Smaller gaps

- A tab moved to another window (Move Tab to Other Window, `TabManager.moveTabTo`) changes its `windowId` in `chrome.tabs` without `tabs.onDetached` / `tabs.onAttached`, which the library does not have: `moveTrackedTab` rewrites its internal tab → window map. Not tested with an extension.
- A space no window shows ([spaces.md](architecture/spaces.md)) keeps its tabs in the window that showed it last, in `chrome.tabs` and `chrome.windows`; selecting one of them (`tabs.update({active: true})`) makes it its space's active tab without showing the space. Not tested with an extension.
- `chrome.omnibox` (see §2): no `deletable` rows or `onDeleteSuggestion`, and an extension's
  shortcut, or its rows in every search when it has none, work in the omnibar only, not in the ⌘P
  box. The relevance of an extension's rows is a guess by place: `suggest` carries none. Raindrop's real suggestions were not seen (no account in the test
  profile). Loading an extension at run time logs `Failed to create API on Chrome object` from
  `native_extension_bindings_system.cc` once or twice, with or without `omnibox` in its manifest.
- The title bar's colour reaches an extension's popup only (see Popups in §2). A content script's
  `matchMedia` answers for its page, which keeps the system's scheme, and a service worker has none:
  an extension that picks its icon by such a content script (AuRo) goes by the system, and not at
  all while its site access keeps the script out. The strip inverts one-tone icons for that reason.
- `chrome.sidePanel` does not exist (neither the library nor Electron has it): Raindrop's ⌘. ("Open
  sidebar") reaches the extension but cannot open anything.
- `chrome.permissions` is the library's (`PermissionsAPI`), kept in memory: it starts from the
  manifest's `permissions` and `host_permissions` and leaves out the optional ones, so `contains` is
  `false` for an optional host. With no `requestPermissions` hook, `request` grants anything at once
  without a prompt, until the extension is loaded again (a restart, off/on, an update); `remove` does
  nothing. None of it reaches Chromium, which grants no optional host: `scripting.executeScript`
  stays refused. Extensions that read `contains` show a "not granted" notice (Web Scrobbler).
- Site access (see above) costs a reload of the extension, and `chrome.runtime.getManifest()`
  returns the narrowed manifest, where Chrome returns the published one. Since the default makes
  every extension that asks for all sites wait for a click, ad blockers' cosmetic filters, Dark
  Reader's themes and password managers' inline autofill stop until allowed (expected from the
  narrowed manifest, not tried with those extensions). Not tried either: an extension's
  `_execute_action` keys, an update or off/on while restricted, a real Web Store install, the
  put-back after a failed load.
- Unknown-permission warnings at load (e.g. `fontSettings`, `contextMenus` for Dark Reader) are
  harmless.
- In dev mode internal pages are `http://localhost:5173`, so `<all_urls>` content scripts also run
  in our Home/Settings tabs. In production they are `sygn-app://app/` (`appPages.ts`), which no match
  pattern names, so not even an extension allowed file URLs reaches them.
- Private windows run copies of the extensions allowed there only in a session on disk (Electron
  loads extensions only into persistent sessions), with storage of their own, and without
  `chrome.omnibox`, Ask or the Web Store's install button (see Private windows in §2).
- Unpacked or local extensions are not exposed in the UI (`allowUnpackedExtensions: false`).

---

## 5. Landscape (December 2026)

- **Electron itself** supports a subset of the APIs and calls full Chrome compatibility a non-goal.
  Maintainers: "V3 Chrome extensions are supported. We just don't support all specific APIs"
  ([electron#49984](https://github.com/electron/electron/issues/49984)). The API moved to
  `session.extensions` in 36 ([electron#45597](https://github.com/electron/electron/pull/45597)).
  Current list: <https://www.electronjs.org/docs/latest/api/extensions>.
- **No new engine.** `electron-chrome-extensions` is still the only maintained library. Everything
  else on npm/GitHub is a fork of it.
- **CEF** (Chrome runtime style) can load extensions via `--load-extension` / `chrome://extensions`,
  but support is described as partial, and projects like OBS keep it disabled. Moving to CEF means a
  C++ rewrite for a similar result.
- **MV2 is gone from Chrome.** Disabled in Chrome 138 (July 2025), and the Web Store removed the
  remaining MV2 items in 2026 *(unverified: both from third-party reports)*.

---

## 6. Testing recipe

`tests/e2e/extensions.test.ts` runs on every `npm run test:e2e`: it writes a probe extension of
its own into the profile (with a `key`, since the loader takes no unpacked extension), and checks
that it loads and is listed, its content script runs on its site only, the worker's messages carry
the tab, `onInstalled` gives install and, after a new version and a restart, update with the
version before, `chrome.tabs.query`, `create` and `remove` keep both orderings whole, and the DNR
gap above. Not in it: the Web Store install, context menus, updates over the network; popups have
`tests/e2e/extensionPopup.test.ts` (when they close) and `extensionTheme.test.ts` (their colours).

By hand, test against an isolated profile, never your real `userData`. Drive the app through CDP:

```sh
NODE_ENV=production node_modules/electron/dist/Electron.app/Contents/MacOS/Electron . \
  --user-data-dir=/tmp/pb-profile --remote-debugging-port=9333 --inspect=9339
```

- `http://127.0.0.1:9333/json/list` lists pages, popups and extension service workers.
  `Runtime.evaluate` on a service worker runs inside the extension: `chrome.tabs.query`,
  `chrome.declarativeNetRequest.*`. Content-script worlds are visible after `Runtime.enable`, as
  isolated contexts named after the extension.
- `9339` is the Node main process. Load app modules relative to the bundle, e.g.
  `require('module').createRequire('<repo>/dist/main/sygn.js')('electron-chrome-web-store').installExtension('<id>')`.
- Menu accelerators need a focused window. To avoid stealing focus, call the bridge from the overlay
  page instead: `window.browserAPI.showExtensions()`. For a handler that reads
  `BrowserWindow.getFocusedWindow()`, `focus()` the window from main and call the menu item's
  `click()` (`Menu.getApplicationMenu()`).
- Stop the instance by its PID. Never run `killall Electron`.

Extension IDs used above: Dark Reader `eimadpbcbfnmbkopoojfekhnkhdbieeh`, uBlock Origin Lite
`ddkjiahejlhfcafbddmgiahcphecmpfh`.

---

## 7. Next steps

1. Ad blocking: wait for electron#55729 / #55700, or decide on a built-in blocker (§4).
2. Implement `requestPermissions` with a dialog, like the install confirmation, keep what was granted
   across restarts and give it back to the library's map on load (see Smaller gaps).
3. List extension commands in the command palette.
4. Packaging: make sure both libraries' preload files ship.
5. Try password managers (Bitwarden, 1Password) and record the results in §3.
