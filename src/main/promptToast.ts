import { BrowserWindow, WebContents, WebContentsView } from 'electron';
import { TITLE_BAR_HEIGHT } from './titleBarPage';
import { inPageFullScreen } from './pageFullScreen';

/**
 * A notice with buttons at the top right of a window, for a question a page's opening raises and
 * that may go unanswered: an extension in Ask mode wanting the page's site (extensionAsk.ts). Like
 * toast.ts it is a page of its own in a transparent WebContentsView raised on top of the tabs and
 * the overlay, so nothing goes into the tab's page; unlike a toast it stays until a button is
 * clicked or SHOW_MS pass (then the answer is null), and questions wait in a queue, one shown at a
 * time. A click hands the keyboard back to what is in front. Buttons take the mouse only.
 *
 * The answer comes back as the result of executeJavaScript: `answer()` in the page returns a
 * promise a button resolves. The view is made with the first question and lives as long as its
 * window.
 */

export interface PromptButton {
  /** What showPrompt resolves with when it is clicked. */
  id: string;
  label: string;
  primary?: boolean;
}

export interface Prompt {
  text: string;
  detail?: string;
  buttons: PromptButton[];
}

const SHOW_MS = 20000;
const FADE_MS = 160;
const PAD = 12;
/** As the toast's: from the right edge and from below the title bar strip's place. */
const MARGIN = 12;
const MAX_WIDTH = 420;
/** While no question shows: one transparent pixel, so the page keeps drawing (see toast.ts NO_BOUNDS). */
const NO_BOUNDS = { x: 0, y: 0, width: 1, height: 1 };

// No backticks in the page script below: it lives inside this template literal.
const HTML = `<!DOCTYPE html>
<meta charset="utf-8">
<style>
  html, body { margin: 0; background: transparent; overflow: hidden; user-select: none; cursor: default; }
  #box {
    position: absolute;
    left: ${PAD}px;
    top: ${PAD}px;
    box-sizing: border-box;
    width: max-content;
    padding: 9px 12px 10px 14px;
    border-radius: 10px;
    background: rgba(40, 40, 40, .96);
    border: 1px solid rgba(255, 255, 255, .14);
    color: rgba(255, 255, 255, .92);
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    box-shadow: 0 3px 12px rgba(0, 0, 0, .35);
    opacity: 0;
    transform: translateX(12px);
    transition: opacity ${FADE_MS}ms ease-out, transform ${FADE_MS}ms ease-out;
  }
  #box.shown { opacity: 1; transform: none; }
  #text { color: #fff; font-weight: 500; }
  #detail { color: rgba(255, 255, 255, .6); font-size: 12px; }
  #detail:empty { display: none; }
  #buttons { display: flex; gap: 6px; margin-top: 8px; justify-content: flex-end; }
  button {
    font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 6px; cursor: pointer;
    color: rgba(255, 255, 255, .9); background: rgba(255, 255, 255, .1); border: 1px solid rgba(255, 255, 255, .16);
  }
  button:hover { background: rgba(255, 255, 255, .18); }
  button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  button.primary:hover { background: #1d4ed8; }
  @media (prefers-reduced-motion: reduce) { #box { transition: none; } }
</style>
<div id="box"><div id="text"></div><div id="detail"></div><div id="buttons"></div></div>
<script>
  const box = document.getElementById('box');
  let settle = null;
  /** Put in the question; returns its size in CSS px. */
  window.setPrompt = (text, detail, buttons, maxWidth) => {
    document.getElementById('text').textContent = text;
    document.getElementById('detail').textContent = detail;
    const row = document.getElementById('buttons');
    row.textContent = '';
    for (const b of buttons) {
      const el = document.createElement('button');
      el.textContent = b.label;
      el.dataset.choice = b.id;
      if (b.primary) el.className = 'primary';
      el.onclick = () => { if (settle) settle(b.id); };
      row.appendChild(el);
    }
    box.style.maxWidth = maxWidth + 'px';
    return { width: box.offsetWidth, height: box.offsetHeight };
  };
  /** Resolves with the id of the button clicked, or null from cancel(). */
  window.answer = () => new Promise((resolve) => { settle = (id) => { settle = null; resolve(id); }; });
  window.cancel = () => { if (settle) settle(null); };
  window.reveal = (shown) => box.classList.toggle('shown', shown);
</script>`;

const PAGE_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(HTML);

interface Question {
  prompt: Prompt;
  resolve: (answer: string | null) => void;
  handBackFocus: () => void;
}

interface PromptView {
  view: WebContentsView;
  ready: Promise<boolean>;
  queue: Question[];
  current: Question | null;
  size: { width: number; height: number };
  timer?: NodeJS.Timeout;
  dispose: () => void;
}

const views = new Map<BrowserWindow, PromptView>();

/** The webContents of `win`'s questions, if it has asked any (for tests and the task manager). */
export function promptContents(win: BrowserWindow): WebContents | undefined {
  return views.get(win)?.view.webContents;
}

/**
 * Ask `prompt` in `win`, after the questions before it. Resolves with the id of the button clicked,
 * or null when it went unanswered or the window closed.
 */
export function showPrompt(win: BrowserWindow, prompt: Prompt, handBackFocus: () => void): Promise<string | null> {
  if (win.isDestroyed()) return Promise.resolve(null);
  const p = views.get(win) ?? create(win);
  return new Promise((resolve) => {
    p.queue.push({ prompt, resolve, handBackFocus });
    if (!p.current) void next(win, p);
  });
}

async function next(win: BrowserWindow, p: PromptView) {
  const q = p.queue.shift();
  p.current = q ?? null;
  if (!q) return;
  const wc = p.view.webContents;
  const done = (answer: string | null) => {
    if (p.current !== q) return;
    clearTimeout(p.timer);
    p.current = null;
    q.resolve(answer);
    hide(win, p);
    // A click focused the question's page: the keyboard goes back to what is in front
    if (!wc.isDestroyed() && wc.isFocused()) q.handBackFocus();
    if (views.get(win) === p) void next(win, p);
  };
  if (!(await p.ready) || win.isDestroyed()) return done(null);
  const maxWidth = Math.max(200, Math.min(MAX_WIDTH, win.getContentBounds().width - 2 * MARGIN));
  const size = await wc
    .executeJavaScript(`setPrompt(${JSON.stringify(q.prompt.text)}, ${JSON.stringify(q.prompt.detail ?? '')}, ${JSON.stringify(q.prompt.buttons)}, ${maxWidth})`)
    .catch(() => null);
  if (!size || win.isDestroyed()) return done(null);
  const zoom = wc.getZoomFactor();
  p.size = { width: Math.ceil(size.width * zoom), height: Math.ceil(size.height * zoom) };
  layout(win, p);
  raise(win, p);
  wc.executeJavaScript('answer()', true).then((id: unknown) => done(typeof id === 'string' ? id : null), () => done(null));
  wc.executeJavaScript('reveal(true)').catch(() => {});
  p.timer = setTimeout(() => {
    if (!wc.isDestroyed()) wc.executeJavaScript('cancel()').catch(() => done(null));
    else done(null);
  }, SHOW_MS);
}

function create(win: BrowserWindow): PromptView {
  const view = new WebContentsView({
    webPreferences: { transparent: true, nodeIntegration: false, contextIsolation: true },
  });
  view.setBackgroundColor('#00000000');
  view.setBounds(NO_BOUNDS);
  win.contentView.addChildView(view);
  const relayout = () => {
    if (p.current) layout(win, p);
  };
  const closed = () => dispose(win);
  win.on('resize', relayout);
  win.on('enter-full-screen', relayout);
  win.on('leave-full-screen', relayout);
  win.on('closed', closed);
  const p: PromptView = {
    view,
    ready: view.webContents.loadURL(PAGE_URL).then(() => true, () => false),
    queue: [],
    current: null,
    size: { width: 0, height: 0 },
    dispose: () => {
      win.off('resize', relayout);
      win.off('enter-full-screen', relayout);
      win.off('leave-full-screen', relayout);
      win.off('closed', closed);
    },
  };
  views.set(win, p);
  return p;
}

/** At the top right, under the title bar strip's place, as the toast. */
function layout(win: BrowserWindow, p: PromptView) {
  const { width } = win.getContentBounds();
  const top = (inPageFullScreen(win) ? 0 : TITLE_BAR_HEIGHT) + MARGIN;
  p.view.setBounds({
    x: Math.max(0, width - MARGIN - p.size.width - PAD),
    y: top - PAD,
    width: p.size.width + 2 * PAD,
    height: p.size.height + 2 * PAD,
  });
}

function raise(win: BrowserWindow, p: PromptView) {
  const children = win.contentView.children;
  if (children[children.length - 1] !== p.view) win.contentView.addChildView(p.view);
}

function hide(win: BrowserWindow, p: PromptView) {
  const wc = p.view.webContents;
  if (wc.isDestroyed()) return;
  wc.executeJavaScript('reveal(false)').catch(() => {});
  setTimeout(() => {
    if (!p.current && views.get(win) === p && !win.isDestroyed()) p.view.setBounds(NO_BOUNDS);
  }, FADE_MS + 50);
}

function dispose(win: BrowserWindow) {
  const p = views.get(win);
  if (!p) return;
  views.delete(win);
  clearTimeout(p.timer);
  p.dispose();
  const pending = [...(p.current ? [p.current] : []), ...p.queue];
  p.current = null;
  p.queue = [];
  for (const q of pending) q.resolve(null);
  const wc = p.view.webContents;
  if (!win.isDestroyed()) win.contentView.removeChildView(p.view);
  if (!wc.isDestroyed()) wc.close();
}
