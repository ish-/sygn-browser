/** Which extension icons are inverted for the title bar strip they sit on (src/main/iconInk.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inkIcon } from '../../src/main/iconInk.ts';

/** A bitmap as NativeImage.toBitmap gives it (BGRA, premultiplied) of [r, g, b, a] pixels. */
const bitmap = (...pixels: number[][]) =>
  Buffer.from(pixels.flatMap(([r, g, b, a]) => [b, g, r].map((c) => Math.round((c * a) / 255)).concat(a)));
const times = (n: number, pixel: number[]) => Array.from({ length: n }, () => pixel);

const BLACK = [0, 0, 0, 255];
const WHITE = [255, 255, 255, 255];
const CLEAR = [0, 0, 0, 0];

test('a black glyph turns white in light ink, its soft edges and clear parts kept', () => {
  assert.deepEqual(inkIcon(bitmap(BLACK, [0, 0, 0, 128], CLEAR), 'light'), bitmap(WHITE, [255, 255, 255, 128], CLEAR));
  assert.equal(inkIcon(bitmap(BLACK, CLEAR), 'dark'), null, 'on a light strip it shows as it is');
});

test('a white glyph turns black in dark ink', () => {
  assert.deepEqual(inkIcon(bitmap(WHITE, CLEAR), 'dark'), bitmap(BLACK, CLEAR));
  assert.equal(inkIcon(bitmap(WHITE, CLEAR), 'light'), null);
});

test('icons that show on both strips stay: coloured, dark with light parts, mid-grey, empty', () => {
  for (const ink of ['light', 'dark'] as const) {
    assert.equal(inkIcon(bitmap(...times(10, [20, 20, 120, 255])), ink), null, 'dark blue');
    assert.equal(inkIcon(bitmap(...times(8, BLACK), ...times(2, WHITE)), ink), null, 'a black tile with a white glyph');
    assert.equal(inkIcon(bitmap(...times(10, [128, 128, 128, 255])), ink), null, 'grey');
    assert.equal(inkIcon(bitmap(CLEAR), ink), null, 'nothing visible');
  }
});
