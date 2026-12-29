import { nativeImage } from 'electron';
import { inkIcon } from './iconInk';

/**
 * Extension icons: setIcon's paths, and one-tone icons in the title bar strip's ink.
 *
 * chrome.action.setIcon({ path }) with the full URL of a file of the extension's
 * own, as `runtime.getURL()` gives it: Web Scrobbler sets every state's icon so.
 * Chrome resolves the path against the extension's root, where such a URL names
 * that file. electron-chrome-extensions joins the string to the extension's
 * folder (`resolveExtensionPath`: `<folder>/chrome-extension:/<id>/icons/…`),
 * finds no file, and crx://extension-icon answers 200 with an empty body, which
 * the title bar shows as a broken image (seen on Electron 45 with Web Scrobbler
 * 3.24.0: its icon never changed from the first one set).
 *
 * The library's `browserAction.setIcon` handler (in its router's `handlers`, not
 * public API, like extensionCommands.ts uses the router) gets such URLs turned
 * into paths inside the extension first. Other URLs are left as they are.
 *
 * The strips (titleBarPage.ts, popupTitleBarPage.ts) ask for icons with `ink=light` or `ink=dark`,
 * the ink of their own text: a one-tone icon of the other tone comes back inverted (iconInk.ts).
 * Decided per strip and not by the extension, whose setIcon holds for every window at once.
 */

/** The parts of electron-chrome-extensions' internals used here. */
interface LibraryInternals {
  ctx?: {
    router?: {
      handlers?: Map<string, { callback: (event: HandlerEvent, ...args: unknown[]) => unknown }>;
    };
  };
  /** Answers crx://extension-icon; the protocol's handler looks the method up on every request. */
  api?: { browserAction?: { handleCRXRequest?: (request: Request) => Response | Promise<Response> } };
}

interface HandlerEvent {
  extension?: Electron.Extension;
}

type IconPath = string | Record<string, string>;

const HANDLER = 'browserAction.setIcon';

/** `chrome-extension://<id>/icons/a.png` → `/icons/a.png` for that extension's own id; anything else unchanged. */
function ownPath(extensionId: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value; // a relative path, as most extensions give
  }
  if (url.protocol !== 'chrome-extension:' || url.hostname !== extensionId) return value;
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

function ownPaths(extensionId: string, path: IconPath): IconPath {
  if (typeof path === 'string') return ownPath(extensionId, path);
  return Object.fromEntries(Object.entries(path).map(([size, p]) => [size, typeof p === 'string' ? ownPath(extensionId, p) : p]));
}

export function setupExtensionIconPaths(library: () => unknown): void {
  const handlers = (library() as LibraryInternals | null)?.ctx?.router?.handlers;
  const handler = handlers?.get(HANDLER);
  if (!handler || typeof handler.callback !== 'function') {
    console.error(`[Extensions] ${HANDLER} left as it is: electron-chrome-extensions' internals changed`);
    return;
  }
  const original = handler.callback;
  handler.callback = (event, details, ...rest) => {
    const id = event.extension?.id;
    const d = details as { path?: IconPath } | undefined;
    if (id && d?.path && (typeof d.path === 'string' || typeof d.path === 'object')) {
      details = { ...d, path: ownPaths(id, d.path) };
    }
    return original(event, details, ...rest);
  };
}

/** crx://extension-icon/…&ink=light|dark: the icon as the library serves it, inverted if it would not show in that ink's place. */
export function setupExtensionIconInk(library: () => unknown): void {
  const action = (library() as LibraryInternals | null)?.api?.browserAction;
  const original = action?.handleCRXRequest;
  if (!action || typeof original !== 'function') {
    console.error("[Extensions] icons keep their colours on the title bar: electron-chrome-extensions' internals changed");
    return;
  }
  action.handleCRXRequest = async (request) => {
    const response = await original.call(action, request);
    const ink = new URL(request.url).searchParams.get('ink');
    if (!response.ok || (ink !== 'light' && ink !== 'dark')) return response;
    const png = Buffer.from(await response.arrayBuffer());
    const image = nativeImage.createFromBuffer(png);
    const inverted = image.isEmpty() ? null : inkIcon(image.toBitmap(), ink);
    const body = inverted ? nativeImage.createFromBitmap(inverted, image.getSize()).toPNG() : png;
    return new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': 'image/png' } });
  };
}
