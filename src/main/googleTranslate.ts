/**
 * Google Translate for Translate Page (pageTranslate.ts): the endpoint of Google's own web
 * widgets (`translate_a/t`, `client=gtx`), which needs no key. It is not a documented API: Google
 * may refuse or change it, so everything it answers is checked, and a refusal is told as one.
 *
 * What it does, measured by hand (December 2026): a POST with one `q` per segment, `format=html`,
 * answers `[[translation, detected language], …]` in the same order, ~22 000 characters in 1.4 s;
 * tags with attributes come back (`<span i=0>`, `<br i=1>`, empty ones too), moved where the
 * translation puts their words, and the content of `class=notranslate` stays as it was. A GET was
 * once answered with Google's "unusual traffic" page (status 429 assumed, not seen) and once not.
 *
 * Pure: the caller gives the fetch (main's runs in a session of its own), so the unit tests can
 * run it.
 */

export const GOOGLE_TRANSLATE_URL = 'https://translate.googleapis.com/translate_a/t';

export interface TranslatedSegment {
  /** The translation, HTML as the segment was. */
  html: string;
  /** The language Google detected in the segment: `en`, `zh-CN`, `iw`; '' when it said none. */
  lang: string;
}

export type TranslateFailure = 'refused' | 'network' | 'bad-response';

export class TranslateError extends Error {
  readonly kind: TranslateFailure;

  // No parameter properties: the unit tests run this file with Node's type stripping.
  constructor(kind: TranslateFailure, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** What the caller's fetch must offer: Electron's `session.fetch` and Node's `fetch` both do. */
export type FetchLike = (url: string, init: {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export function requestUrl(target: string, base = GOOGLE_TRANSLATE_URL): string {
  const params = new URLSearchParams({ client: 'gtx', sl: 'auto', tl: target, format: 'html' });
  return `${base}?${params}`;
}

export function requestBody(segments: readonly string[]): string {
  const body = new URLSearchParams();
  for (const s of segments) body.append('q', s);
  return body.toString();
}

/**
 * The answer for `count` segments. With `sl=auto` Google sends `[[text, lang], …]`; with a fixed
 * source language `[text, …]`, taken too.
 */
export function parseResponse(text: string, count: number): TranslatedSegment[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Google's "unusual traffic" page comes with status 200 at times (not seen, reported by others)
    throw new TranslateError(/<html/i.test(text) ? 'refused' : 'bad-response', 'The answer is not JSON');
  }
  if (count === 1 && typeof data === 'string') data = [data];
  if (!Array.isArray(data) || data.length !== count) {
    throw new TranslateError('bad-response', `Expected ${count} translations`);
  }
  return data.map((item): TranslatedSegment => {
    if (typeof item === 'string') return { html: item, lang: '' };
    if (Array.isArray(item) && typeof item[0] === 'string') {
      return { html: item[0], lang: typeof item[1] === 'string' ? item[1] : '' };
    }
    throw new TranslateError('bad-response', 'A translation is not text');
  });
}

/**
 * Takes out the space Google puts between a closing tag and the period or comma after it
 * ("<span i=1>быстрая</span> ." from "<span i=1>fast</span>."), and before a closing bracket.
 * Not before `:;!?`, where French puts one.
 */
export function tidyTranslation(html: string): string {
  return html.replace(/(<\/span>|<span\b[^>]*><\/span>)\s+(?=[.,)\]…])/g, '$1');
}

/** Translate `segments` (HTML) into `target`, one Google request. */
export async function translateSegments(
  fetchFn: FetchLike,
  segments: readonly string[],
  target: string,
  opts: { base?: string; signal?: AbortSignal } = {},
): Promise<TranslatedSegment[]> {
  if (!segments.length) return [];
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchFn(requestUrl(target, opts.base), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: requestBody(segments),
      signal: opts.signal,
    });
  } catch (err) {
    throw new TranslateError('network', err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) {
    const refused = res.status === 429 || res.status === 403 || res.status === 503;
    throw new TranslateError(refused ? 'refused' : 'bad-response', `HTTP ${res.status}`);
  }
  return parseResponse(await res.text(), segments.length).map((s) => ({ ...s, html: tidyTranslation(s.html) }));
}
