/**
 * Load errors, crashes, beforeunload and HTTP auth (docs/architecture/errors.md). Sheets are
 * answered by the dialog stub.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, type App } from './lib/app.ts';
import { html, TestServer } from './lib/server.ts';

let app: App;
let server: TestServer;
let home: string;
/** A port nothing listens on: connections are refused. */
let closedPort: number;

before(async () => {
  server = await new TestServer().start();
  server.route('/guarded', html('guarded', `<script>
    addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });
  </script>`));
  server.route('/auth', (req, res) => {
    const expected = 'Basic ' + Buffer.from('user:secret').toString('base64');
    if (req.headers.authorization === expected) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html('signed in'));
    } else {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="test"', 'content-type': 'text/html' });
      res.end(html('unauthorized', '<p id="body">401 body</p>'));
    }
  });
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  app = await launch();
  home = (await app.state()).openOrder[0];
});

after(async () => {
  await app?.quit();
  await server?.stop();
});

beforeEach(async () => {
  await app.eval((ctx, home) => {
    const m = ctx.mgr();
    m.hideUi();
    for (const id of [...m.openOrder]) if (id !== home) m.closeTab(id, true, false);
    m.switchToTab(home);
  }, home);
  await app.stubDialogs();
});

describe('load errors', () => {
  test('a refused connection shows the error page under the failed URL, with no history visit', async () => {
    const url = `http://127.0.0.1:${closedPort}/nothing-here`;
    const t = await app.eval((ctx, url) => ctx.mgr().openTab(url) as string, url);
    await app.waitFor((ctx, t, url) => ctx.tab(t)?.url === url && !ctx.wc(t)!.isLoading(), { what: 'the failed load' }, t, url);
    const s = await app.state();
    assert.deepEqual(s.tabs.find((x) => x.id === t)!.navHistory, { entries: [url], currentIndex: 0 });
    // The page names the host in its title, and says why in a closed shadow root.
    await app.poll(async () => (await app.eval((ctx, t) => ctx.wc(t)!.getTitle(), t)) === `127.0.0.1:${closedPort}`, { what: 'the error page title' });
    const text = await app.poll(async () => { const t2 = await app.pageText(t); return /refused to connect/.test(t2) && t2; }, { what: 'the error text' });
    assert.match(text, new RegExp(`127\\.0\\.0\\.1:${closedPort} refused to connect\\.`));
    const visits = await app.inOverlay((u) => (window as any).browserAPI.historySearch(u), url);
    assert.deepEqual(visits.filter((v: any) => v.url === url), []);
  });
});

describe('refused certificates', () => {
  /** Two servers with one self-signed certificate, and a third with another, each on a port of localhost. */
  let ports: { first: number; second: number; other: number };
  const servers: https.Server[] = [];

  async function serve(name: string, cert: { key: Buffer; cert: Buffer }): Promise<number> {
    const s = https.createServer(cert, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
      res.end(html(name));
    });
    s.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on('error', () => {});
    });
    await new Promise<void>((r) => s.listen(0, 'localhost', r));
    s.unref();
    servers.push(s);
    return (s.address() as AddressInfo).port;
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sygn-e2e-cert-'));
    const make = (name: string) => {
      const [key, cert] = [path.join(dir, `${name}.key`), path.join(dir, `${name}.pem`)];
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', `/CN=${name}`,
        '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
      return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    };
    const [one, two] = [make('one'), make('two')];
    fs.rmSync(dir, { recursive: true });
    ports = { first: await serve('first', one), second: await serve('second', one), other: await serve('other', two) };
  });

  after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

  const url = (port: number) => `https://localhost:${port}/`;
  const titleOf = (t: string) => app.eval((ctx, t) => ctx.wc(t)!.getTitle(), t);
  const refused = (t: string) => app.poll(async () => /Your connection is not private/.test(await app.pageText(t)), { what: 'the certificate warning' });
  const reach = (t: string, port: number) => app.inTab(t, async (port) => ({
    fetch: await fetch(`https://localhost:${port}/`).then(() => true, () => false),
    socket: await new Promise<boolean>((done) => {
      const ws = new WebSocket(`wss://localhost:${port}/`);
      ws.onopen = () => { ws.close(); done(true); };
      ws.onerror = () => done(false);
    }),
  }), port);

  test('Proceed accepts it on every port of the host, that certificate alone, until the data is cleared', async () => {
    const t = await app.eval((ctx, url) => ctx.mgr().openTab(url) as string, url(ports.first));
    await refused(t);
    // Advanced has the focus; the next button is Proceed. A page not a frame old may drop a key: again until it is in.
    await app.press(t, 'Space');
    await app.poll(async () => {
      if (await titleOf(t) === 'first') return true;
      await app.press(t, 'Tab');
      await app.press(t, 'Space');
      return false;
    }, { what: 'the page after Proceed' });

    assert.deepEqual(await reach(t, ports.second), { fetch: true, socket: true }, 'the same certificate on another port');
    assert.deepEqual(await reach(t, ports.other), { fetch: false, socket: false }, 'another certificate of the host');
    const t2 = await app.eval((ctx, url) => ctx.mgr().openTab(url) as string, url(ports.other));
    await refused(t2);

    const kept = app.readProfileJson<any[]>('certificate-exceptions.json')!;
    assert.equal(kept.length, 1);
    assert.equal(kept[0].host, 'localhost');
    assert.equal(kept[0].error, 'net::ERR_CERT_AUTHORITY_INVALID');
    assert.ok(Math.abs(kept[0].until - Date.now() - 7 * 86400_000) < 60_000, 'for 7 days');

    app = await app.restart();
    home = (await app.state()).openOrder[0];
    const t3 = await app.openTab(url(ports.second));
    assert.equal(await titleOf(t3), 'second', 'after a restart');

    await app.inOverlay(() => (window as any).browserAPI.settingsClearBrowsingData());
    await app.poll(async () => app.readProfileJson<any[]>('certificate-exceptions.json')!.length === 0, { what: 'the exceptions to go' });
  });
});

describe('crashes', () => {
  test('the active tab\'s crash asks; Reload brings the page back', async () => {
    await app.stubDialogs([{ response: 0 }]);
    const t = await app.openTab(server.url('/p/crashy'));
    await app.eval((ctx, t) => ctx.wc(t)!.forcefullyCrashRenderer(), t);
    const [sheet] = await app.poll(async () => { const d = await app.dialogs(); return d.length ? d : false; }, { what: 'the crash sheet' });
    assert.deepEqual(sheet.buttons, ['Reload', 'Close Tab', 'Cancel']);
    await app.poll(() => app.eval((ctx, t) => { const wc = ctx.wc(t)!; return !wc.isCrashed() && !wc.isLoading(); }, t), { what: 'the reload' });
    assert.equal(await app.inTab(t, () => document.title), 'crashy');
  });

  test('Close Tab in the crash sheet closes the tab', async () => {
    await app.stubDialogs([{ response: 1 }]);
    const t = await app.openTab(server.url('/p/crashy'));
    await app.eval((ctx, t) => ctx.wc(t)!.forcefullyCrashRenderer(), t);
    await app.waitFor((ctx, t) => !ctx.state().tabs.some((x: any) => x.id === t), { what: 'the tab to close' }, t);
  });

  test('a background tab that crashed reloads when switched to, without asking', async () => {
    const t = await app.openTab(server.url('/p/background'));
    await app.openTab(server.url('/p/front'));
    await app.eval((ctx, t) => ctx.wc(t)!.forcefullyCrashRenderer(), t);
    await app.waitFor((ctx, t) => ctx.wc(t)!.isCrashed(), { what: 'the crash' }, t);
    await app.eval((ctx, t) => ctx.mgr().switchToTab(t), t);
    await app.poll(() => app.eval((ctx, t) => { const wc = ctx.wc(t)!; return !wc.isCrashed() && !wc.isLoading(); }, t), { what: 'the reload' });
    assert.equal(await app.inTab(t, () => document.title), 'background');
    assert.equal((await app.dialogs()).length, 0);
  });
});

describe('beforeunload', () => {
  test('reloading a page that asks to stay shows "Reload site?"; Cancel keeps it', async () => {
    await app.stubDialogs([{ response: 1 }]);
    const t = await app.openTab(server.url('/guarded'));
    // beforeunload asks only after the page had a user gesture.
    await app.click(t, 'body');
    await app.inTab(t, () => { (window as any).marker = 'still here'; });
    await app.command('page.reload');
    const [sheet] = await app.poll(async () => { const d = await app.dialogs(); return d.length ? d : false; }, { what: 'the sheet' });
    assert.deepEqual(sheet.buttons, ['Reload', 'Cancel']);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await app.inTab(t, () => (window as any).marker), 'still here', 'not reloaded');
  });

  test('Leave goes on to the next page', async () => {
    await app.stubDialogs([{ response: 0 }]);
    const t = await app.openTab(server.url('/guarded'));
    await app.click(t, 'body');
    await app.eval((ctx, t, url) => ctx.wc(t)!.loadURL(url).catch(() => {}), t, server.url('/p/next'));
    await app.poll(async () => (await app.eval((ctx, t) => ctx.wc(t)!.getURL(), t)) === server.url('/p/next'), { what: 'the next page' });
    const [sheet] = await app.dialogs();
    assert.deepEqual(sheet.buttons, ['Leave', 'Cancel']);
  });
});

describe('HTTP auth', () => {
  test('the overlay asks; Sign In sends the credentials and the page loads', async () => {
    const t = await app.eval((ctx, url) => ctx.mgr().openTab(url) as string, server.url('/auth'));
    await app.waitFor((ctx) => ctx.uiMode() === 'auth', { what: 'the auth prompt' });
    await app.inOverlay(() => (window as any).browserAPI.authSubmit('user', 'secret'));
    await app.poll(async () => (await app.eval((ctx, t) => ctx.wc(t)!.getTitle(), t)) === 'signed in', { what: 'the signed-in page' });
    assert.equal(await app.eval((ctx) => ctx.uiMode()), 'hidden');
  });

  test('leaving the prompt cancels: the page shows the server\'s 401 body', async () => {
    // Credentials stay in Chromium's auth cache for the run: another realm path is not enough,
    // so this asks on the other origin.
    const url = server.otherOrigin('/auth');
    const t = await app.eval((ctx, url) => ctx.mgr().openTab(url) as string, url);
    await app.waitFor((ctx) => ctx.uiMode() === 'auth', { what: 'the auth prompt' });
    await app.inOverlay(() => (window as any).browserAPI.hideUi());
    await app.poll(async () => (await app.eval((ctx, t) => ctx.wc(t)!.getTitle(), t)) === 'unauthorized', { what: 'the 401 page' });
  });

  test('the prompt takes the find bar\'s place', async () => {
    const t = await app.openTab(server.url('/p/page'));
    await app.hotkey('page.find');
    // The first origin is signed in and the second was cancelled, which is not remembered: it asks again.
    await app.eval((ctx, t, url) => { ctx.wc(t)!.loadURL(url).catch(() => {}); }, t, server.otherOrigin('/auth'));
    await app.waitFor((ctx) => ctx.uiMode() === 'auth', { what: 'the auth prompt' });
    await app.inOverlay(() => (window as any).browserAPI.hideUi());
    await app.waitFor((ctx) => ctx.uiMode() === 'hidden', { what: 'the prompt to close' });
  });
});
