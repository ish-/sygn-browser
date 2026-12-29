import { net, protocol, session } from 'electron';
import * as path from 'path';
import { pathToFileURL } from 'url';

/**
 * Sygn's own pages, each window's overlay and the browser:// pages in tabs, come from
 * `sygn-app://app/index.html`, served from dist/renderer by the handler below, not from file://.
 * Extensions cannot name this scheme: match patterns take http(s), ws(s), ftp, file and urn only,
 * so no content script, `scripting.executeScript` or host permission reaches these pages, which
 * hold `window.browserAPI` (src/preload/preload-ui.ts). From file:// an extension allowed file URLs
 * (extensionPermissions.ts) could have reached them.
 *
 * Standard and secure, so the pages have an origin of their own (`sygn-app://app`: localStorage,
 * fetch of their assets) and count as a secure context. `npm run dev` keeps the Vite server
 * (http://localhost:5173), where content scripts of `<all_urls>` do run.
 */

export const APP_SCHEME = 'sygn-app';
const APP_HOST = 'app';

/** Before the app is ready: the scheme's privileges. */
export function registerAppScheme() {
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
}

/** Serve the built renderer on the scheme in `ses` (the pages and the overlay live in the default session). */
export function serveAppPages(ses = session.defaultSession) {
  const root = path.resolve(__dirname, '../renderer');
  ses.protocol.handle(APP_SCHEME, (request) => {
    const url = new URL(request.url);
    const file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
    if (url.host !== APP_HOST || !file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });
}

/** The renderer's page, with the hash that picks what it shows (`/settings`), if any. */
export function appPageUrl(hash = ''): string {
  return `${APP_SCHEME}://${APP_HOST}/index.html${hash ? `#${hash}` : ''}`;
}
