import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { readJson } from './extensionLocale';
import { dropRevokedPermissions, fileAccessAllowed, searchPagesAllowed } from './extensionPermissions';
import { writeFileAtomic } from './writeFileAtomic';

/**
 * Which sites an extension may read and change, as Chrome's "This can read and change site data"
 * sets it: when you click the extension, on specific sites, or on all sites.
 *
 * Electron 45 cannot withhold host permissions at run time (no API in session.extensions, no
 * activeTab grant on a click). So the only lever is the manifest: an extension restricted to some
 * sites gets a manifest.json whose host permissions and content script matches are narrowed to
 * those sites, and is loaded again (extensionMenu.ts). The manifest as published is kept beside it
 * in ORIGINAL_MANIFEST; with access to all sites again (and nothing else taken away: the API
 * permissions of extensionPermissions.ts, search results pages) it goes back. prepareOnLoad wraps
 * session.extensions.loadExtension, so every load (startup, an install from the Web Store, turning
 * it on, an update) gets its manifest first, and no extension runs a moment with more.
 *
 * Saved in extension-site-access.json: `{ id: { all?, sites, days?, ask? } }`, the user's choice.
 * Without one, an extension that asks for every site (`<all_urls>`, `*://*\/*`…) waits for a click,
 * and one that asks for some sites has them. Sites are rules: `example.com` (with its `www.`) or
 * `*.example.com` (with every subdomain). Sites granted by a click last until quit (`temporary`);
 * sites allowed for a day (`days`) until their time, when the extension is loaded again without
 * them (onDayGrantsExpired). In Ask mode (`ask`) opening a page of a site it asks for but may not
 * read asks the user (extensionAsk.ts).
 */

/** The published manifest, beside the narrowed manifest.json. No leading `_`: Chromium reserves those names. */
export const ORIGINAL_MANIFEST = 'manifest.sygn-original.json';

/** What the extension's menu shows checked for a page: no access (when you click it, or asking), for a day, the site, all sites. */
export type SiteAccess = 'click' | 'ask' | 'day' | 'site' | 'all';
/** What browser://extensions shows: Chrome's three choices, and Ask. */
export type SiteAccessMode = 'click' | 'ask' | 'specific' | 'all';

/** How long "for a day" lasts. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Everything browser://extensions shows about an extension's sites. */
export interface SiteAccessDetails {
  mode: SiteAccessMode;
  /** No choice made: the default (a click for an extension that asks for every site). */
  byDefault: boolean;
  /** It asks for every site, so any site can be allowed. */
  asksForAll: boolean;
  /** Match patterns it asks for, as published: host permissions and content scripts. */
  asks: string[];
  /** Sites allowed besides clicks (rules). */
  allowed: string[];
  /** Sites a click gave it until quit. */
  untilQuit: string[];
  /** Sites allowed for a day, and when that ends (ms since the epoch). */
  forADay: { rule: string; until: number }[];
  /** `optional_host_permissions`: Electron never grants these (docs/EXTENSIONS.md, chrome.permissions). */
  optional: string[];
}

interface Entry {
  /** Chosen On All Sites: kept, so the default does not restrict it again. */
  all?: true;
  /** Rules of the sites it may read and change besides clicks. */
  sites: string[];
  /** Rules allowed for a day: rule → when that ends (ms since the epoch). */
  days?: Record<string, number>;
  /** Ask mode: opening a page it asks for but may not read asks the user (extensionAsk.ts). */
  ask?: true;
}

let store: Record<string, Entry> | null = null;
/** Sites granted by a click on the extension, until quit. */
const temporary = new Map<string, Set<string>>();

const storeFile = () => path.join(app.getPath('userData'), 'extension-site-access.json');
const EXTENSION_ID = /^[a-p]{32}$/;

function entries(): Record<string, Entry> {
  if (store) return store;
  const saved = readJson(storeFile());
  store = {};
  const now = Date.now();
  if (saved && typeof saved === 'object') {
    for (const [id, entry] of Object.entries(saved as Record<string, { all?: unknown; sites?: unknown; days?: unknown; ask?: unknown }>)) {
      const sites = Array.isArray(entry?.sites) ? entry.sites.filter((s): s is string => typeof s === 'string') : [];
      if (entry?.all === true) {
        store[id] = { all: true, sites };
        continue;
      }
      const kept: Entry = { sites };
      // Grants that ended while Sygn was closed are gone before anything loads
      const days = Object.entries(entry?.days && typeof entry.days === 'object' ? entry.days : {}).filter(
        (pair): pair is [string, number] => typeof pair[1] === 'number' && pair[1] > now,
      );
      if (days.length > 0) kept.days = Object.fromEntries(days);
      if (entry?.ask === true) kept.ask = true;
      store[id] = kept;
    }
  }
  scheduleExpiry();
  return store;
}

function save() {
  writeFileAtomic(storeFile(), JSON.stringify(entries(), null, 2));
  scheduleExpiry();
}

/* ────── Sites for a day ────── */

let expiryTimer: NodeJS.Timeout | undefined;
let dayGrantsExpired: (ids: string[]) => void = () => {};

/** `onExpired` gets the extensions whose day grants just ended, to load them again without them. */
export function onDayGrantsExpired(onExpired: (ids: string[]) => void) {
  dayGrantsExpired = onExpired;
  entries();
}

/** The rules allowed for a day that have not ended. */
function dayRules(entry: Entry | undefined): string[] {
  const now = Date.now();
  return Object.entries(entry?.days ?? {}).filter(([, until]) => until > now).map(([rule]) => rule);
}

/** A timer for the next day grant to end; then it is dropped, and its extension loaded again. */
function scheduleExpiry() {
  clearTimeout(expiryTimer);
  const ends = Object.values(store ?? {}).flatMap((entry) => Object.values(entry.days ?? {}));
  if (ends.length === 0) return;
  // A timer cannot wait longer than 2^31 - 1 ms; it then just looks again.
  const wait = Math.min(Math.max(0, Math.min(...ends) - Date.now()) + 50, 2 ** 31 - 1);
  expiryTimer = setTimeout(() => {
    const now = Date.now();
    const ids: string[] = [];
    for (const [id, entry] of Object.entries(entries())) {
      if (!entry.days) continue;
      const left = Object.entries(entry.days).filter(([, until]) => until > now);
      if (left.length === Object.keys(entry.days).length) continue;
      if (left.length > 0) entry.days = Object.fromEntries(left);
      else delete entry.days;
      ids.push(id);
    }
    save();
    if (ids.length > 0) dayGrantsExpired(ids);
  }, wait);
  expiryTimer.unref?.();
}

/* ────── Sites and rules ────── */

/** The site of a page: its host without `www.`, for http(s) only; null for any other page. */
export function siteOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

/** A host part of a match pattern: `*` for any host, `sub` for the host and its subdomains. */
interface HostPattern {
  host: string;
  sub: boolean;
}

/** `example.com` stands for itself and its `www.` (not an address or a single label); `*.example.com` for it and every subdomain. */
function hostsOfRule(rule: string): HostPattern[] {
  if (rule.startsWith('*.')) return [{ host: rule.slice(2), sub: true }];
  const plain = rule.includes('.') && !/^[\d.]+$/.test(rule) && !rule.startsWith('[');
  return plain ? [{ host: rule, sub: false }, { host: `www.${rule}`, sub: false }] : [{ host: rule, sub: false }];
}

const hostIn = (p: HostPattern, host: string) =>
  p.host === '*' || (p.sub ? host === p.host || host.endsWith(`.${p.host}`) : host === p.host);

export function ruleMatchesHost(rule: string, host: string): boolean {
  return hostsOfRule(rule).some((p) => hostIn(p, host.toLowerCase()));
}

function ruleMatchesUrl(rule: string, url: string | undefined): boolean {
  if (!siteOf(url)) return false;
  return ruleMatchesHost(rule, new URL(url!).hostname);
}

const REGEX_CHARS = /[\\^$()|+?{}[\]]/;

/**
 * A site typed on browser://extensions as a rule: `example.com`, `*.example.com`, or a URL or
 * match pattern of one (scheme, port and path dropped). Throws with what to type instead.
 * Not regular expressions: Chromium restricts an extension only through match patterns.
 */
export function parseSiteRule(input: string): string {
  const text = input.trim().toLowerCase();
  if (!text) throw new Error('Type a site, such as example.com or *.example.com');
  if (REGEX_CHARS.test(text)) {
    throw new Error('Regular expressions cannot restrict an extension: Chromium takes match patterns. Type example.com, or *.example.com for every subdomain');
  }
  let host = text.replace(/^[a-z*][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:(\d+|\*)$/, '');
  const sub = host.startsWith('*.');
  if (sub) host = host.slice(2);
  else host = host.replace(/^www\./, '');
  if (!host || host === '*') throw new Error('For every site, choose On all sites');
  if (host.includes('*')) throw new Error('A * may only come first, as in *.example.com');
  let parsed: string;
  try {
    parsed = new URL(`http://${host}/`).hostname; // IDN to punycode
  } catch {
    throw new Error(`${input.trim()} is not a site. Type example.com or *.example.com`);
  }
  if (!/^(\[[0-9a-f:.]+\]|[a-z0-9-]+(\.[a-z0-9-]+)*)$/.test(parsed)) {
    throw new Error(`${input.trim()} is not a site. Type example.com or *.example.com`);
  }
  return (sub ? '*.' : '') + parsed;
}

/* ────── Match patterns ────── */

/** Schemes whose patterns name sites; other patterns (file:, chrome-extension:…) are left alone. */
const SITE_SCHEMES = new Set(['*', 'http', 'https', 'ws', 'wss']);

interface Pattern extends HostPattern {
  scheme: string;
  /** With its colon, or ''. */
  port: string;
  path: string;
}

function parsePattern(pattern: string): Pattern | 'all' | null {
  if (pattern === '<all_urls>') return 'all';
  const m = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)$/.exec(pattern);
  if (!m) return null;
  const [, scheme, authority, pathPart] = m;
  let host = authority;
  let port = '';
  const colon = authority.startsWith('[') ? authority.indexOf(':', authority.indexOf(']')) : authority.lastIndexOf(':');
  if (colon >= 0) {
    host = authority.slice(0, colon);
    port = authority.slice(colon);
  }
  host = host.toLowerCase();
  const sub = host.startsWith('*.');
  return { scheme, host: sub ? host.slice(2) : host, sub, port, path: pathPart };
}

/** A site pattern: `<all_urls>` or one of SITE_SCHEMES. */
function sitePattern(pattern: string): Pattern | null {
  const p = parsePattern(pattern);
  if (p === 'all') return { scheme: '*', host: '*', sub: false, port: '', path: '/*' };
  return p && SITE_SCHEMES.has(p.scheme) ? p : null;
}

const globRegExp = (glob: string) => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

/** Whether a match pattern covers an http(s) page (ports and paths included). */
function patternMatchesUrl(pattern: string, url: URL): boolean {
  const p = sitePattern(pattern);
  if (!p) return false;
  const scheme = url.protocol.slice(0, -1);
  if (p.scheme === '*' ? scheme !== 'http' && scheme !== 'https' : p.scheme !== scheme) return false;
  if (!hostIn(p, url.hostname.toLowerCase())) return false;
  if (p.port && p.port !== ':*' && p.port !== `:${url.port || (scheme === 'https' ? '443' : '80')}`) return false;
  return globRegExp(p.path).test(url.pathname + url.search);
}

/** The hosts both match, as one host pattern, or null. */
function intersectHosts(a: HostPattern, b: HostPattern): HostPattern | null {
  if (a.host === '*') return b;
  if (b.host === '*') return a;
  const covers = (outer: HostPattern, inner: HostPattern) =>
    outer.sub ? inner.host === outer.host || inner.host.endsWith(`.${outer.host}`) : !inner.sub && inner.host === outer.host;
  if (covers(a, b)) return b;
  if (covers(b, a)) return a;
  return null;
}

/** A site pattern cut down to one rule: its scheme, port and path, on the hosts both match. */
function narrowSitePattern(p: Pattern, rule: string): string[] {
  return hostsOfRule(rule).flatMap((r) => {
    const h = intersectHosts(p, r);
    return h ? [`${p.scheme}://${h.sub ? '*.' : ''}${h.host}${p.port}${p.path}`] : [];
  });
}

/**
 * Every site pattern in `patterns` cut down to `rules`; other patterns kept as they are. `<all_urls>`
 * keeps its file:// part (`file:///*`), which only an extension allowed file URLs gets to use.
 */
function narrowPatterns(patterns: string[], rules: string[]): string[] {
  const result = new Set<string>();
  for (const pattern of patterns) {
    if (pattern === '<all_urls>') result.add('file:///*');
    const p = sitePattern(pattern);
    if (!p) {
      result.add(pattern);
      continue;
    }
    for (const rule of rules) for (const narrowed of narrowSitePattern(p, rule)) result.add(narrowed);
  }
  return [...result];
}

/* ────── Manifests ────── */

const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []);
const isMatchPattern = (p: string) => p === '<all_urls>' || p.includes('://');

/** The match patterns of the sites a manifest asks for: host permissions (MV2: among the permissions) and content scripts. */
export function declaredSitePatterns(manifest: any): string[] {
  const patterns = new Set([
    ...strings(manifest?.host_permissions),
    ...strings(manifest?.permissions).filter(isMatchPattern),
    ...(Array.isArray(manifest?.content_scripts) ? manifest.content_scripts : []).flatMap((cs: any) => strings(cs?.matches)),
  ]);
  return [...patterns].filter((pattern) => sitePattern(pattern) !== null);
}

function optionalSitePatterns(manifest: any): string[] {
  return [...new Set([...strings(manifest?.optional_host_permissions), ...strings(manifest?.optional_permissions).filter(isMatchPattern)])];
}

/** Whether the manifest asks for any site at all; extensions that do not have no site access to set. */
export const asksForSites = (manifest: any) => declaredSitePatterns(manifest).length > 0;

/** Whether it asks for every site: a pattern of any host. Such an extension waits for a click by default. */
export const asksForAllSites = (manifest: any) => declaredSitePatterns(manifest).some((p) => sitePattern(p)!.host === '*');

/** Whether the manifest asks for this page. */
export function asksForUrl(manifest: any, url: string | undefined): boolean {
  if (!siteOf(url)) return false;
  const u = new URL(url!);
  return declaredSitePatterns(manifest).some((pattern) => patternMatchesUrl(pattern, u));
}

/** Whether a rule meets anything the manifest asks for. */
function asksForRule(manifest: any, rule: string): boolean {
  return declaredSitePatterns(manifest).some((pattern) => narrowSitePattern(sitePattern(pattern)!, rule).length > 0);
}

/** The manifest with its sites cut down to `rules`. A content script left with no match goes. */
function narrowManifest(original: any, rules: string[]): any {
  const manifest = structuredClone(original);
  if (Array.isArray(manifest.host_permissions)) manifest.host_permissions = narrowPatterns(strings(manifest.host_permissions), rules);
  if (Array.isArray(manifest.permissions)) {
    const permissions = strings(manifest.permissions);
    manifest.permissions = [
      ...permissions.filter((p) => !isMatchPattern(p)),
      ...narrowPatterns(permissions.filter(isMatchPattern), rules),
    ];
  }
  if (Array.isArray(manifest.content_scripts)) {
    manifest.content_scripts = manifest.content_scripts
      .map((cs: any) => ({ ...cs, matches: narrowPatterns(strings(cs?.matches), rules) }))
      .filter((cs: any) => cs.matches.length > 0);
    if (manifest.content_scripts.length === 0) delete manifest.content_scripts;
  }
  return manifest;
}

/* ────── Search results pages ────── */

/**
 * The results pages of the built-in search engines (BUILTIN_SEARCH_ENGINES), as content script
 * `exclude_globs`: Chromium matches them against the whole URL, `*` for any run of characters and
 * `?` for one. `www.google.*` takes Google's country domains (and could exclude some other host
 * named so: no harm). Engines the user added are not covered.
 */
export const SEARCH_RESULTS_GLOBS = [
  '*://www.google.*/search?*',
  '*://duckduckgo.com/?*',
  '*://html.duckduckgo.com/html*',
  '*://www.bing.com/search?*',
  '*://search.brave.com/search?*',
  '*://www.ecosia.org/search?*',
  '*://www.startpage.com/do/dsearch?*',
  '*://www.startpage.com/sp/search*',
];

/** Results pages to try a content script's matches on: one that matches none of them never reaches one. */
const SEARCH_RESULTS_SAMPLES = [
  'https://www.google.com/search?q=sygn',
  'https://www.google.de/search?q=sygn',
  'https://www.google.co.uk/search?q=sygn',
  'https://duckduckgo.com/?q=sygn',
  'https://html.duckduckgo.com/html/?q=sygn',
  'https://www.bing.com/search?q=sygn',
  'https://search.brave.com/search?q=sygn',
  'https://www.ecosia.org/search?q=sygn',
  'https://www.startpage.com/sp/search?query=sygn',
].map((url) => new URL(url));

const reachesSearchPages = (patterns: string[]) =>
  SEARCH_RESULTS_SAMPLES.some((url) => patterns.some((pattern) => patternMatchesUrl(pattern, url)));

/** Whether any content script of the manifest runs on a search results page unless kept off them. */
export function contentScriptsReachSearchPages(manifest: any): boolean {
  return (Array.isArray(manifest?.content_scripts) ? manifest.content_scripts : []).some((cs: any) => reachesSearchPages(strings(cs?.matches)));
}

/**
 * Keep the content scripts that reach search results pages off them, with SEARCH_RESULTS_GLOBS
 * added to their `exclude_globs`. Returns whether any was changed. Not covered: scripts an
 * extension injects (`scripting.executeScript`, `registerContentScripts`) and what its host
 * permissions give it there (`webRequest`, `cookies`).
 */
function excludeSearchPages(manifest: any): boolean {
  if (!Array.isArray(manifest.content_scripts)) return false;
  let changed = false;
  for (const cs of manifest.content_scripts) {
    if (!cs || !reachesSearchPages(strings(cs.matches))) continue;
    cs.exclude_globs = [...new Set([...strings(cs.exclude_globs), ...SEARCH_RESULTS_GLOBS])];
    changed = true;
  }
  return changed;
}

/** The manifest as published: the kept original if the extension was ever restricted, else manifest.json. */
export function originalManifest(dir: string): any {
  return readJson(path.join(dir, ORIGINAL_MANIFEST)) ?? readJson(path.join(dir, 'manifest.json'));
}

/* ────── State ────── */

/** The saved choice, or the default for this manifest. */
function accessOf(id: string, manifest: any): { all: boolean; sites: string[]; days: string[]; ask: boolean; byDefault: boolean } {
  const entry = entries()[id];
  if (entry) return { all: entry.all === true, sites: entry.sites, days: dayRules(entry), ask: entry.ask === true, byDefault: false };
  return { all: !asksForAllSites(manifest), sites: [], days: [], ask: false, byDefault: true };
}

/** Rules of the sites it may read and change now, day and click grants included, or null for all it asks for. */
function allowedRules(id: string, manifest: any): string[] | null {
  const access = accessOf(id, manifest);
  if (access.all) return null;
  return [...new Set([...access.sites, ...access.days, ...(temporary.get(id) ?? [])])];
}

/** In Ask mode: opening a page it asks for but may not read asks the user (extensionAsk.ts). */
export function asksWhenOpened(id: string): boolean {
  const entry = entries()[id];
  return entry?.ask === true && entry.all !== true;
}

/**
 * Write the manifest.json the extension in `dir` is to load with: narrowed to its allowed sites, its
 * content scripts kept off search results pages unless allowed there, without the API permissions
 * taken from it (extensionPermissions.ts); or the published one when none of these takes anything
 * away. Returns whether manifest.json changed.
 */
export function prepareManifest(id: string, dir: string): boolean {
  const manifestFile = path.join(dir, 'manifest.json');
  const originalFile = path.join(dir, ORIGINAL_MANIFEST);
  const original = originalManifest(dir);
  if (!original) throw new Error(`${id}: no readable manifest in ${dir}`);
  const rules = allowedRules(id, original);
  const manifest = rules ? narrowManifest(original, rules) : structuredClone(original);
  const searchPages = !searchPagesAllowed(id) && excludeSearchPages(manifest);
  const revoked = dropRevokedPermissions(id, manifest);
  if (!rules && !searchPages && !revoked) {
    if (!fs.existsSync(originalFile)) return false;
    writeFileAtomic(manifestFile, fs.readFileSync(originalFile, 'utf8'));
    fs.rmSync(originalFile, { force: true });
    return true;
  }
  if (!fs.existsSync(originalFile)) writeFileAtomic(originalFile, fs.readFileSync(manifestFile, 'utf8'));
  const next = JSON.stringify(manifest, null, 2);
  if (fs.readFileSync(manifestFile, 'utf8') === next) return false;
  writeFileAtomic(manifestFile, next);
  return true;
}

/**
 * Every extension loaded from `extensionsDir/<id>/<version>` gets its manifest prepared first, and
 * `allowFileAccess` as the user set it (extensionPermissions.ts): electron-chrome-web-store loads at
 * startup and right after an install with no hook between unpacking and loading, so the wrap is the
 * one place that sees every load.
 */
export function prepareOnLoad(extensions: Electron.Extensions, extensionsDir: string) {
  const load = extensions.loadExtension.bind(extensions);
  extensions.loadExtension = (dir: string, options?: Electron.LoadExtensionOptions) => {
    const resolved = path.resolve(dir);
    const id = path.basename(path.dirname(resolved));
    if (EXTENSION_ID.test(id) && path.dirname(path.dirname(resolved)) === path.resolve(extensionsDir)) {
      try {
        prepareManifest(id, resolved);
      } catch (err) {
        console.error(`[Extensions] Site access of ${id} not applied:`, err);
      }
      return load(dir, { ...options, allowFileAccess: fileAccessAllowed(id) });
    }
    return options ? load(dir, options) : load(dir);
  };
}

/** What the menu shows checked for this page. A site granted by a click counts as none ("when you click", or Ask). */
export function siteAccess(id: string, url: string | undefined, manifest: any): SiteAccess {
  const access = accessOf(id, manifest);
  if (access.all) return 'all';
  if (access.sites.some((rule) => ruleMatchesUrl(rule, url))) return 'site';
  if (access.days.some((rule) => ruleMatchesUrl(rule, url))) return 'day';
  return access.ask ? 'ask' : 'click';
}

/** When the day grant that covers this page ends, if one does. */
export function dayGrantEnd(id: string, url: string | undefined): number | undefined {
  const days = entries()[id]?.days ?? {};
  const ends = Object.entries(days).filter(([rule, until]) => until > Date.now() && ruleMatchesUrl(rule, url)).map(([, until]) => until);
  return ends.length > 0 ? Math.max(...ends) : undefined;
}

/** Whether the extension may read and change this page now, click grants included. */
export function hasAccess(id: string, url: string | undefined, manifest: any): boolean {
  const rules = allowedRules(id, manifest);
  return rules === null || rules.some((rule) => ruleMatchesUrl(rule, url));
}

/** The saved state of one extension, to put back if loading with the new one fails. */
export type SiteAccessSnapshot = { entry?: Entry; temporary?: string[] };

export function snapshotSiteAccess(id: string): SiteAccessSnapshot {
  const entry = entries()[id];
  return {
    entry: structuredClone(entry),
    temporary: temporary.has(id) ? [...temporary.get(id)!] : undefined,
  };
}

export function restoreSiteAccess(id: string, snapshot: SiteAccessSnapshot) {
  if (snapshot.entry) entries()[id] = snapshot.entry;
  else delete entries()[id];
  if (snapshot.temporary) temporary.set(id, new Set(snapshot.temporary));
  else temporary.delete(id);
  save();
}

/** The entry to change: restricted, with the sites, day grants and Ask it has now (none when it had all). */
function restricted(id: string, manifest: any): Entry {
  const access = accessOf(id, manifest);
  const old = entries()[id];
  const entry: Entry = { sites: access.all ? [] : [...access.sites] };
  if (!access.all && old?.days) entry.days = { ...old.days };
  if (!access.all && access.ask) entry.ask = true;
  entries()[id] = entry;
  return entry;
}

function dropDayRulesFor(entry: Entry, url: string | undefined) {
  for (const rule of Object.keys(entry.days ?? {})) if (ruleMatchesUrl(rule, url)) delete entry.days![rule];
  if (entry.days && Object.keys(entry.days).length === 0) delete entry.days;
}

/** Take every rule, day grant and click grant that covers the page away. */
function dropRulesFor(id: string, entry: Entry, url: string | undefined) {
  entry.sites = entry.sites.filter((rule) => !ruleMatchesUrl(rule, url));
  dropDayRulesFor(entry, url);
  for (const rule of temporary.get(id) ?? []) if (ruleMatchesUrl(rule, url)) temporary.get(id)!.delete(rule);
}

/**
 * The menu's choice for a page, as Chrome's ExtensionContextMenuModel: on all sites lifts the
 * restriction; on the site adds the page's site, for good or for a day (each replacing the other);
 * when you click and Ask take away every rule and grant that covers the page, and set the mode.
 * Other sites stay.
 */
export function setSiteAccess(id: string, access: SiteAccess, url: string | undefined, manifest: any) {
  const site = siteOf(url);
  if (access === 'all') {
    entries()[id] = { all: true, sites: [] };
    temporary.delete(id);
  } else {
    const entry = restricted(id, manifest);
    const covered = entry.sites.some((rule) => ruleMatchesUrl(rule, url));
    // A rule that covers the page already (*.example.com) stays as it is
    if (access === 'site' && covered) dropDayRulesFor(entry, url);
    else dropRulesFor(id, entry, url);
    if (site && access === 'site' && !covered) entry.sites.push(site);
    if (site && access === 'day') entry.days = { ...entry.days, [site]: Date.now() + DAY_MS };
    if (access === 'ask') entry.ask = true;
    if (access === 'click') delete entry.ask;
  }
  save();
}

/**
 * browser://extensions: when you click it (no sites, no grants), Ask (its sites and grants kept),
 * on specific sites (Ask off, its sites kept) or on all sites.
 */
export function setSiteAccessMode(id: string, mode: 'click' | 'ask' | 'specific' | 'all', manifest: any) {
  if (mode === 'all' || mode === 'click') {
    entries()[id] = mode === 'all' ? { all: true, sites: [] } : { sites: [] };
    temporary.delete(id);
  } else {
    const entry = restricted(id, manifest);
    if (mode === 'ask') entry.ask = true;
    else delete entry.ask;
  }
  save();
}

/** browser://extensions: allow one more site (as typed; see parseSiteRule). Returns the rule; throws if it is not one it asks for. */
export function addSiteRule(id: string, input: string, manifest: any, name: string): string {
  const rule = parseSiteRule(input);
  if (!asksForRule(manifest, rule)) throw new Error(`${name} does not ask for ${rule}`);
  const entry = restricted(id, manifest);
  if (!entry.sites.includes(rule)) entry.sites.push(rule);
  save();
  return rule;
}

/** browser://extensions: take away an allowed site, one allowed for a day, or one a click gave it until quit. */
export function removeSiteRule(id: string, rule: string, kind: 'site' | 'day' | 'quit', manifest: any) {
  if (kind === 'quit') temporary.get(id)?.delete(rule);
  else {
    const entry = restricted(id, manifest);
    if (kind === 'site') entry.sites = entry.sites.filter((r) => r !== rule);
    else if (entry.days) {
      delete entry.days[rule];
      if (Object.keys(entry.days).length === 0) delete entry.days;
    }
  }
  save();
}

/** A click on a restricted extension: its page's site until quit. Returns false if it had it already. */
export function grantUntilQuit(id: string, url: string | undefined, manifest: any): boolean {
  const site = siteOf(url);
  if (!site || hasAccess(id, url, manifest)) return false;
  if (!temporary.has(id)) temporary.set(id, new Set());
  temporary.get(id)!.add(site);
  return true;
}

/** For browser://extensions; null for an extension that asks for no site. */
export function siteAccessDetails(id: string, manifest: any): SiteAccessDetails | null {
  if (!manifest || !asksForSites(manifest)) return null;
  const access = accessOf(id, manifest);
  const days = entries()[id]?.days ?? {};
  return {
    mode: access.all ? 'all' : access.ask ? 'ask' : access.sites.length > 0 || access.days.length > 0 ? 'specific' : 'click',
    byDefault: access.byDefault,
    asksForAll: asksForAllSites(manifest),
    asks: declaredSitePatterns(manifest),
    allowed: access.all ? [] : [...access.sites],
    untilQuit: access.all ? [] : [...(temporary.get(id) ?? [])],
    forADay: access.days.map((rule) => ({ rule, until: days[rule] })),
    optional: optionalSitePatterns(manifest),
  };
}

/** An uninstalled extension: a later install starts from the default again. */
export function forgetSiteAccess(id: string) {
  temporary.delete(id);
  if (!entries()[id]) return;
  delete entries()[id];
  save();
}
