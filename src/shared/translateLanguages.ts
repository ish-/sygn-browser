/**
 * Languages Translate Page can translate into (src/main/pageTranslate.ts), as Google Translate's
 * codes: the Settings page lists them, and main turns the system language into one of them.
 * Imported by the main process and the renderer alike.
 */

/** Google Translate's target codes, by English name. All accepted by the endpoint (checked by hand, December 2026, for he, jv, fil, no, zh-CN, zh-TW, pt-PT). */
export const TRANSLATE_LANGUAGES = [
  'af', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'bs', 'bg', 'ca', 'ceb', 'zh-CN', 'zh-TW',
  'co', 'hr', 'cs', 'da', 'nl', 'en', 'eo', 'et', 'fil', 'fi', 'fr', 'fy', 'gl', 'ka', 'de', 'el',
  'gu', 'ht', 'ha', 'haw', 'he', 'hi', 'hmn', 'hu', 'is', 'ig', 'id', 'ga', 'it', 'ja', 'jv', 'kn',
  'kk', 'km', 'rw', 'ko', 'ku', 'ky', 'lo', 'la', 'lv', 'lt', 'lb', 'mk', 'mg', 'ms', 'ml', 'mt',
  'mi', 'mr', 'mn', 'my', 'ne', 'no', 'ny', 'or', 'ps', 'fa', 'pl', 'pt', 'pt-PT', 'pa', 'ro', 'ru',
  'sm', 'gd', 'sr', 'st', 'sn', 'sd', 'si', 'sk', 'sl', 'so', 'es', 'su', 'sw', 'sv', 'tg', 'ta',
  'tt', 'te', 'th', 'tr', 'tk', 'uk', 'ur', 'ug', 'uz', 'vi', 'cy', 'xh', 'yi', 'yo', 'zu',
] as const;

const KNOWN = new Set<string>(TRANSLATE_LANGUAGES);

/** Google's older codes, which it still sends for a detected language, and the BCP 47 ones. */
const LEGACY: Record<string, string> = { iw: 'he', jw: 'jv', tl: 'fil', nb: 'no', nn: 'no', in: 'id' };

/**
 * One of TRANSLATE_LANGUAGES for a locale such as `ru-RU`, `zh-Hant-TW` or `pt-PT`, or null when
 * Google has none for it.
 */
export function translateCodeOf(locale: string): string | null {
  const parts = locale.trim().replace(/_/g, '-').split('-');
  const lang = (LEGACY[parts[0].toLowerCase()] ?? parts[0].toLowerCase());
  const rest = parts.slice(1).map((p) => p.toLowerCase());
  if (lang === 'zh') {
    const traditional = rest.includes('hant') || rest.includes('tw') || rest.includes('hk') || rest.includes('mo');
    return traditional ? 'zh-TW' : 'zh-CN';
  }
  if (lang === 'pt') return rest.includes('pt') ? 'pt-PT' : 'pt';
  return KNOWN.has(lang) ? lang : null;
}

/**
 * The language to translate into: the setting (a code of TRANSLATE_LANGUAGES) or, when it is
 * empty, the first of the system's languages that Google has; English when none is.
 */
export function translateTarget(setting: unknown, systemLocales: readonly string[]): string {
  if (typeof setting === 'string' && KNOWN.has(setting)) return setting;
  for (const locale of systemLocales) {
    const code = translateCodeOf(locale);
    if (code) return code;
  }
  return 'en';
}

/** Whether a detected source language is the target: `en` and `en`, `iw` and `he`; Chinese scripts differ. */
export function sameLanguage(detected: string, target: string): boolean {
  const a = translateCodeOf(detected);
  return a !== null && a === translateCodeOf(target);
}

/** A language's name in `locale`: "Russian", "Chinese (Traditional)". The code itself when Intl has no name for it. */
export function languageName(code: string, locale = 'en'): string {
  const known = translateCodeOf(code) ?? code;
  const bcp = known === 'zh-CN' ? 'zh-Hans' : known === 'zh-TW' ? 'zh-Hant' : known;
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(bcp) ?? code;
  } catch {
    return code;
  }
}
