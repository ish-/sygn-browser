/**
 * Translate Page's pure parts: the target language (src/shared/translateLanguages.ts) and the
 * Google Translate client (src/main/googleTranslate.ts) with a fetch of the test's own.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { languageName, sameLanguage, translateCodeOf, translateTarget } from '../../src/shared/translateLanguages.ts';
import {
  parseResponse,
  requestBody,
  requestUrl,
  tidyTranslation,
  TranslateError,
  translateSegments,
  type FetchLike,
} from '../../src/main/googleTranslate.ts';

describe('translateCodeOf', () => {
  test('a locale is its language', () => {
    assert.equal(translateCodeOf('ru-RU'), 'ru');
    assert.equal(translateCodeOf('en_GB'), 'en');
    assert.equal(translateCodeOf('de'), 'de');
  });

  test('Chinese by script or region, Portuguese of Portugal apart', () => {
    assert.equal(translateCodeOf('zh-Hans-CN'), 'zh-CN');
    assert.equal(translateCodeOf('zh-Hant-TW'), 'zh-TW');
    assert.equal(translateCodeOf('zh-HK'), 'zh-TW');
    assert.equal(translateCodeOf('zh'), 'zh-CN');
    assert.equal(translateCodeOf('pt-BR'), 'pt');
    assert.equal(translateCodeOf('pt-PT'), 'pt-PT');
  });

  test("Google's old codes are today's", () => {
    assert.equal(translateCodeOf('iw'), 'he');
    assert.equal(translateCodeOf('jw'), 'jv');
    assert.equal(translateCodeOf('tl'), 'fil');
    assert.equal(translateCodeOf('nb-NO'), 'no');
  });

  test('a language Google has not is null', () => {
    assert.equal(translateCodeOf('tlh'), null);
    assert.equal(translateCodeOf(''), null);
  });
});

describe('translateTarget', () => {
  test('the setting when it is a language', () => {
    assert.equal(translateTarget('fr', ['ru-RU']), 'fr');
  });

  test("empty or unknown: the first of the system's languages Google has", () => {
    assert.equal(translateTarget('', ['tlh', 'uk-UA', 'ru']), 'uk');
    assert.equal(translateTarget('xx', ['ru-RU']), 'ru');
    assert.equal(translateTarget(undefined, []), 'en');
  });
});

describe('sameLanguage', () => {
  test('codes of one language match, Chinese scripts do not', () => {
    assert.equal(sameLanguage('en', 'en'), true);
    assert.equal(sameLanguage('iw', 'he'), true);
    assert.equal(sameLanguage('zh-CN', 'zh-TW'), false);
    assert.equal(sameLanguage('en', 'ru'), false);
    assert.equal(sameLanguage('und', 'ru'), false);
  });
});

describe('languageName', () => {
  test('in English, Chinese by script, an unknown code as it is', () => {
    assert.equal(languageName('ru'), 'Russian');
    assert.equal(languageName('iw'), 'Hebrew');
    assert.match(languageName('zh-TW'), /Traditional/);
    assert.equal(languageName('ru', 'ru'), 'русский');
  });
});

describe('the request', () => {
  test('one q per segment, HTML, the source detected', () => {
    const url = new URL(requestUrl('ru'));
    assert.equal(url.origin + url.pathname, 'https://translate.googleapis.com/translate_a/t');
    assert.equal(url.searchParams.get('client'), 'gtx');
    assert.equal(url.searchParams.get('sl'), 'auto');
    assert.equal(url.searchParams.get('tl'), 'ru');
    assert.equal(url.searchParams.get('format'), 'html');
    assert.deepEqual(new URLSearchParams(requestBody(['a & b', '<span i=0>x</span>'])).getAll('q'), ['a & b', '<span i=0>x</span>']);
  });
});

describe('parseResponse', () => {
  test('[[translation, language], …] as Google answers with sl=auto', () => {
    assert.deepEqual(parseResponse('[["Привет","en"],["Как дела?","de"]]', 2), [
      { html: 'Привет', lang: 'en' },
      { html: 'Как дела?', lang: 'de' },
    ]);
  });

  test('plain strings, as with a fixed source language', () => {
    assert.deepEqual(parseResponse('["Привет","Пока"]', 2), [{ html: 'Привет', lang: '' }, { html: 'Пока', lang: '' }]);
    assert.deepEqual(parseResponse('"Привет"', 1), [{ html: 'Привет', lang: '' }]);
  });

  test("Google's traffic page is a refusal, a wrong count a bad answer", () => {
    assert.throws(() => parseResponse('<html><title>Sorry...</title></html>', 1), (e: TranslateError) => e.kind === 'refused');
    assert.throws(() => parseResponse('[["a","en"]]', 2), (e: TranslateError) => e.kind === 'bad-response');
    assert.throws(() => parseResponse('[[1,"en"]]', 1), (e: TranslateError) => e.kind === 'bad-response');
  });
});

describe('tidyTranslation', () => {
  test("drops the space Google puts between a tag and a period or comma", () => {
    assert.equal(tidyTranslation('<span i=0>Красная</span> машина <span i=1>быстрая</span> .'), '<span i=0>Красная</span> машина <span i=1>быстрая</span>.');
    assert.equal(tidyTranslation('Нажмите <span i=0>здесь</span> , чтобы'), 'Нажмите <span i=0>здесь</span>, чтобы');
    assert.equal(tidyTranslation('<span i=0></span> .'), '<span i=0></span>.');
  });

  test('keeps the space before French punctuation and between words', () => {
    assert.equal(tidyTranslation('<span i=0>Bonjour</span> !'), '<span i=0>Bonjour</span> !');
    assert.equal(tidyTranslation('<span i=0>a</span> b'), '<span i=0>a</span> b');
  });
});

describe('translateSegments', () => {
  const answer = (status: number, body: string): FetchLike => async () => ({ ok: status === 200, status, text: async () => body });

  test('posts the segments and tidies the translations', async () => {
    let seen: { url: string; body: string } | null = null;
    const fetchFn: FetchLike = async (url, init) => {
      seen = { url, body: init.body };
      return { ok: true, status: 200, text: async () => '[["<span i=0>Да</span> .","en"]]' };
    };
    const out = await translateSegments(fetchFn, ['<span i=0>Yes</span>.'], 'ru', { base: 'http://127.0.0.1:1/t' });
    assert.deepEqual(out, [{ html: '<span i=0>Да</span>.', lang: 'en' }]);
    assert.ok(seen!.url.startsWith('http://127.0.0.1:1/t?'));
    assert.deepEqual(new URLSearchParams(seen!.body).getAll('q'), ['<span i=0>Yes</span>.']);
  });

  test('nothing to send, no request', async () => {
    const fetchFn: FetchLike = async () => assert.fail('no request expected');
    assert.deepEqual(await translateSegments(fetchFn, [], 'ru'), []);
  });

  test('429 is a refusal, a failed fetch a network error', async () => {
    await assert.rejects(translateSegments(answer(429, ''), ['a'], 'ru'), (e: TranslateError) => e.kind === 'refused');
    await assert.rejects(translateSegments(answer(500, ''), ['a'], 'ru'), (e: TranslateError) => e.kind === 'bad-response');
    const offline: FetchLike = async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); };
    await assert.rejects(translateSegments(offline, ['a'], 'ru'), (e: TranslateError) => e.kind === 'network' && /DISCONNECTED/.test(e.message));
  });
});
