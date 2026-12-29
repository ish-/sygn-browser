/** What window.open's third argument asks for (src/main/popupFeatures.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksForPopupWindow, parsePopupFeatures } from '../../src/main/popupFeatures.ts';

test('the size and the place, by either name, apart by commas or spaces', () => {
  assert.deepEqual(parsePopupFeatures('width=400,height=300,left=10,top=-20'), { width: 400, height: 300, left: 10, top: -20 });
  assert.deepEqual(parsePopupFeatures('innerWidth=400 innerHeight = 300, screenX=0, screenY=5'), { width: 400, height: 300, left: 0, top: 5 });
  assert.deepEqual(parsePopupFeatures('WIDTH=400px,height=300.7'), { width: 400, height: 300 });
});

test('other features, no numbers and sizes of nothing are left out', () => {
  assert.deepEqual(parsePopupFeatures('popup,toolbar=no,resizable=yes,width=,height=auto'), {});
  assert.deepEqual(parsePopupFeatures('width=0,height=-5'), {});
  assert.deepEqual(parsePopupFeatures(''), {});
});

test('a popup is what Chromium opens as a new window for its features, not a Shift+click', () => {
  assert.equal(asksForPopupWindow('new-window', 'width=400'), true);
  assert.equal(asksForPopupWindow('new-window', ''), false);
  assert.equal(asksForPopupWindow('foreground-tab', 'noopener'), false);
  assert.equal(asksForPopupWindow('background-tab', 'width=400'), false);
});
