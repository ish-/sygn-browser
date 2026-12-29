import { app, session, type Session, type WebContents } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

/*
 * Private windows, as Chrome's Incognito (⌘⇧N, `window.newPrivate`). A private window shows a
 * private space (TabManager.isPrivate), whose web pages run in a session kept in memory: no
 * `persist:` partition, so Chromium writes nothing of it to the profile (cookies, storage, cache;
 * tested on Electron 45.8: no trace of a page's cookie or localStorage in userData after quit).
 * Its browser:// pages stay in the default session: they keep no site data, and their IPC and
 * crx:// icons need it.
 *
 * Each private window has a session of its own, as Safari's private tabs do: a site signed in to in
 * one is not signed in in another, and its cookies and storage cannot link the two. A window split off
 * from a private window (Move Tab to New Window, Open Link in New Window) keeps its session: its
 * pages came from there. When the last window of a session closes, the session's data is cleared;
 * a new private window gets a new session, under another partition name, so nothing of an old one
 * reaches it.
 *
 * Electron loads no extension into a session in memory ("Extensions cannot be loaded in a
 * temporary session", tested). So while no extension is allowed in private windows, they stay in
 * memory; once one is (privateExtensions.ts), a new private session is a `persist:` partition
 * instead, under userData/Partitions/sygn-private-<n>, deleted when its last window closes, at
 * quit and at the next start (wipePrivatePartitions), whichever comes first. The handlers the
 * default session has (site permissions, downloads, screen sharing, request headers) are
 * installed on each private session as it is made (onPrivateSession): without a permission
 * handler Electron grants every permission (tested: Notification.requestPermission() → granted).
 *
 * What else a private window leaves out, each in its own module: history (TabManager.recordVisit),
 * session.json (main.ts saveSession), ⌘⇧T's file (closedTabs.ts keeps a stack per session in memory),
 * the archive (TabManager.archiveTab), the downloads list file (downloads.ts), remembered permission
 * decisions (sitePermissions.ts) and certificate exceptions (loadErrors.ts). See
 * docs/architecture/private-windows.md.
 */

const PARTITION_PREFIX = 'sygn-private-';
let generation = 0;
/** Whether a new private session must be kept on disk: extensions run only there (privateExtensions.ts). */
let onDisk: () => boolean = () => false;
/** Each private session's partition, for browserAction calls that name it (the title bar strip). */
const partitions = new WeakMap<Session, string>();
/** The private sessions whose windows are open, oldest first. */
const live = new Set<Session>();
/** Every private session of this run, the ended ones too (their pages may still be closing). */
const privateSessions = new WeakSet<Session>();
const setups: Array<(ses: Session) => void> = [];
const ends: Array<(ses: Session) => void> = [];

/**
 * Set up each private session as it is made: the handlers the default session has. Runs at once
 * for the sessions of the private windows open now.
 */
export function onPrivateSession(setup: (ses: Session) => void): void {
  setups.push(setup);
  for (const ses of live) setup(ses);
}

/** Forget what a session's windows left in memory (decisions, exceptions, closed tabs, downloads) once the last of them closes. */
export function onPrivateSessionEnd(end: (ses: Session) => void): void {
  ends.push(end);
}

/** Make new private sessions `persist:` partitions while `test` holds (an extension is allowed in them). */
export function keepPrivateSessionsOnDiskWhen(test: () => boolean): void {
  onDisk = test;
}

/** A new private session, empty: for a new private window (⌘⇧N). */
export function newPrivateSession(): Session {
  const name = `${onDisk() ? 'persist:' : ''}${PARTITION_PREFIX}${generation++}`;
  const ses = session.fromPartition(name);
  partitions.set(ses, name);
  privateSessions.add(ses);
  live.add(ses);
  for (const setup of setups) setup(ses);
  return ses;
}

/** The sessions of the private windows open now. */
export function livePrivateSessions(): Session[] {
  return [...live];
}

/** The partition a private session was made from ('persist:sygn-private-0', 'sygn-private-1'). */
export function partitionOf(ses: Session): string | undefined {
  return partitions.get(ses);
}

/** Whether `ses` is a private window's session. */
export function isPrivateSession(ses: Session | null | undefined): boolean {
  return !!ses && privateSessions.has(ses);
}

/** Whether `ses` is a private session not ended yet: one of a private window open now. */
export function isLivePrivateSession(ses: Session | null | undefined): boolean {
  return !!ses && live.has(ses);
}

/** Whether a page runs in a private window's session. */
export function isPrivatePage(wc: WebContents | null | undefined): boolean {
  return !!wc && !wc.isDestroyed() && isPrivateSession(wc.session);
}

/**
 * The last window of a private session closed: what its windows left in memory goes, and so does
 * the session's data (cookies, storage, cache, HTTP sign-ins).
 */
export async function endPrivateSession(ses: Session): Promise<void> {
  if (!live.delete(ses)) return;
  for (const end of ends) {
    try {
      end(ses);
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
    console.error('[Private] Failed to clear a private session:', err);
  }
  // On disk (extensions run there): its folder goes too. Chromium may still hold files of it open
  // and write some again; the next start deletes what is left.
  const dir = ses.getStoragePath();
  if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch((err) => console.error('[Private] Failed to delete', dir, err));
}

/** The private sessions' folders that a run left on disk (wipePrivatePartitions). */
function partitionDirs(): string[] {
  const root = path.join(app.getPath('userData'), 'Partitions');
  try {
    return fs.readdirSync(root).filter((name) => name.startsWith(PARTITION_PREFIX)).map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

/**
 * Delete what private sessions kept on disk: at start, before any private window (a crash, or files
 * Chromium wrote after endPrivateSession), and at quit, when no window's 'closed' ends them.
 */
export function wipePrivatePartitions(): void {
  for (const dir of partitionDirs()) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.error('[Private] Failed to delete', dir, err);
    }
  }
}
