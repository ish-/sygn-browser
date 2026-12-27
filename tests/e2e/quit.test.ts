/**
 * ⌘Q asks before it quits (src/main/confirmQuit.ts, docs/architecture/persistence.md). The menu
 * item is clicked: a hotkey needs a focused window, which a test instance never has.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { launch, type App, type LaunchOptions } from './lib/app.ts';

const QUIT_SEEN = '[e2e] before-quit';
let app: App;

/** Starts the app; a quit that begins is told on its output, which outlives the inspector. */
async function start(opts: LaunchOptions = {}) {
  app = await launch(opts);
  await app.eval((ctx, seen) => { ctx.electron.app.once('before-quit', () => console.log(seen)); }, QUIT_SEEN);
}

afterEach(() => app?.quit());

const quitting = () => app.output.includes(QUIT_SEEN);

/** Clicks Quit in the menu, `times` in a row, as its hotkey does. */
const clickQuit = (times = 1) => app.eval((ctx, times) => {
  const item = ctx.electron.Menu.getApplicationMenu()!.getMenuItemById('quit')!;
  for (let i = 0; i < times; i++) item.click();
}, times);

describe('Quit in the menu', () => {
  test('asks; Cancel leaves the app running, and the next one asks again', async () => {
    await start();
    await app.stubDialogs(); // answers Cancel
    await clickQuit(2);
    await app.poll(async () => (await app.dialogs()).length > 0, { what: 'the question' });
    const asked = await app.dialogs();
    assert.equal(asked.length, 1, 'a second ⌘Q while asked asks no second time');
    assert.deepEqual(asked[0].buttons, ['Quit', 'Cancel']);
    assert.match(asked[0].message, /^Quit .+\?$/);
    await clickQuit();
    await app.poll(async () => (await app.dialogs()).length === 2, { what: 'the question again' });
    assert.equal(quitting(), false);
  });

  test('Quit in the question quits', async () => {
    await start();
    await app.stubDialogs([{ response: 0 }]);
    await clickQuit();
    await app.poll(quitting, { what: 'the quit' });
  });

  test('with "Ask before quitting" off it quits at once', async () => {
    await start({ settings: { confirmQuit: false } });
    // A question would be answered Cancel, and nothing would quit.
    await app.stubDialogs();
    await clickQuit();
    await app.poll(quitting, { what: 'the quit' });
  });

  test('its keys stay out of reach of the commands', { skip: process.platform === 'win32' && 'Exit has no keys there' }, async () => {
    await start();
    const r = await app.inOverlay(() => (window as any).browserAPI.keyBindingSet('view.history', 'CmdOrCtrl+Q'));
    assert.deepEqual(r, { ok: false, error: 'reserved', owner: 'Quit' });
  });
});
