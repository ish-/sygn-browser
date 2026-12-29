import { app, session } from 'electron';
import * as path from 'path';
import { readJson } from './extensionLocale';
import { parsePrivacyPractices, type PrivacyPractices } from './privacyPractices';
import { writeFileAtomic } from './writeFileAtomic';

/**
 * The data an extension handles, as its developer disclosed it on its Chrome Web Store listing
 * ("Privacy practices", privacyPractices.ts), and what of it the user agreed to:
 * - before an install, the confirmation shows it, and Add extension agrees to it (extensions.ts
 *   confirmInstall);
 * - for each update offered, the listing is read again: an update whose listing names a kind of
 *   data the user did not agree to waits for the user, as one that adds permissions does, and
 *   installing it agrees to it (extensionUpdates.ts).
 * The listing describes the extension as published now, not a given version.
 *
 * Read with Node's fetch, as the updates are, without the profile's cookies, in English
 * (`hl=en`, which the parsing needs).
 *
 * Saved in extension-privacy.json: `{ id: { kind, handles: [...], at } }`, what was agreed to.
 */

const LISTING_TIMEOUT_MS = 10 * 1000;

export interface AgreedPractices {
  kind: PrivacyPractices['kind'];
  /** The kinds of data agreed to. */
  handles: string[];
  /** When, ms. */
  at: number;
}

let store: Record<string, AgreedPractices> | null = null;

const storeFile = () => path.join(app.getPath('userData'), 'extension-privacy.json');
const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []);

function entries(): Record<string, AgreedPractices> {
  if (store) return store;
  store = {};
  const saved = readJson(storeFile());
  if (saved && typeof saved === 'object') {
    for (const [id, entry] of Object.entries(saved as Record<string, any>)) {
      const kind = entry?.kind;
      if (!/^[a-p]{32}$/.test(id) || (kind !== 'none' && kind !== 'some' && kind !== 'undisclosed')) continue;
      store[id] = { kind, handles: strings(entry.handles), at: typeof entry.at === 'number' ? entry.at : 0 };
    }
  }
  return store;
}

function save() {
  try {
    writeFileAtomic(storeFile(), JSON.stringify(entries(), null, 2));
  } catch (err) {
    console.error('[Extensions] Failed to save extension-privacy.json:', err);
  }
}

/** What the user agreed to for `id`, if anything. */
export function agreedPractices(id: string): AgreedPractices | undefined {
  return entries()[id];
}

/** The user installed or updated `id` having seen `practices`. */
export function agreeToPractices(id: string, practices: PrivacyPractices) {
  entries()[id] = { kind: practices.kind, handles: [...practices.handles], at: Date.now() };
  save();
}

export function forgetExtensionPrivacy(id: string) {
  if (!entries()[id]) return;
  delete entries()[id];
  save();
}

/** The extension's privacy practices from its Web Store listing; throws with what went wrong. */
export async function fetchPrivacyPractices(id: string): Promise<PrivacyPractices> {
  const response = await fetch(`https://chromewebstore.google.com/detail/${id}?hl=en`, {
    headers: { 'User-Agent': session.defaultSession.getUserAgent(), 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`the Web Store answered HTTP ${response.status}`);
  // An ID the store does not have redirects to its front page
  if (!new URL(response.url).pathname.startsWith('/detail/')) throw new Error('it is not in the Web Store');
  const practices = parsePrivacyPractices(await response.text());
  if (!practices) throw new Error('its listing has no privacy practices Sygn can read');
  return practices;
}

/** The practices as lines for the install confirmation. */
export function practicesText(practices: PrivacyPractices | null, error?: string): string {
  if (!practices) {
    return `Its data practices could not be read from the Web Store (${error ?? 'unknown error'}). Adding it agrees to whatever data it handles.`;
  }
  const lines = [practices.statement];
  if (practices.kind === 'some') lines.push(`It handles:\n${practices.handles.map((kind) => `• ${kind}`).join('\n')}`);
  if (practices.declares.length > 0) lines.push(`The developer declares that your data is:\n${practices.declares.map((d) => `• ${d}`).join('\n')}`);
  return lines.join('\n\n');
}
