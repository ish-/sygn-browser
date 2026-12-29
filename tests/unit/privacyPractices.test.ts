/** An extension's privacy practices read from its Chrome Web Store listing (src/main/privacyPractices.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newlyHandled, parsePrivacyPractices } from '../../src/main/privacyPractices.ts';

const ICON = '<svg width="24" height="24" viewBox="0 0 24 24" class=" NMm5M"><path d="M12 2C8 2 5 5 5 9z"/></svg>';
const DECLARES = '<div class="ymRcee"><h2 class="KbQhP">This developer declares that your data is</h2><ul class="rDk2S">'
  + '<li class=LH0qne>Not being sold to third parties, outside of the <a class="Z6CGhd" href="https://developer.chrome.com/x">approved use cases</a></li>'
  + "<li class=LH0qne>Not being used or transferred for purposes that are unrelated to the item&#39;s core functionality</li></ul></div>";

/** The privacy section as the store served it in December 2026 (uBlock Origin Lite's, Grammarly's), trimmed. */
const NONE = '<section class="x"><h2>Privacy</h2><div class="WtZlhc"><div><div class="vECq8">' + ICON
  + '<span>The developer has disclosed that it will not collect or use your data. To learn more, see the developer’s '
  + '<a class="SYhWge" href="https://example.org/privacy">privacy policy</a>.</span></div>' + DECLARES + '</div></div></section>'
  + '<section><h2 class="p9xg1">Support</h2><p>Visit support hub</p></section>';

const SOME = '<section class="x"><div class="WtZlhc"><div class="DuMQA"><div class="R2wKF"><p class="S7w4Mb">Grammar &amp; Co has disclosed '
  + 'the following information regarding the collection and usage of your data. More detailed information can be found in the '
  + "developer's <a class=\"SYhWge\" href=\"https://example.org/p\">privacy policy</a>.</p>"
  + '<h3 class="dKzM9d">Grammar &amp; Co handles the following:</h3><div class="brHSS">'
  + `<div class="BeFehc"><span class="hFfzaf">${ICON}</span><span class="jnapE">Personally identifiable information</span></div>`
  + `<div class="BeFehc"><span class="hFfzaf">${ICON}</span><span class="jnapE">Website content</span></div></div>`
  + '<div class="qvYEAf"><div><span class="UTNHae"></span><span jsname="V67aGc" aria-hidden="true">See details</span>'
  + '<a href="./detail/x/privacy" aria-label="See details"></a></div></div></div></div>'
  + `<div class="FplY9c">${DECLARES}</div></div></section><section><h2>Support</h2></section>`;

test('a developer who collects nothing: its statement and declarations, no kinds of data', () => {
  assert.deepEqual(parsePrivacyPractices(`<html><p>Overview</p>${NONE}</html>`), {
    kind: 'none',
    statement: 'The developer has disclosed that it will not collect or use your data. To learn more, see the developer’s privacy policy.',
    handles: [],
    declares: [
      'Not being sold to third parties, outside of the approved use cases',
      "Not being used or transferred for purposes that are unrelated to the item's core functionality",
    ],
  });
});

test('a developer who collects some: the kinds of data, up to the See details button', () => {
  const practices = parsePrivacyPractices(`<html><span>Overview</span>${SOME}</html>`);
  assert.equal(practices?.kind, 'some');
  assert.equal(practices?.statement.startsWith('Grammar & Co has disclosed the following information'), true);
  assert.equal(practices?.statement.endsWith("developer's privacy policy."), true);
  assert.deepEqual(practices?.handles, ['Personally identifiable information', 'Website content']);
  assert.equal(practices?.declares.length, 2);
});

test('a page without the section, or with kinds of data that cannot be read, gives nothing', () => {
  assert.equal(parsePrivacyPractices('<html><title>Chrome Web Store</title><p>Discover extensions</p></html>'), null);
  const unreadable = SOME.replace(/<div class="brHSS">[\s\S]*?See details/, '<div>See details');
  assert.equal(parsePrivacyPractices(unreadable), null, 'not read as collecting nothing');
});

test('a developer who disclosed nothing', () => {
  const practices = parsePrivacyPractices('<section><p>The developer has not provided any information about the collection or usage of your data.</p></section>');
  assert.equal(practices?.kind, 'undisclosed');
  assert.deepEqual(practices?.handles, []);
});

test('what an update handles that the user did not agree to', () => {
  const now = parsePrivacyPractices(SOME)!;
  assert.deepEqual(newlyHandled({ handles: ['Website content'] }, now), ['Personally identifiable information']);
  assert.deepEqual(newlyHandled({ handles: ['Website content', 'Personally identifiable information', 'Location'] }, now), []);
  assert.deepEqual(newlyHandled(undefined, now), ['Personally identifiable information', 'Website content'], 'nothing agreed to: all of it');
  assert.deepEqual(newlyHandled(undefined, parsePrivacyPractices(NONE)!), [], 'collects nothing: nothing to agree to');
});
