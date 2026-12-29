/**
 * What a page asks of a popup in window.open's third argument. Pure, for the unit tests; the
 * window itself is pagePopups.ts's.
 */

/** The page's size and the window's place on the screen, as far as the page gave them. */
export interface PopupFeatures {
  width?: number;
  height?: number;
  left?: number;
  top?: number;
}

const NAMES: Record<string, keyof PopupFeatures> = {
  width: 'width', innerwidth: 'width',
  height: 'height', innerheight: 'height',
  left: 'left', screenx: 'left',
  top: 'top', screeny: 'top',
};

/** `width=400,height=300,left=10`: other features are ignored, and so is a size of 0 or less. */
export function parsePopupFeatures(features: string): PopupFeatures {
  const result: PopupFeatures = {};
  // As HTML reads it: names, "=" and values, apart by commas or white space.
  for (const [, name, value] of features.matchAll(/([^\s,=]+)\s*=\s*([^\s,=]*)/g)) {
    const key = NAMES[name.toLowerCase()];
    const n = parseInt(value, 10);
    if (!key || !Number.isFinite(n)) continue;
    if ((key === 'width' || key === 'height') && n <= 0) continue;
    result[key] = n;
  }
  return result;
}

/**
 * Whether window.open asked for a popup rather than a tab. Chromium decides (`new-window`: a size,
 * `popup`, `toolbar=no` …); a Shift+click on a link is `new-window` too, but has no features.
 */
export function asksForPopupWindow(disposition: string, features: string): boolean {
  return disposition === 'new-window' && features.trim() !== '';
}
