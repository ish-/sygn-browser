/**
 * What browser://extensions lets the user set for an extension (docs/EXTENSIONS.md): its
 * Auto-update choice, its shortcuts, its permissions, search results pages, sites for a day and
 * the Ask mode. A probe MV3 extension with a key (so it loads as an installed one), asking for
 * 127.0.0.1, with a content script there and a command.
 */
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { TestServer } from './lib/server.ts';

const NAME = 'E2E Controls Probe';

const CONTENT = `document.documentElement.dataset.e2eControls = 'ran';`;

const WORKER = `
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg.cmd) {
      case 'storage': await chrome.storage.local.set({ x: 1 }); return (await chrome.storage.local.get('x')).x;
      case 'menus': return new Promise((resolve) => chrome.contextMenus.removeAll(() => resolve(chrome.runtime.lastError ? String(chrome.runtime.lastError.message) : 'ok')));
    }
  })().then(reply, (err) => reply({ error: String(err) }));
  return true;
});`;

/** A key, and the id Chrome derives from it (the first 16 bytes of its SHA-256, 0–f as a–p). */
function newKey(): { key: string; id: string } {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const hex = crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex');
  return { key: der.toString('base64'), id: [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('') };
}

function writeProbe(profile: string, id: string, key: string) {
  const dir = path.join(profile, 'Extensions', id, '1.0_0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: NAME,
    version: '1.0',
    key,
    background: { service_worker: 'sw.js' },
    permissions: ['storage', 'contextMenus'],
    host_permissions: ['http://127.0.0.1/*'],
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'] }],
    commands: {
      _execute_action: { suggested_key: { default: 'Ctrl+Shift+Y' } },
      probe: { description: 'Probe command', suggested_key: { default: 'Alt+Shift+P' } },
    },
    action: {},
  }));
  fs.writeFileSync(path.join(dir, 'content.js'), CONTENT);
  fs.writeFileSync(path.join(dir, 'sw.js'), WORKER);
}

let app: App;
let server: TestServer;
let profile: string;
let probe: { key: string; id: string };
let home: string;

before(async () => {
  server = await new TestServer().start();
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sygn-e2e-extctl-'));
  probe = newKey();
  writeProbe(profile, probe.id, probe.key);
  fs.writeFileSync(path.join(profile, 'extension-installs.json'), '{}');
  // Saved by a build from before the Auto-update choice: one list, read as "after the wait"
  fs.writeFileSync(path.join(profile, 'extension-updates.json'), JSON.stringify({ lastCheck: Date.now(), autoUpdate: [probe.id], offers: {}, flags: {}, verdicts: {} }));
  app = await launch({ profile });
  home = (await app.state()).openOrder[0];
});

after(async () => {
  await app?.quit();
  await server?.stop();
  if (profile && !process.env.SYGN_E2E_KEEP) fs.rmSync(profile, { recursive: true, force: true });
});

beforeEach(async () => {
  await app.eval((ctx, home) => {
    const m = ctx.mgr();
    m.hideUi();
    for (const id of [...m.openOrder]) if (id !== home) m.closeTab(id, true, false);
    m.switchToTab(home);
  }, home);
});

/** browser://extensions, where window.browserAPI has the page's calls. */
const extensionsPage = () => app.openTab('browser://extensions');

test('Auto-update: a list saved before reads as after the wait; the choice is saved as a mode', async () => {
  const page = await extensionsPage();
  const mode = () => app.inTab(page, (id) => (window as any).browserAPI.extensionsUpdates().then((s: any) => s.extensions[id]?.autoUpdate ?? 'off'), probe.id);
  assert.equal(await mode(), 'wait');
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetAutoUpdate(id, 'now'), probe.id);
  assert.equal(await mode(), 'now');
  const saved = JSON.parse(fs.readFileSync(path.join(profile, 'extension-updates.json'), 'utf8'));
  assert.deepEqual([saved.autoUpdate, saved.autoUpdateNow], [[], [probe.id]]);
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetAutoUpdate(id, 'off'), probe.id);
  assert.equal(await mode(), 'off');
  await app.inTab(page, (id) => (window as any).browserAPI.extensionsSetAutoUpdate(id, 'sometimes'), probe.id);
  assert.equal(await mode(), 'off', 'an unknown mode is refused');
});
