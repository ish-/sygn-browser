/**
 * Extensions on a dark or light title bar (docs/architecture/title-bar.md, docs/EXTENSIONS.md): a
 * one-tone icon comes in the strip's ink, and the popup of a window with a dark strip and border
 * gets `prefers-color-scheme: dark` in a light system. Two probe extensions, a black icon and a
 * blue one. The app's scheme is set with nativeTheme.themeSource, so the system's does not matter.
 */
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import * as zlib from 'node:zlib';
import { launch, type App } from './lib/app.ts';

const DARK = '#1e2030';
const LIGHT = '#f0e8d8';

/** Writes down what the page saw as it started, and what it sees now is asked later. */
const POPUP = `<!DOCTYPE html><title>popup</title><script src="popup.js"></script><body style="width:200px;height:100px">popup`;
const POPUP_JS = `document.documentElement.dataset.atStart = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';`;

/** A 32×32 PNG of one colour. */
function png(r: number, g: number, b: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const size = 32;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8); // 8 bits, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => Buffer.from([r, g, b])))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Puts an extension with `icon` into the profile, as an installed one (with a key); returns its id. */
function writeProbe(profile: string, name: string, icon: Buffer): string {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const hex = crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex');
  const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const dir = path.join(profile, 'Extensions', id, '1.0_0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name, version: '1.0', key: der.toString('base64'),
    action: { default_icon: { 32: 'icon.png' }, default_popup: 'popup.html' },
  }));
  fs.writeFileSync(path.join(dir, 'icon.png'), icon);
  fs.writeFileSync(path.join(dir, 'popup.html'), POPUP);
  fs.writeFileSync(path.join(dir, 'popup.js'), POPUP_JS);
  return id;
}

let app: App;
let profile: string;
let black: string;
let blue: string;

before(async () => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sygn-e2e-exttheme-'));
  black = writeProbe(profile, 'E2E Black', png(0, 0, 0));
  blue = writeProbe(profile, 'E2E Blue', png(20, 20, 120));
  app = await launch({ profile, settings: { showWindowControls: true, titleBarColor: 'custom', titleBarCustomColor: LIGHT, pageBorderWidth: 6 } });
  await app.poll(() => app.eval((ctx) => ctx.win().webContents.executeJavaScript(`document.querySelectorAll('#extension-icons img').length`)).then((n) => n === 2), { what: 'both icons in the strip' });
});

after(async () => {
  await app?.quit();
  if (profile && !process.env.SYGN_E2E_KEEP) fs.rmSync(profile, { recursive: true, force: true });
});

const set = (key: string, value: unknown) => app.eval((ctx, key, value) => { ctx.electron.ipcMain.emit('settings:set', {}, key, value); }, key, value);
const scheme = (value: 'light' | 'dark') => app.eval((ctx, value) => { ctx.electron.nativeTheme.themeSource = value; }, value);

beforeEach(async () => {
  await scheme('light');
  await set('titleBarColor', 'custom');
  await set('titleBarCustomColor', LIGHT);
  await set('pageBorderColor', 'titleBar');
});

/** The colour drawn in the middle of an extension's icon in the pinned strip, as r,g,b. */
const drawn = (id: string) => app.eval(async (ctx, id) => {
  const strip = ctx.win().webContents;
  const at = await strip.executeJavaScript(`(() => {
    const img = document.querySelector('#extension-icons img[src*="${id}"]');
    if (!img || !img.complete || !img.naturalWidth) return null;
    const r = img.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2) - 2, y: Math.round(r.y + r.height / 2) - 2, width: 4, height: 4 };
  })()`);
  if (!at) return null;
  const b = (await strip.capturePage(at)).toBitmap();
  return b.length ? [b[2], b[1], b[0]] : null;
}, id);
const near = (a: number[] | null, b: number[]) => !!a && a.every((c, i) => Math.abs(c - b[i]) < 40);
const drawnAs = (id: string, rgb: number[], what: string) => app.poll(async () => near(await drawn(id), rgb), { what });

test('a black icon is white on a dark strip and black on a light one; a coloured one stays', async () => {
  await drawnAs(black, [0, 0, 0], 'the black icon black on the light strip');
  await set('titleBarCustomColor', DARK);
  await drawnAs(black, [255, 255, 255], 'the black icon white on the dark strip');
  await drawnAs(blue, [20, 20, 120], 'the blue icon still blue');
  await set('titleBarCustomColor', LIGHT);
  await drawnAs(black, [0, 0, 0], 'the black icon black again');
});

test('with the system colours the icon follows the system', async () => {
  await set('titleBarColor', 'system');
  await drawnAs(black, [0, 0, 0], 'black in the light system');
  await scheme('dark');
  await drawnAs(black, [255, 255, 255], 'white in the dark system');
});

/** Opens the black probe's popup from its icon; the scheme its page saw at its start and sees now, and its strip's icon address. */
async function popupScheme(): Promise<{ atStart: string; now: string; icon: string }> {
  await app.eval((ctx, id) => ctx.win().webContents.executeJavaScript(`document.querySelector('#extension-icons img[src*="${id}"]').parentElement.click()`), black);
  const seen = await app.waitFor(async (ctx) => {
    const win = ctx.electron.BrowserWindow.getAllWindows().find((w) => !ctx.managers.has(w.id));
    const page = (win?.contentView.children[0] as any)?.webContents as Electron.WebContents | undefined;
    if (!win || !page || page.isLoading() || !page.getURL().startsWith('chrome-extension://')) return null;
    const [atStart, now] = await page.executeJavaScript(`[document.documentElement.dataset.atStart, matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light']`);
    const icon = await win.webContents.executeJavaScript(`document.getElementById('icon')?.getAttribute('src') || ''`);
    return atStart && icon && { atStart, now, icon };
  }, { what: 'the popup' });
  await app.eval((ctx) => { for (const w of ctx.electron.BrowserWindow.getAllWindows()) if (!ctx.managers.has(w.id)) w.close(); });
  await app.waitFor((ctx) => ctx.electron.BrowserWindow.getAllWindows().every((w) => ctx.managers.has(w.id)), { what: 'the popup closed' });
  return seen as { atStart: string; now: string; icon: string };
}

test('a popup is dark from its start where the strip and the border are dark, in a light system', async () => {
  const onLight = await popupScheme();
  assert.deepEqual([onLight.atStart, onLight.now], ['light', 'light'], 'a light strip');
  assert.match(onLight.icon, /&ink=dark$/);

  await set('titleBarCustomColor', DARK);
  const onDark = await popupScheme();
  assert.deepEqual([onDark.atStart, onDark.now], ['dark', 'dark'], 'a dark strip and border');
  assert.match(onDark.icon, /&ink=light$/);

  await set('pageBorderCustomColor', LIGHT);
  await set('pageBorderColor', 'custom');
  assert.equal((await popupScheme()).now, 'light', 'a dark strip, a light border');
});

test('a tab keeps the system\'s scheme beside a dark strip', async () => {
  await set('titleBarCustomColor', DARK);
  const t = await app.openTab('data:text/html,<title>tab</title>tab');
  assert.equal(await app.inTab(t, () => matchMedia('(prefers-color-scheme: dark)').matches), false);
});
