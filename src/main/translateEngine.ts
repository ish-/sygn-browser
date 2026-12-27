/**
 * The page side of Translate Page (pageTranslate.ts): an engine in an isolated world of its own,
 * built as find in page's and Go to Heading's are (serialized, installed on first use in each
 * document, invisible to the page). Unlike them it changes the page: it writes the translation
 * into the page's own text nodes, and puts everything back on restore.
 *
 * The text goes by runs: the text nodes and inline elements between two blocks, so a sentence
 * goes to the translator whole, its links and emphasis as `<span i=N>` and what must not be
 * translated (code, images, `translate="no"`, `.notranslate`, editable text) as
 * `<span i=N class=notranslate>`. The answer has the same tags, moved where the translation puts
 * their words; the engine writes its text into the run's text nodes, slot by slot between the
 * same elements, and moves the elements only when the translation changed their order. Text nodes
 * keep their identity, so frameworks that hold them (React) keep working; Chrome's translation
 * wraps text in `<font>` instead.
 *
 * A run whose answer has lost or doubled a tag is translated again node by node.
 *
 * Text that comes later (scrolling feeds, single-page apps, a page that rewrites a text node) is
 * seen by a MutationObserver and translated in turn: `wait()` resolves once there is some. A text
 * node the page keeps rewriting is left as the page writes it after the third time.
 *
 * Known gaps: iframes are not translated; open shadow roots are, closed ones are not; attributes
 * (`title`, `alt`, `placeholder`) are not; `<select>` options are not.
 */

export const TRANSLATE_WORLD_ID = 1722; // 1717 find, 1718 outline, 1719 close fade, 1720 probe, 1721 media menu

/** A run to translate: `src` is its HTML for the translator. */
export interface TranslateBatchItem { id: number; src: string }
/** A run's translation, as the translator answered it. */
export interface TranslateApplyItem { id: number; html: string }
export interface TranslateStart { units: number; chars: number }

/**
 * Installs `globalThis.__pureTranslate` in the isolated world and returns true if it was not
 * there yet. Serialized with `toString()`, so it must not reference anything outside its body.
 */
export function installTranslateEngine(): boolean {
  const g = globalThis as any;
  if (g.__pureTranslate) return false;

  /** Never translated, never walked into. Inline ones keep their place in a run. */
  const OPAQUE_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'head', 'textarea', 'input', 'select', 'img', 'picture',
    'svg', 'math', 'canvas', 'video', 'audio', 'iframe', 'object', 'embed', 'code', 'kbd', 'samp',
    'var', 'pre', 'br', 'wbr',
  ]);
  /** Their text is not context for the translator. */
  const SILENT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'textarea', 'select', 'svg', 'math']);
  /** Never inline, whatever their style: no need to ask. */
  const BLOCK_TAGS = new Set([
    'html', 'body', 'div', 'p', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'section', 'article', 'header',
    'footer', 'nav', 'main', 'aside', 'form', 'fieldset', 'legend', 'figure', 'figcaption',
    'blockquote', 'details', 'summary', 'hr', 'address', 'dialog', 'menu',
  ]);
  /** Inline by default: hidden, they still belong to their sentence. */
  const INLINE_TAGS = new Set([
    'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'cite', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins',
    'label', 'mark', 'nobr', 'q', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time',
    'tt', 'u',
  ]);
  const LETTER = /\p{L}/u;
  /** Mutations are taken in after this much quiet, or this long after the first one at most. */
  const QUIET_MS = 300;
  const MAX_WAIT_MS = 1000;
  /** Times the page may rewrite a text node before it is left as the page writes it. */
  const MAX_RESETS = 3;
  /** Characters of an opaque element's text given to the translator as context. */
  const CONTEXT_CHARS = 200;
  const OBSERVE: MutationObserverInit = { childList: true, characterData: true, subtree: true };

  type Kind = 'inline' | 'opaque' | 'block' | 'skip';
  type Container = Element | ShadowRoot;
  interface Unit {
    id: number;
    container: Container;
    /** The run: consecutive children of `container`. */
    nodes: Node[];
    /** Its text nodes, through inline elements. */
    texts: Text[];
    state: 'new' | 'pending' | 'done';
    /** Elements by their `i` in the last `src`. */
    els: Element[];
    title: boolean;
  }

  let active = false;
  let nextId = 1;
  let units = new Map<number, Unit>();
  let owner = new WeakMap<Text, Unit>();
  /** Text nodes written, with their value before. */
  let originals = new Map<Text, string>();
  /** What the engine last wrote into a text node: a change to anything else is the page's. */
  let written = new WeakMap<Text, string>();
  let resets = new WeakMap<Text, number>();
  /** Text nodes the engine made, removed on restore. */
  let created: Text[] = [];
  /** Containers whose children were reordered, with their order before. */
  let orders = new Map<Node, Node[]>();
  let observed = new WeakSet<Node>();
  let observer: MutationObserver | null = null;
  let dirty = new Set<Node>();
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let waiters: Array<(more: boolean) => void> = [];
  const parser = new DOMParser();

  const isText = (n: Node): n is Text => n.nodeType === 3;
  const isElement = (n: Node): n is Element => n.nodeType === 1;
  const original = (t: Text) => originals.get(t) ?? t.nodeValue ?? '';
  const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  /* ────── Kinds ────── */

  function inlineLevel(el: Element, tag: string): boolean {
    if (BLOCK_TAGS.has(tag)) return false;
    if (SILENT_TAGS.has(tag) || tag === 'br' || tag === 'wbr') return true;
    const display = getComputedStyle(el).display;
    return display.startsWith('inline') || display === 'contents' || (display === 'none' && INLINE_TAGS.has(tag));
  }

  /**
   * inline: part of a sentence, translated with it. opaque: part of a sentence, left as it is.
   * block: a container of runs of its own. skip: a block left as it is.
   */
  function kindOf(el: Element, memo: Map<Element, Kind>): Kind {
    let kind = memo.get(el);
    if (kind) return kind;
    const tag = el.localName;
    const h = el as HTMLElement;
    const excluded = OPAQUE_TAGS.has(tag) || h.translate === false || el.classList.contains('notranslate') || h.isContentEditable === true;
    const inline = inlineLevel(el, tag);
    if (excluded) kind = inline ? 'opaque' : 'skip';
    else if (!inline) kind = 'block';
    else {
      kind = Array.from(el.children).every((c) => {
        const k = kindOf(c, memo);
        return k === 'inline' || k === 'opaque';
      }) ? 'inline' : 'block';
    }
    memo.set(el, kind);
    return kind;
  }

  /* ────── Collecting runs ────── */

  function textsOf(nodes: Node[], memo: Map<Element, Kind>, out: Text[] = []): Text[] {
    for (const n of nodes) {
      if (isText(n)) out.push(n);
      else if (isElement(n) && kindOf(n, memo) === 'inline') textsOf(Array.from(n.childNodes), memo, out);
    }
    return out;
  }

  /** A unit for the run if it has words that no unit has taken. */
  function consider(container: Container, run: Node[], memo: Map<Element, Kind>, title = false): number {
    const texts = textsOf(run, memo);
    const worded = texts.filter((t) => LETTER.test(original(t)));
    // A run already taken, give or take a space a framework added between its words
    if (!worded.length || worded.every((t) => owner.has(t))) return 0;
    for (const t of texts) {
      const old = owner.get(t);
      if (old) drop(old);
    }
    const unit: Unit = { id: nextId++, container, nodes: run.slice(), texts, state: 'new', els: [], title };
    for (const t of texts) owner.set(t, unit);
    units.set(unit.id, unit);
    return 1;
  }

  function watch(root: Node) {
    if (!observer || observed.has(root)) return;
    observed.add(root);
    observer.observe(root, OBSERVE);
  }

  function walk(root: Container, memo: Map<Element, Kind>): number {
    let added = 0;
    let run: Node[] = [];
    const flush = () => {
      if (run.length) added += consider(root, run, memo);
      run = [];
    };
    for (const child of Array.from(root.childNodes)) {
      if (isText(child)) run.push(child);
      else if (isElement(child)) {
        const kind = kindOf(child, memo);
        if (kind === 'inline' || kind === 'opaque') run.push(child);
        else {
          flush();
          if (kind === 'block') added += walk(child, memo);
        }
      }
    }
    flush();
    const shadow = isElement(root as Node) ? (root as Element).shadowRoot : null;
    if (shadow) {
      watch(shadow);
      added += walk(shadow, memo);
    }
    return added;
  }

  function collectTitle(memo: Map<Element, Kind>): number {
    const title = document.head?.querySelector('title');
    if (!title || title.translate === false) return 0;
    return consider(title, Array.from(title.childNodes), memo, true);
  }

  /** The element whose children hold the node's run, or null when the node is in something left as it is. */
  function containerOf(node: Node, memo: Map<Element, Kind>): Container | null {
    for (let n: Node | null = node; n; n = n.parentNode) {
      if (n.nodeType === 11) return (n as ShadowRoot).host ? n as ShadowRoot : null;
      if (!isElement(n)) continue;
      if (n.localName === 'title') return n;
      if (n === document.documentElement) return document.body;
      const kind = kindOf(n, memo);
      if (kind === 'block') return n;
      if (kind === 'skip' || kind === 'opaque') return null;
    }
    return null;
  }

  /* ────── Units' life ────── */

  function drop(u: Unit) {
    units.delete(u.id);
    for (const t of u.texts) if (owner.get(t) === u) owner.delete(t);
  }

  /** The run is still where it was and still the unit's. */
  function intact(u: Unit): boolean {
    return u.nodes.every((n) => n.parentNode === u.container)
      && u.texts.every((t) => t.isConnected && owner.get(t) === u);
  }

  /** Drop a unit that the page changed under it, and look at its container again. */
  function retire(u: Unit) {
    drop(u);
    if (u.container.isConnected) markDirty(u.container);
  }

  function hasNew(): boolean {
    for (const u of units.values()) if (u.state === 'new') return true;
    return false;
  }

  function wake(more: boolean) {
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve(more);
  }

  /* ────── Watching the page ────── */

  function markDirty(node: Node) {
    dirty.add(node);
    clearTimeout(quietTimer);
    quietTimer = setTimeout(flushDirty, QUIET_MS);
    if (maxTimer === undefined) maxTimer = setTimeout(flushDirty, MAX_WAIT_MS);
  }

  function flushDirty() {
    clearTimeout(quietTimer);
    clearTimeout(maxTimer);
    quietTimer = maxTimer = undefined;
    if (!active) return;
    const memo = new Map<Element, Kind>();
    const containers = new Set<Container>();
    for (const node of dirty) {
      if (!node.isConnected) continue;
      const c = containerOf(node, memo);
      if (c) containers.add(c);
    }
    dirty.clear();
    let added = 0;
    const list = Array.from(containers);
    for (const c of list) {
      if (list.some((o) => o !== c && o.contains(c))) continue;
      added += c.nodeType === 1 && (c as Element).localName === 'title' ? collectTitle(memo) : walk(c, memo);
    }
    if (added) wake(true);
  }

  function onRecords(records: MutationRecord[]) {
    for (const r of records) {
      if (r.type === 'characterData') {
        const t = r.target as Text;
        if (written.get(t) === t.nodeValue) continue; // the engine's own
        written.delete(t);
        if (originals.has(t)) originals.set(t, t.nodeValue ?? '');
        const n = (resets.get(t) ?? 0) + 1;
        resets.set(t, n);
        if (n > MAX_RESETS) continue;
        const u = owner.get(t);
        if (u) retire(u);
        else if (t.parentNode) markDirty(t.parentNode);
      } else if (r.type === 'childList') {
        const added = Array.from(r.addedNodes).some((n) => !(isText(n) && written.has(n)));
        if (added) markDirty(r.target);
      }
    }
  }

  /* ────── Serializing ────── */

  function serialize(nodes: Node[], els: Element[], memo: Map<Element, Kind>): string {
    let s = '';
    for (const n of nodes) {
      if (isText(n)) s += escapeHtml(original(n));
      else if (isElement(n)) {
        const i = els.push(n) - 1;
        const tag = n.localName;
        if (tag === 'br') s += `<br i=${i}>`;
        else if (kindOf(n, memo) === 'opaque') {
          const context = SILENT_TAGS.has(tag) ? '' : (n.textContent ?? '').slice(0, CONTEXT_CHARS);
          s += `<span i=${i} class=notranslate>${escapeHtml(context)}</span>`;
        } else s += `<span i=${i}>${serialize(Array.from(n.childNodes), els, memo)}</span>`;
      }
    }
    return s;
  }

  /** How far the run is from the viewport: 0 on screen, larger further away, hidden runs last. */
  function distance(u: Unit, vw: number, vh: number): number {
    if (u.title) return -1;
    const range = document.createRange();
    range.setStartBefore(u.nodes[0]);
    range.setEndAfter(u.nodes[u.nodes.length - 1]);
    const r = range.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return 1e9;
    const dy = r.bottom < 0 ? -r.bottom : r.top > vh ? r.top - vh : 0;
    const dx = r.right < 0 ? -r.right : r.left > vw ? r.left - vw : 0;
    return dy + dx;
  }

  /* ────── Writing ────── */

  function write(t: Text, value: string) {
    if (!originals.has(t)) originals.set(t, t.nodeValue ?? '');
    written.set(t, value);
    if (t.nodeValue !== value) t.nodeValue = value;
  }

  function newText(value: string): Text {
    const t = document.createTextNode(value);
    written.set(t, value);
    created.push(t);
    return t;
  }

  type Piece = string | { el: Element; t: Element };

  /** The translation's children as text and the run's own elements. */
  function piecesOf(trans: Node[], els: Element[]): Piece[] {
    const out: Piece[] = [];
    const text = (s: string) => {
      if (typeof out[out.length - 1] === 'string') out[out.length - 1] += s;
      else out.push(s);
    };
    for (const n of trans) {
      if (isText(n)) text(n.nodeValue ?? '');
      else if (isElement(n)) {
        const i = n.getAttribute('i');
        const el = i !== null ? els[Number(i)] : undefined;
        // A tag of Google's own (none seen) counts as its text.
        if (el) out.push({ el, t: n });
        else text(n.textContent ?? '');
      }
    }
    return out;
  }

  /** Whether the translation has each element of the run once, at every level. */
  function fits(orig: Node[], trans: Node[], els: Element[], memo: Map<Element, Kind>): boolean {
    const mine = orig.filter(isElement);
    const pairs = piecesOf(trans, els).filter((p): p is { el: Element; t: Element } => typeof p !== 'string');
    if (pairs.length !== mine.length) return false;
    const seen = new Set<Element>();
    for (const p of pairs) {
      if (seen.has(p.el) || !mine.includes(p.el)) return false;
      seen.add(p.el);
      if (kindOf(p.el, memo) === 'inline' && !fits(Array.from(p.el.childNodes), Array.from(p.t.childNodes), els, memo)) return false;
    }
    return true;
  }

  /** Write the translation `trans` into the nodes `orig` of `container` (checked by `fits`). */
  function place(container: Node, orig: Node[], trans: Node[], els: Element[], memo: Map<Element, Kind>) {
    const pieces = piecesOf(trans, els);
    const mine = orig.filter(isElement);
    const order = pieces.filter((p): p is { el: Element; t: Element } => typeof p !== 'string');
    const end = orig.length ? orig[orig.length - 1].nextSibling : null;

    if (order.every((p, k) => p.el === mine[k])) {
      // Same order: each slot between two elements gets its translation, no node moves.
      const slots: Text[][] = mine.map(() => []);
      slots.push([]);
      let s = 0;
      for (const n of orig) {
        if (isElement(n)) s++;
        else if (isText(n)) slots[s].push(n);
      }
      const texts: string[] = slots.map(() => '');
      s = 0;
      for (const p of pieces) {
        if (typeof p === 'string') texts[s] += p;
        else s++;
      }
      slots.forEach((nodes, k) => {
        if (nodes.length) nodes.forEach((t, j) => write(t, j === 0 ? texts[k] : ''));
        else if (texts[k]) container.insertBefore(newText(texts[k]), k < mine.length ? mine[k] : end);
      });
    } else {
      // The translation moved elements: the run's nodes go in its order.
      const pool = orig.filter(isText);
      const next: Node[] = [];
      for (const p of pieces) {
        if (typeof p !== 'string') next.push(p.el);
        else {
          const t = pool.shift() ?? newText('');
          write(t, p);
          next.push(t);
        }
      }
      for (const t of pool) {
        write(t, '');
        next.push(t);
      }
      for (const n of orig) if (!isElement(n) && !isText(n)) next.push(n);
      if (!orders.has(container)) orders.set(container, Array.from(container.childNodes));
      for (const n of next) container.insertBefore(n, end);
    }

    for (const p of order) {
      if (kindOf(p.el, memo) === 'inline') place(p.el, Array.from(p.el.childNodes), Array.from(p.t.childNodes), els, memo);
    }
  }

  /**
   * The translator gets a run trimmed: the space at its ends comes back from the original, which
   * matters for a run that is one text node in a sentence (`split`).
   */
  function keepEdges(u: Unit) {
    const first = u.nodes[0];
    const last = u.nodes[u.nodes.length - 1];
    if (isText(first)) {
      const lead = /^\s*/.exec(original(first))![0];
      if (lead && !/^\s/.test(first.nodeValue ?? '')) write(first, lead + first.nodeValue);
    }
    if (isText(last)) {
      const trail = /\s*$/.exec(original(last))![0];
      if (trail && !/\s$/.test(last.nodeValue ?? '')) write(last, last.nodeValue + trail);
    }
  }

  /** A run whose translation lost its tags: each of its text nodes on its own. */
  function split(u: Unit, memo: Map<Element, Kind>) {
    drop(u);
    for (const t of u.texts) {
      if (t.parentNode && LETTER.test(original(t))) consider(t.parentNode as Container, [t], memo, u.title);
    }
  }

  /* ────── API ────── */

  /** Start in this document (nothing if started) and say how much there is. */
  function start(): { units: number; chars: number } {
    if (!active && document.body) {
      active = true;
      observer = new MutationObserver(onRecords);
      watch(document);
      const memo = new Map<Element, Kind>();
      collectTitle(memo);
      walk(document.body, memo);
    }
    let chars = 0;
    for (const u of units.values()) for (const t of u.texts) chars += original(t).length;
    return { units: units.size, chars };
  }

  /** The next runs to translate, those nearest the viewport first, up to `maxChars` (at least one). */
  function take(maxChars: number, maxItems: number): Array<{ id: number; src: string }> {
    if (!active) return [];
    const vw = innerWidth;
    const vh = innerHeight;
    const memo = new Map<Element, Kind>();
    const fresh: Array<{ u: Unit; d: number }> = [];
    for (const u of Array.from(units.values())) {
      if (u.state !== 'new') continue;
      if (!intact(u)) retire(u);
      else fresh.push({ u, d: distance(u, vw, vh) });
    }
    fresh.sort((a, b) => a.d - b.d);
    const out: Array<{ id: number; src: string }> = [];
    let chars = 0;
    for (const { u } of fresh) {
      u.els = [];
      const src = serialize(u.nodes, u.els, memo).replace(/\s+/g, ' ').trim();
      if (out.length && (chars + src.length > maxChars || out.length >= maxItems)) break;
      u.state = 'pending';
      out.push({ id: u.id, src });
      chars += src.length;
    }
    return out;
  }

  /** Write translations in; returns how many runs took theirs. */
  function apply(items: Array<{ id: number; html: string }>): number {
    if (!active || !observer) return 0;
    onRecords(observer.takeRecords()); // the page's, from before
    const memo = new Map<Element, Kind>();
    let done = 0;
    for (const { id, html } of items) {
      const u = units.get(id);
      if (!u || u.state !== 'pending') continue;
      if (!intact(u)) {
        retire(u);
        continue;
      }
      const trans = Array.from(parser.parseFromString(`<!doctype html><body>${html}`, 'text/html').body.childNodes);
      if (!fits(u.nodes, trans, u.els, memo)) {
        split(u, memo);
        continue;
      }
      place(u.container, u.nodes, trans, u.els, memo);
      keepEdges(u);
      u.state = 'done';
      done++;
    }
    observer.takeRecords(); // the engine's own
    if (hasNew()) wake(true);
    return done;
  }

  /** Runs taken but not translated (the request failed), to take again. */
  function release(ids: number[]) {
    for (const id of ids) {
      const u = units.get(id);
      if (u?.state === 'pending') u.state = 'new';
    }
  }

  /** Resolves true once there is something new to take, false when translation ends here. */
  function wait(): Promise<boolean> {
    if (!active) return Promise.resolve(false);
    if (hasNew()) return Promise.resolve(true);
    return new Promise((resolve) => waiters.push(resolve));
  }

  /** Put the page's text back as it was, and stop. */
  function restore(): number {
    if (!active) return 0;
    if (observer) onRecords(observer.takeRecords());
    observer?.disconnect();
    clearTimeout(quietTimer);
    clearTimeout(maxTimer);
    let n = 0;
    for (const [t, value] of originals) {
      if (t.nodeValue !== value) {
        t.nodeValue = value;
        n++;
      }
    }
    for (const t of created) t.remove();
    for (const [container, before] of orders) {
      const still = before.filter((c) => c.parentNode === container);
      for (let i = still.length - 2; i >= 0; i--) {
        if (still[i].nextSibling !== still[i + 1]) container.insertBefore(still[i], still[i + 1]);
      }
    }
    active = false;
    units = new Map();
    owner = new WeakMap();
    originals = new Map();
    written = new WeakMap();
    resets = new WeakMap();
    created = [];
    orders = new Map();
    observed = new WeakSet();
    observer = null;
    dirty = new Set();
    quietTimer = maxTimer = undefined;
    wake(false);
    return n;
  }

  g.__pureTranslate = { start, take, apply, release, wait, restore };
  return true;
}
