import { session, type Session } from 'electron';
import { startPrivateLibrary } from './extensions';
import { closeExtensionPopup } from './extensionPopup';
import { fileAccessAllowed, privateWindowsAllowed, setPrivateWindowsAllowed } from './extensionPermissions';
import { notifyExtensionsChanged } from './installedExtensions';
import { keepPrivateSessionsOnDiskWhen, onPrivateSession, onPrivateSessionEnd, partitionOf } from './privateBrowsing';

/*
 * Extensions in private windows, as Chrome's "Allow in Incognito": off for each extension until
 * allowed on browser://extensions (`privateWindows` in extension-permissions.json).
 *
 * Electron loads no extension into a session in memory, so while one that is on is allowed, a new
 * private session is a partition on disk (privateBrowsing.ts keepPrivateSessionsOnDiskWhen), deleted
 * when its last window closes, at quit and at the next start. Each such session gets a library of
 * its own (extensions.ts startPrivateLibrary) and a copy of every allowed extension that is on,
 * loaded from the same folder: with the manifest its site access gives it, and `allowFileAccess` as
 * set. A copy has storage of its own, empty at first, as in Chrome's "split" incognito mode, for
 * every extension: Chrome runs most of them "spanning", one copy for both, which Electron cannot
 * (an extension's pages and worker live in one session).
 *
 * The copies follow the default session: an extension loaded there (turned on, updated, loaded
 * again for its site access, permissions or file access) is loaded again in every private session
 * on disk, and one unloaded there leaves them. A private window in memory, opened while no
 * extension was allowed, stays without: allowing one reaches the private windows opened after.
 */

/** Private sessions on disk that are open, each with its library. */
const libraries = new Map<Session, unknown>();
/** Syncs run one at a time, in order. */
let queue: Promise<void> = Promise.resolve();
/** Per extension, the sessions whose copy waits for a sync that has not started. */
const pending = new Map<string, Set<Session>>();

/** Whether an extension that is on may run in private windows: new private sessions then go on disk. */
function anyAllowed(): boolean {
  return session.defaultSession.extensions.getAllExtensions().some((ext) => privateWindowsAllowed(ext.id));
}

/** Load `ext` (the default session's) into `ses`, and start its MV3 worker, as installedExtensions.ts loadAndStart does. */
async function loadCopy(ses: Session, ext: Electron.Extension) {
  const copy = await ses.extensions.loadExtension(ext.path, { allowFileAccess: fileAccessAllowed(ext.id) });
  const manifest = copy.manifest as { manifest_version?: number; background?: { service_worker?: string } };
  if (manifest.manifest_version === 3 && manifest.background?.service_worker) {
    await ses.serviceWorkers.startWorkerForScope(`chrome-extension://${copy.id}`).catch(() => {});
  }
}

/** The session's copy of `id` made to match the default session: unloaded, then loaded again if it is on there and allowed. */
async function syncCopy(ses: Session, id: string) {
  if (!libraries.has(ses)) return;
  if (ses.extensions.getExtension(id)) {
    closeExtensionPopup(id, ses);
    ses.extensions.removeExtension(id);
  }
  const ext = session.defaultSession.extensions.getExtension(id);
  if (!ext || !privateWindowsAllowed(id)) return;
  try {
    await loadCopy(ses, ext);
  } catch (err) {
    console.error(`[Extensions] ${ext.name} not loaded in a private window:`, err);
  }
}

/**
 * Sync `id`'s copy in `sessions` (every private session on disk), once for the events of one change:
 * a reload unloads, then loads a moment later, and each comes as an event.
 */
function schedule(id: string, sessions: Iterable<Session> = libraries.keys()) {
  const waiting = pending.get(id);
  if (waiting) {
    for (const ses of sessions) waiting.add(ses);
    return;
  }
  const these = new Set(sessions);
  if (these.size === 0) return;
  pending.set(id, these);
  queue = queue
    .then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    .then(async () => {
      pending.delete(id);
      for (const ses of these) await syncCopy(ses, id);
    })
    .catch((err) => console.error('[Extensions] private windows:', err));
}

/** A new private session: on disk, it gets a library and the allowed extensions' copies. */
function startSession(ses: Session) {
  // In memory: Electron loads no extension there
  if (!ses.getStoragePath()) return;
  const library = startPrivateLibrary(ses);
  if (!library) return;
  libraries.set(ses, library);
  for (const ext of session.defaultSession.extensions.getAllExtensions()) {
    if (privateWindowsAllowed(ext.id)) schedule(ext.id, [ses]);
  }
}

/** Its last window closed: the copies go before its data and folder do (privateBrowsing.ts endPrivateSession). */
function endSession(ses: Session) {
  if (!libraries.delete(ses)) return;
  for (const ext of ses.extensions.getAllExtensions()) {
    closeExtensionPopup(ext.id, ses);
    ses.extensions.removeExtension(ext.id);
  }
}

/** After setupExtensions, before any private window. */
export function setupPrivateExtensions() {
  keepPrivateSessionsOnDiskWhen(anyAllowed);
  onPrivateSession(startSession);
  onPrivateSessionEnd(endSession);
  const extensions = session.defaultSession.extensions;
  // One listener per module that follows the extensions (the library, the Web Store's, the menu,
  // commands, omnibox…): this one is the eleventh, over Node's warning at ten. Not a leak.
  extensions.setMaxListeners(Math.max(extensions.getMaxListeners(), 20));
  extensions.on('extension-loaded', (_event, ext) => schedule(ext.id));
  extensions.on('extension-unloaded', (_event, ext) => schedule(ext.id));
}

/**
 * The partition whose extensions act in a private window of `ses`, for browserAction calls that
 * name it (the title bar strip, the overlay); null for a session in memory, which has none.
 */
export function privateExtensionsPartition(ses: Session): string | null {
  return libraries.has(ses) ? partitionOf(ses) ?? null : null;
}

/** From browser://extensions: let it run in private windows, or not. Private windows on disk that are open follow at once. */
export function setPrivateWindowsFromPage(id: string, allowed: boolean) {
  setPrivateWindowsAllowed(id, allowed);
  schedule(id);
  notifyExtensionsChanged();
}
