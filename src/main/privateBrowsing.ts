import { session, type Session, type WebContents } from 'electron';

/*
 * Private windows, as Chrome's Incognito (⌘⇧N, `window.newPrivate`). A private window shows a
 * private space (TabManager.isPrivate), whose web pages run in a session kept in memory: no
 * `persist:` partition, so Chromium writes nothing of it to the profile (cookies, storage, cache;
 * tested on Electron 45.8: no trace of a page's cookie or localStorage in userData after quit).
 * Its browser:// pages stay in the default session: they keep no site data, and their IPC and
 * crx:// icons need it.
 *
 * All private windows share one session, as Chrome's do: a site signed in to in one is signed in
 * in the others. When the last of them closes, the session's data is cleared and the next private
 * window gets a new session, under another partition name, so nothing of the old one reaches it.
 *
 * Electron loads no extension into a session in memory ("Extensions cannot be loaded in a
 * temporary session", tested), so extensions do not run in private windows. The handlers the
 * default session has (site permissions, downloads, screen sharing, request headers) are
 * installed on each private session as it is made (onPrivateSession): without a permission
 * handler Electron grants every permission (tested: Notification.requestPermission() → granted).
 *
 * What else a private window leaves out, each in its own module: history (TabManager.recordVisit),
 * session.json (main.ts saveSession), ⌘⇧T's file (closedTabs.ts keeps a stack of its own in memory),
 * the archive (TabManager.archiveTab), the downloads list file (downloads.ts), remembered permission
 * decisions (sitePermissions.ts) and certificate exceptions (loadErrors.ts). See
 * docs/architecture/private-windows.md.
 */

const PARTITION_PREFIX = 'sygn-private-';
let generation = 0;
let current: Session | null = null;
/** Every private session of this run, the ended ones too (their pages may still be closing). */
const privateSessions = new WeakSet<Session>();
const setups: Array<(ses: Session) => void> = [];
const ends: Array<() => void> = [];

/**
 * Set up each private session as it is made: the handlers the default session has. Runs at once
 * for the session of the private windows open now, if any.
 */
export function onPrivateSession(setup: (ses: Session) => void): void {
  setups.push(setup);
  if (current) setup(current);
}

/** Forget what the private windows left in memory (decisions, exceptions, closed tabs, downloads) once the last closes. */
export function onPrivateSessionEnd(end: () => void): void {
  ends.push(end);
}

/** The session of the private windows: the current one, or a new, empty one when none is open. */
export function privateSession(): Session {
  if (!current) {
    current = session.fromPartition(`${PARTITION_PREFIX}${generation++}`);
    privateSessions.add(current);
    for (const setup of setups) setup(current);
  }
  return current;
}

/** The session of the private windows open now, if any. */
export function currentPrivateSession(): Session | null {
  return current;
}

/** Whether `ses` is a private window's session. */
export function isPrivateSession(ses: Session | null | undefined): boolean {
  return !!ses && privateSessions.has(ses);
}

/** Whether a page runs in a private window's session. */
export function isPrivatePage(wc: WebContents | null | undefined): boolean {
  return !!wc && !wc.isDestroyed() && isPrivateSession(wc.session);
}

/**
 * The last private window closed: what the private windows left in memory goes, and so does the
 * session's data (cookies, storage, cache, HTTP sign-ins). The next private window gets a new session.
 */
export async function endPrivateSession(): Promise<void> {
  const ses = current;
  if (!ses) return;
  current = null;
  for (const end of ends) {
    try {
      end();
    } catch (err) {
      console.error('[Private] Failed to forget:', err);
    }
  }
  try {
    await ses.clearData();
    await ses.clearCache();
    await ses.clearAuthCache();
    await ses.closeAllConnections();
  } catch (err) {
    console.error('[Private] Failed to clear the private session:', err);
  }
}
