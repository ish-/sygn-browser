import { app, session, type WebContents } from 'electron';
import { localizer } from './extensionLocale';
import { grantFromPrompt } from './extensionMenu';
import { asksForUrl, asksWhenOpened, hasAccess, originalManifest, siteOf } from './extensionSiteAccess';
import { showPrompt } from './promptToast';
import type { TabManager } from './TabManager';

/**
 * Ask mode of site access (extensionSiteAccess.ts): when the page in front of a window opens on a
 * site an extension in Ask mode asks for but may not read, a notice with buttons asks
 * (promptToast.ts): "<extension> wants to read and change <site>": For a Day / Always / Not Now.
 * For a Day and Always allow the site as the extension's menu does, and the page loads again with
 * its scripts (grantFromPrompt). Not Now, or no answer, keeps that extension quiet on that site
 * until quit. Only the active tab of a window asks, once its main frame has navigated; a tab
 * opened in the background asks nothing, even when it comes to the front later.
 */

export interface ExtensionAskHost {
  /** The space a tab belongs to (TabManager's tabOwner). */
  tabOwner(wc: WebContents): TabManager | undefined;
}

/** Extension id → sites answered Not Now (or not at all), until quit. */
const declined = new Map<string, Set<string>>();
/** `${id} ${site}` asked right now, so a second page of the site does not ask again meanwhile. */
const asking = new Set<string>();

export function setupExtensionAsk(host: ExtensionAskHost) {
  app.on('web-contents-created', (_event, wc) => {
    wc.on('did-navigate', (_e, url) => setImmediate(() => askFor(host, wc, url)));
  });
}

function askFor(host: ExtensionAskHost, wc: WebContents, url: string) {
  if (wc.isDestroyed() || wc.session !== session.defaultSession) return;
  const site = siteOf(url);
  const manager = host.tabOwner(wc);
  const win = manager?.window();
  if (!site || !manager || !win || manager.activeWebContents() !== wc) return;
  for (const ext of session.defaultSession.extensions.getAllExtensions()) {
    if (!asksWhenOpened(ext.id) || declined.get(ext.id)?.has(site)) continue;
    const manifest = originalManifest(ext.path) ?? ext.manifest;
    if (!asksForUrl(manifest, url) || hasAccess(ext.id, url, manifest)) continue;
    const key = `${ext.id} ${site}`;
    if (asking.has(key)) continue;
    asking.add(key);
    const name = localizer(ext.path, ext.manifest)(ext.name) || ext.id;
    void showPrompt(
      win,
      {
        text: `${name} wants to read and change ${site}`,
        buttons: [
          { id: 'no', label: 'Not Now' },
          { id: 'site', label: 'Always' },
          { id: 'day', label: 'For a Day', primary: true },
        ],
      },
      () => {
        if (!win.isDestroyed() && win.isFocused()) manager.focusFront();
      },
    ).then(async (answer) => {
      try {
        if (answer === 'day' || answer === 'site') await grantFromPrompt(win, wc, ext.id, url, answer);
        else {
          if (!declined.has(ext.id)) declined.set(ext.id, new Set());
          declined.get(ext.id)!.add(site);
        }
      } finally {
        asking.delete(key);
      }
    });
  }
}
