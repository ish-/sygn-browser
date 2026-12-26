/**
 * Certificates the user proceeded with (src/main/certExceptions.ts): what an exception covers, and for
 * how long. That every port of the host shares it is up to loadErrors.ts (tests/e2e/errors.test.ts).
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { CertExceptions, EXCEPTION_MS } from '../../src/main/certExceptions.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sygn-cert-exceptions-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let files = 0;
const file = () => path.join(dir, `${++files}.json`);

const ERROR = 'net::ERR_CERT_AUTHORITY_INVALID';

describe('CertExceptions', () => {
  test('covers the host, the certificate and the error the user saw, nothing else', () => {
    const list = new CertExceptions(file());
    assert.equal(list.has('localhost', 'sha256/a', ERROR), false);
    list.add('localhost', 'sha256/a', ERROR);
    assert.equal(list.has('localhost', 'sha256/a', ERROR), true);
    assert.equal(list.has('localhost', 'sha256/b', ERROR), false);
    assert.equal(list.has('example.com', 'sha256/a', ERROR), false);
    assert.equal(list.has('localhost', 'sha256/a', 'net::ERR_CERT_DATE_INVALID'), false);
  });

  test('lasts 7 days from Proceed, over a restart; proceeding anew starts them again', () => {
    const f = file();
    let now = 1_000;
    const list = new CertExceptions(f, () => now);
    list.add('localhost', 'sha256/a', ERROR);
    now += EXCEPTION_MS - 1;
    assert.equal(list.has('localhost', 'sha256/a', ERROR), true);
    assert.equal(new CertExceptions(f, () => now).has('localhost', 'sha256/a', ERROR), true);
    now += 1;
    assert.equal(list.has('localhost', 'sha256/a', ERROR), false);
    assert.equal(new CertExceptions(f, () => now).has('localhost', 'sha256/a', ERROR), false);
    list.add('localhost', 'sha256/a', ERROR);
    assert.equal(list.has('localhost', 'sha256/a', ERROR), true);
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).length, 1, 'the ended one is gone from the file');
  });

  test('clear forgets all, on disk too', () => {
    const f = file();
    const list = new CertExceptions(f);
    list.add('localhost', 'sha256/a', ERROR);
    list.clear();
    assert.equal(list.has('localhost', 'sha256/a', ERROR), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), []);
  });

  test('a file of something else is no exception', () => {
    const f = file();
    for (const text of ['', '{}', 'null', '[null, 1, {"host":"localhost"}]']) {
      fs.writeFileSync(f, text);
      assert.equal(new CertExceptions(f).has('localhost', 'sha256/a', ERROR), false, text);
    }
  });
});
