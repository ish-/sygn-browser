/**
 * An extension's one-tone icon in the ink of the title bar strip it sits on: AuRo's black glyph
 * is invisible on a dark strip, a white one on a light strip. Such an icon is inverted there.
 * Icons with colours, or with both light and dark parts, can be read on either and stay as they are.
 */

/** The strip's text and icons: light on a dark strip, dark on a light one (applyColor in titleBarPage.ts). */
export type Ink = 'light' | 'dark';

/** The largest difference between a grey pixel's channels, of 255. */
const GREY_SPREAD = 24;
/** Up to a third of white is dark, from two thirds light; an icon in the greys between shows on both. */
const DARK_MAX = 85;
const LIGHT_MIN = 170;
/** The share of the icon, by opacity, that has to be grey and of the tone. */
const SHARE = 0.95;

/** `bitmap` (NativeImage.toBitmap: BGRA, premultiplied) inverted if it is one tone, the opposite of `ink`; else null. */
export function inkIcon(bitmap: Buffer, ink: Ink): Buffer | null {
  let visible = 0;
  let opposite = 0;
  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const a = bitmap[i + 3];
    if (!a) continue;
    visible += a;
    const b = (bitmap[i] * 255) / a;
    const g = (bitmap[i + 1] * 255) / a;
    const r = (bitmap[i + 2] * 255) / a;
    if (Math.max(r, g, b) - Math.min(r, g, b) > GREY_SPREAD) continue;
    if (ink === 'light' ? g <= DARK_MAX : g >= LIGHT_MIN) opposite += a;
  }
  if (!visible || opposite < visible * SHARE) return null;
  const inverted = Buffer.from(bitmap);
  for (let i = 0; i + 3 < inverted.length; i += 4) {
    const a = inverted[i + 3];
    for (let c = i; c < i + 3; c++) inverted[c] = Math.max(0, a - inverted[c]);
  }
  return inverted;
}
