/**
 * An extension's "Privacy practices" as its Chrome Web Store listing shows them
 * (chromewebstore.google.com/detail/<id>?hl=en, read in extensionPrivacy.ts): what the developer
 * disclosed about the data it collects or uses, the kinds of data it handles, and what the developer
 * declares about that data. Pure, for the unit tests.
 *
 * The page is rendered on the server and its class names are generated, so this goes by its English
 * text instead (as of December 2026):
 * - a paragraph with "has disclosed": "The developer has disclosed that it will not collect or use
 *   your data." or "<Name> has disclosed the following information regarding the collection and
 *   usage of your data.";
 * - a heading "<Name> handles the following:", then one line per kind of data ("Personally
 *   identifiable information", "Website content"…) up to the "See details" button;
 * - a heading "This developer declares that your data is" and a list.
 * A listing whose developer disclosed nothing says "has not provided any information" (Chrome's
 * wording as remembered; not seen on a live listing).
 */

export interface PrivacyPractices {
  /** `none`: it will not collect or use your data; `some`: it handles `handles`; `undisclosed`: the developer said nothing. */
  kind: 'none' | 'some' | 'undisclosed';
  /** The developer's statement as the store words it. */
  statement: string;
  /** The kinds of data it handles, as the store names them. */
  handles: string[];
  /** What the developer declares about that data ("Not being sold to third parties…"). */
  declares: string[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The text of an HTML fragment: tags out, entities decoded, white space collapsed (none before a stop: "policy</a>."). */
function textOf(html: string): string {
  const text = decode(html.replace(/<svg[\s\S]*?<\/svg>/gi, ' ').replace(/<[^>]*>/g, ' '));
  return text.replace(/\s+/g, ' ').replace(/ ([.,;:!?])/g, '$1').trim();
}

/** The text of each element between tags, empty ones left out. */
function textsOf(html: string): string[] {
  return html
    .replace(/<svg[\s\S]*?<\/svg>/gi, '\n')
    .split(/<[^>]*>/)
    .map((part) => decode(part).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** The last opening tag `<tag …>` before position `at`, or -1. */
function lastOpening(html: string, tag: string, at: number): number {
  for (let i = html.lastIndexOf(`<${tag}`, at); i >= 0; i = html.lastIndexOf(`<${tag}`, i - 1)) {
    const next = html[i + tag.length + 1];
    if (next === '>' || next === ' ' || next === '\n' || next === '\t') return i;
    if (i === 0) break;
  }
  return -1;
}

/**
 * The paragraph around position `at`: the nearest `<p>` or `<span>` opened before it (the store uses
 * either), to its closing tag after. Neither holds another of its kind there.
 */
function paragraphAround(html: string, at: number): string | null {
  const [opened] = ['p', 'span']
    .map((tag) => ({ tag, start: lastOpening(html, tag, at) }))
    .filter((o) => o.start >= 0)
    .sort((a, b) => b.start - a.start);
  if (!opened) return null;
  const end = html.indexOf(`</${opened.tag}>`, at);
  return end < 0 ? null : html.slice(opened.start, end + opened.tag.length + 3);
}

/** The listing's privacy practices, or null when the page has none that this can read. */
export function parsePrivacyPractices(html: string): PrivacyPractices | null {
  const disclosed = html.indexOf('has disclosed');
  const undisclosed = disclosed < 0 ? html.indexOf('has not provided any information') : -1;
  const at = disclosed >= 0 ? disclosed : undisclosed;
  if (at < 0) return null;
  const paragraph = paragraphAround(html, at);
  const statement = paragraph ? textOf(paragraph) : '';
  if (!statement) return null;
  if (undisclosed >= 0) return { kind: 'undisclosed', statement, handles: [], declares: [] };

  const sectionEnd = html.indexOf('</section>', at);
  const section = html.slice(at, sectionEnd < 0 ? undefined : sectionEnd);

  const handles: string[] = [];
  const heading = section.search(/handles the following:\s*<\/h3>/);
  if (heading >= 0) {
    const from = section.indexOf('</h3>', heading) + '</h3>'.length;
    const stops = ['See details', '<h2'].map((s) => section.indexOf(s, from)).filter((i) => i >= 0);
    const list = section.slice(from, stops.length > 0 ? Math.min(...stops) : undefined);
    handles.push(...textsOf(list));
  }

  const declares: string[] = [];
  const declared = section.indexOf('This developer declares that your data is');
  if (declared >= 0) {
    const listStart = section.indexOf('<ul', declared);
    const listEnd = section.indexOf('</ul>', listStart);
    if (listStart >= 0 && listEnd >= 0) {
      for (const item of section.slice(listStart, listEnd).split(/<li\b[^>]*>/).slice(1)) {
        const text = textOf(item);
        if (text) declares.push(text);
      }
    }
  }

  const none = /will not collect or use your data/.test(statement);
  // "handles the following" without a single kind read: the page changed, better nothing than a wrong "none"
  if (!none && handles.length === 0) return null;
  return { kind: none ? 'none' : 'some', statement, handles: none ? [] : handles, declares };
}

/** The kinds of data `now` handles that `agreed` (what the user agreed to) did not; every kind when nothing was agreed to. */
export function newlyHandled(agreed: { handles: string[] } | undefined, now: PrivacyPractices): string[] {
  if (now.kind !== 'some') return [];
  const before = new Set(agreed?.handles ?? []);
  return now.handles.filter((kind) => !agreed || !before.has(kind));
}
