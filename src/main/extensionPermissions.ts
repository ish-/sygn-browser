import { app } from 'electron';
import * as path from 'path';
import { readJson } from './extensionLocale';
import { writeFileAtomic } from './writeFileAtomic';

/**
 * API permissions the user took from an extension on browser://extensions ("tabs", "cookies"…).
 * As with sites (extensionSiteAccess.ts), Electron has no way to withhold a permission at run time,
 * so a revoked permission is left out of the manifest.json the extension loads with
 * (dropRevokedPermissions, called from prepareManifest), and the extension is loaded again. The extension
 * may not expect it and stop working; the page says so.
 *
 * Chromium enforces what it implements itself (storage, scripting, webRequest,
 * declarativeNetRequest…) from the loaded manifest. electron-chrome-extensions puts its APIs
 * (cookies, contextMenus, notifications, webNavigation, tabs, windows, action) in every extension
 * and only checks `nativeMessaging`: enforceLibraryPermissions makes its router check the others
 * too, for calls and for event listeners, so a permission that is not in the loaded manifest,
 * revoked or never declared, gets nothing.
 *
 * Also here: whether the user let the extension's content scripts onto the results pages of the
 * built-in search engines, which are closed to them by default (extensionSiteAccess.ts,
 * excludeSearchPages).
 *
 * And whether it may read file:// URLs (Chrome's "Allow access to file URLs", off by default):
 * Electron's `loadExtension(path, { allowFileAccess })`, which prepareOnLoad passes on each load.
 * Our own pages are not file:// (appPages.ts), so this reaches local files only.
 *
 * And whether it runs in private windows (Chrome's "Allow in Incognito", off by default): a copy of
 * its own in each private window's session (privateExtensions.ts).
 *
 * Saved in extension-permissions.json:
 * `{ id: { revoked?: ["cookies"], searchPages?: true, fileAccess?: true, privateWindows?: true } }`.
 */

export interface PermissionsEntry {
  revoked?: string[];
  /** Its content scripts may run on search results pages. */
  searchPages?: true;
  /** It may read file:// URLs. */
  fileAccess?: true;
  /** It runs in private windows. */
  privateWindows?: true;
}

type SavedEntry = { revoked?: unknown; searchPages?: unknown; fileAccess?: unknown; privateWindows?: unknown };

let store: Record<string, PermissionsEntry> | null = null;
const storeFile = () => path.join(app.getPath('userData'), 'extension-permissions.json');

const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []);
const isMatchPattern = (p: string) => p === '<all_urls>' || p.includes('://');

/** The entry without empty parts, or undefined when nothing is left. */
function clean(entry: SavedEntry | undefined): PermissionsEntry | undefined {
  const revoked = strings(entry?.revoked);
  const result: PermissionsEntry = {};
  if (revoked.length > 0) result.revoked = [...new Set(revoked)];
  if (entry?.searchPages === true) result.searchPages = true;
  if (entry?.fileAccess === true) result.fileAccess = true;
  if (entry?.privateWindows === true) result.privateWindows = true;
  return Object.keys(result).length > 0 ? result : undefined;
}

function entries(): Record<string, PermissionsEntry> {
  if (store) return store;
  const saved = readJson(storeFile());
  store = {};
  if (saved && typeof saved === 'object') {
    for (const [id, entry] of Object.entries(saved as Record<string, SavedEntry>)) {
      const kept = clean(entry);
      if (/^[a-p]{32}$/.test(id) && kept) store[id] = kept;
    }
  }
  return store;
}

/** Put `entry` in place of the extension's (undefined: none) and save. */
function put(id: string, entry: PermissionsEntry | undefined) {
  const all = entries();
  const kept = clean(entry);
  if (kept) all[id] = kept;
  else delete all[id];
  writeFileAtomic(storeFile(), JSON.stringify(all, null, 2));
}

/** The API permissions a manifest declares (MV2 lists hosts among them: those are sites). */
export function apiPermissions(manifest: any): string[] {
  return strings(manifest?.permissions).filter((p) => !isMatchPattern(p));
}

/** The permissions taken from the extension. */
export function revokedPermissions(id: string): string[] {
  return [...(entries()[id]?.revoked ?? [])];
}

/** Take a permission away, or give it back; the extension's manifest follows at its next load. */
export function setPermissionRevoked(id: string, permission: string, revoked: boolean) {
  const entry = entries()[id];
  const list = new Set(entry?.revoked ?? []);
  if (revoked) list.add(permission);
  else list.delete(permission);
  put(id, { ...entry, revoked: [...list] });
}

/** Its content scripts may run on search results pages. */
export function searchPagesAllowed(id: string): boolean {
  return entries()[id]?.searchPages === true;
}

export function setSearchPagesAllowed(id: string, allowed: boolean) {
  const { searchPages: _, ...rest } = entries()[id] ?? {};
  put(id, allowed ? { ...rest, searchPages: true } : rest);
}

/** It may read file:// URLs (loaded with `allowFileAccess`). */
export function fileAccessAllowed(id: string): boolean {
  return entries()[id]?.fileAccess === true;
}

export function setFileAccessAllowed(id: string, allowed: boolean) {
  const { fileAccess: _, ...rest } = entries()[id] ?? {};
  put(id, allowed ? { ...rest, fileAccess: true } : rest);
}

/** It runs in private windows (privateExtensions.ts). */
export function privateWindowsAllowed(id: string): boolean {
  return entries()[id]?.privateWindows === true;
}

export function setPrivateWindowsAllowed(id: string, allowed: boolean) {
  const { privateWindows: _, ...rest } = entries()[id] ?? {};
  put(id, allowed ? { ...rest, privateWindows: true } : rest);
}

/** Whether a manifest asks for file:// URLs at all (`<all_urls>`, `file:` patterns): else allowing them does nothing. */
export function asksForFileUrls(manifest: any): boolean {
  const patterns = [
    ...strings(manifest?.permissions),
    ...strings(manifest?.host_permissions),
    ...(Array.isArray(manifest?.content_scripts) ? manifest.content_scripts : []).flatMap((cs: any) => strings(cs?.matches)),
  ];
  return patterns.some((p) => p === '<all_urls>' || p.startsWith('file:'));
}

/** The extension's entry as it is, to put back with restorePermissions after a reload that failed. */
export function snapshotPermissions(id: string): PermissionsEntry | undefined {
  return structuredClone(entries()[id]);
}

export function restorePermissions(id: string, snapshot: PermissionsEntry | undefined) {
  put(id, snapshot);
}

export function forgetExtensionPermissions(id: string) {
  if (entries()[id]) put(id, undefined);
}

/** Leave the revoked permissions out of `manifest` (a copy about to be written). Returns whether it took any out. */
export function dropRevokedPermissions(id: string, manifest: any): boolean {
  const revoked = new Set(entries()[id]?.revoked ?? []);
  if (revoked.size === 0 || !Array.isArray(manifest.permissions)) return false;
  const before = manifest.permissions.length;
  manifest.permissions = manifest.permissions.filter((p: unknown) => typeof p !== 'string' || !revoked.has(p));
  return manifest.permissions.length !== before;
}

/* ────── The library's APIs ────── */

/** Namespaces of electron-chrome-extensions that Chrome gives only with a permission of the same name. */
const GATED = new Set(['cookies', 'contextMenus', 'notifications', 'webNavigation']);

/** The parts of electron-chrome-extensions' router used here (`#ctx.router`), not public API. */
interface Router {
  session: Electron.Session;
  handlers: Map<string, { permission?: string }>;
  addListener(listener: unknown, extensionId: string, eventName: string): void;
}

/**
 * Make the library's router refuse calls to the GATED namespaces from an extension whose loaded
 * manifest lacks the permission (its own check, `handler.permission`), and leave out its event
 * listeners there. Checked at start: a library update that changes the router logs an error, and
 * those APIs stay open to every extension, as before.
 */
export function enforceLibraryPermissions(library: unknown) {
  const router = (library as { ctx?: { router?: Partial<Router> } } | null)?.ctx?.router;
  if (!(router?.handlers instanceof Map) || typeof router.addListener !== 'function' || !router.session) {
    console.error('[Extensions] electron-chrome-extensions internals changed: permissions of its APIs are not checked');
    return;
  }
  for (const [name, handler] of router.handlers) {
    const namespace = name.split('.')[0];
    if (GATED.has(namespace) && !handler.permission) handler.permission = namespace;
  }
  const add = router.addListener.bind(router);
  const ses = router.session;
  router.addListener = (listener, extensionId, eventName) => {
    const namespace = String(eventName).split('.')[0];
    if (GATED.has(namespace)) {
      const permissions = ses.extensions.getExtension(extensionId)?.manifest?.permissions;
      if (!Array.isArray(permissions) || !permissions.includes(namespace)) return;
    }
    add(listener, extensionId, eventName);
  };
}
