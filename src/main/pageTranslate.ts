import { session, type Session, type WebContents } from 'electron';
import {
  installTranslateEngine,
  TRANSLATE_WORLD_ID,
  type TranslateApplyItem,
  type TranslateBatchItem,
  type TranslateStart,
} from './translateEngine';
import { GOOGLE_TRANSLATE_URL, TranslateError, translateSegments, type FetchLike } from './googleTranslate';
import { languageName, sameLanguage } from '../shared/translateLanguages';

/**
 * Translate Page (`page.translate`, src/main/commands.ts): the page's text in another language,
 * in place, as Chrome's translation does, through Google Translate (googleTranslate.ts). The
 * engine in the page (translateEngine.ts) hands out runs of text, those on screen first; this
 * side sends them in batches, up to three requests at once, and hands the translations back.
 *
 * Translation is a mode of the tab: the pages it goes to next are translated too, as soon as
 * their document is ready, until the command runs again, which puts the original back. A page
 * already in the target language is left as it is (the command says so). Nothing is kept over a
 * tab's sleep or a restart.
 *
 * The page's text leaves the machine for Google only on the command, from a session of its own
 * (no cookies, no extensions).
 */

/** The first batch is small, so the screen is translated soon; the rest in bigger ones. */
const FIRST_BATCH_CHARS = 3000;
const BATCH_CHARS = 10000;
const BATCH_ITEMS = 128;
const CONCURRENCY = 3;

export type Notice = (text: string, detail?: string) => void;

interface TabTranslation {
  target: string;
  notice: Notice;
  /** Bumped by each document's run and by the end: a run of an older one stops. */
  generation: number;
  /** A new document came and its run waits for dom-ready. */
  awaitingDocument: boolean;
  dispose: () => void;
}

const translations = new Map<WebContents, TabTranslation>();
const ENGINE_SOURCE = installTranslateEngine.toString();

let translateSession: Session | null = null;

/** The translator's fetch: in-memory session, so no cookies go to Google and no extension sees the request. */
const fetchFn: FetchLike = (url, init) => {
  translateSession ??= session.fromPartition('sygn-translate');
  return translateSession.fetch(url, init);
};

/** The tests point the translator at their own server. */
function endpoint(): string {
  return (process.env.SYGN_E2E === '1' && process.env.SYGN_TRANSLATE_URL) || GOOGLE_TRANSLATE_URL;
}

function runEngine<T>(wc: WebContents, op: string, args: unknown[] = []): Promise<T> {
  const code = `(() => {
    (${ENGINE_SOURCE})();
    return globalThis.__pureTranslate.${op}(...${JSON.stringify(args)});
  })()`;
  return wc.executeJavaScriptInIsolatedWorld(TRANSLATE_WORLD_ID, [{ code }]) as Promise<T>;
}

/** Restore without installing the engine in a document that never had it. */
function restore(wc: WebContents): Promise<unknown> {
  if (wc.isDestroyed()) return Promise.resolve();
  return wc.executeJavaScriptInIsolatedWorld(TRANSLATE_WORLD_ID, [{
    code: 'globalThis.__pureTranslate ? globalThis.__pureTranslate.restore() : 0',
  }]).catch(() => undefined);
}

export function isTranslated(wc: WebContents): boolean {
  return translations.has(wc);
}

/**
 * Translate the tab's page into `target`, or, when the tab is translating, put the original back.
 * `notice` tells what happened in the tab's window.
 */
export function toggleTranslation(wc: WebContents, target: string, notice: Notice): 'started' | 'stopped' {
  const current = translations.get(wc);
  if (current) {
    end(wc, current);
    void restore(wc);
    return 'stopped';
  }
  begin(wc, target, notice);
  return 'started';
}

function begin(wc: WebContents, target: string, notice: Notice) {
  const t: TabTranslation = { target, notice, generation: 0, awaitingDocument: false, dispose: () => {} };
  // A new document of the main frame: its run starts once it is ready; the old one's calls fail.
  const onNavigate = () => {
    t.generation++;
    t.awaitingDocument = true;
  };
  const onReady = () => {
    if (!t.awaitingDocument) return;
    t.awaitingDocument = false;
    void translateDocument(wc, t, false);
  };
  const onDestroyed = () => end(wc, t);
  wc.on('did-navigate', onNavigate);
  wc.on('dom-ready', onReady);
  wc.once('destroyed', onDestroyed);
  t.dispose = () => {
    if (wc.isDestroyed()) return;
    wc.off('did-navigate', onNavigate);
    wc.off('dom-ready', onReady);
    wc.off('destroyed', onDestroyed);
  };
  translations.set(wc, t);
  void translateDocument(wc, t, true);
}

function end(wc: WebContents, t: TabTranslation) {
  t.generation++;
  t.dispose();
  if (translations.get(wc) === t) translations.delete(wc);
}

/** The language most of the text was in, by characters; '' when Google named none. */
function dominant(langs: Map<string, number>): string {
  let best = '';
  let most = 0;
  for (const [lang, chars] of langs) {
    if (lang && lang !== 'und' && chars > most) {
      best = lang;
      most = chars;
    }
  }
  return best;
}

function failureText(err: TranslateError): [string, string?] {
  if (err.kind === 'refused') return ['Google Translate refused the request', 'Too many requests: try again later'];
  if (err.kind === 'network') return ['Could not reach Google Translate', err.message];
  return ['Google Translate gave an answer Sygn cannot read', err.message];
}

/**
 * Translate the document in the tab now, until it goes or translation ends. `explicit`: run by the
 * command, which says what language the page was in, or that it is already in the target one.
 */
async function translateDocument(wc: WebContents, t: TabTranslation, explicit: boolean) {
  const gen = ++t.generation;
  const live = () => translations.get(wc) === t && t.generation === gen && !wc.isDestroyed();

  let start: TranslateStart;
  try {
    start = await runEngine<TranslateStart>(wc, 'start');
  } catch (err) {
    // The document went before the engine ran (a navigation), or the page is not a web page.
    if (live() && explicit) {
      t.notice('This page cannot be translated');
      end(wc, t);
    }
    return;
  }
  if (!live()) return;
  if (!start.units) {
    if (explicit) {
      t.notice('Nothing to translate on this page');
      end(wc, t);
    }
    return;
  }

  const langs = new Map<string, number>();
  const inflight = new Set<Promise<void>>();
  // Set by the requests: `as` keeps the loop below from taking it for always null.
  let failure = null as TranslateError | null;
  let applied = 0;

  const send = async (batch: TranslateBatchItem[]) => {
    try {
      const out = await translateSegments(fetchFn, batch.map((b) => b.src), t.target, { base: endpoint() });
      if (!live()) return;
      batch.forEach((b, i) => langs.set(out[i].lang, (langs.get(out[i].lang) ?? 0) + b.src.length));
      const items: TranslateApplyItem[] = batch.map((b, i) => ({ id: b.id, html: out[i].html }));
      applied += await runEngine<number>(wc, 'apply', [items]);
    } catch (err) {
      if (err instanceof TranslateError) {
        failure ??= err;
        if (live()) await runEngine(wc, 'release', [batch.map((b) => b.id)]).catch(() => undefined);
      } else if (live()) console.error('[translate] apply failed:', err);
    }
  };

  let first = true;
  while (live() && !failure) {
    let batch: TranslateBatchItem[];
    try {
      batch = await runEngine<TranslateBatchItem[]>(wc, 'take', [first ? FIRST_BATCH_CHARS : BATCH_CHARS, BATCH_ITEMS]);
    } catch {
      break; // the document went
    }
    if (!live()) break;
    if (!batch.length) {
      if (inflight.size) {
        await Promise.race(inflight);
        continue;
      }
      // All of it is translated: wait for text the page adds.
      try {
        if (!(await runEngine<boolean>(wc, 'wait'))) break;
      } catch {
        break;
      }
      continue;
    }

    const p: Promise<void> = send(batch).finally(() => inflight.delete(p));
    inflight.add(p);
    if (!first) {
      while (inflight.size >= CONCURRENCY) await Promise.race(inflight);
      continue;
    }

    // The first batch decides: a page in the target language is left alone.
    first = false;
    await p;
    if (!live() || failure) break;
    const source = dominant(langs);
    if (source && sameLanguage(source, t.target)) {
      await restore(wc);
      if (explicit && live()) {
        t.notice(`This page is already in ${languageName(t.target)}`);
        end(wc, t);
      }
      return;
    }
    if (explicit) t.notice(source ? `Translated from ${languageName(source)}` : 'Translated', 'Translate Page again shows the original');
  }
  await Promise.allSettled(inflight);

  if (failure && live()) {
    const [text, detail] = failureText(failure);
    // Nothing translated: the mode ends, and the command tries again from the start.
    if (!applied) {
      end(wc, t);
      await restore(wc);
      t.notice(text, detail);
    } else t.notice(text, detail ? `${detail}. Part of the page is translated` : 'Part of the page is translated');
  }
}
