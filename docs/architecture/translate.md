# Translate Page

Translate Page / Show Original (`page.translate`, ⌘⇧Y on macOS, Ctrl+Shift+Y elsewhere, rebindable) puts the page's text in another language in place, as Chrome's translation does, and on the second run puts the original back. Electron has no translator of its own: Chrome's lives in the `//chrome` layer, and the built-in `Translator` / `LanguageDetector` APIs exist in Electron 45's pages but do not work (measured: `Translator.availability()` never settles, `LanguageDetector.availability()` answers `"unavailable"`). So Sygn sends the text to Google Translate itself.

Files: `src/main/pageTranslate.ts` (the command's side: requests, the tab's mode, notices), `src/main/translateEngine.ts` (the engine in the page), `src/main/googleTranslate.ts` (the request and the answer, pure), `src/shared/translateLanguages.ts` (target languages, pure).

## The translator

`googleTranslate.ts` uses the endpoint of Google's own web widgets, `https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=<lang>&format=html`, which needs no key. It is not a documented API: Google may refuse it or change it at any time, so every answer is checked and a refusal is told as one. Measured by hand (December 2026):

- a POST with one `q` per segment answers `[[translation, detected language], …]` in the same order; 40 segments, ~22 000 characters, in 1.4 s;
- tags with attributes come back, moved where the translation puts their words: `<span i=0>red</span> car is <span i=1>fast</span>.` → `<span i=0>Красная</span> машина <span i=1>быстрая</span> .`; nested, empty and `<br i=N>` too; the content of `class=notranslate` stays as it was;
- a space appears between a closing tag and the period or comma after it (above): `tidyTranslation` takes it out, but not before `:;!?`, where French puts one;
- a GET was once answered with Google's "unusual traffic" page and once not; POST was always answered. Heavy use may meet the same page: not tested.

The requests go from an in-memory session of their own (`session.fromPartition('sygn-translate')`): no cookies, no extensions, nothing in the history. The page's text leaves the machine only when the command runs, or when a page opens in a tab that is translating (below).

## The engine in the page

Built like find in page's and Go to Heading's ([overlay.md](overlay.md)): serialized, run in isolated world `1722`, invisible to the page. Unlike them it changes the page, which [CONCEPT.md](../CONCEPT.md) otherwise avoids.

- **Runs.** The text goes to the translator by runs: the text nodes and inline elements between two blocks (computed `display`; flex and grid items count as blocks, as the browser blockifies them), so a sentence goes whole. Its inline elements go as `<span i=N>`; what is not translated, but keeps its place in the sentence, as `<span i=N class=notranslate>` with its text as context: `code`, `kbd`, `samp`, `var`, images, SVG, form fields, `translate="no"` (inherited, through `HTMLElement.translate`), `.notranslate`, editable text. `pre`, and blocks of the same, are left out whole. Text without a letter (numbers, ©) is not sent. The `<title>` is a run too, so the tab's title is translated.
- **Writing.** The translation is parsed in an inert `DOMParser` document, never put into the page; only its text and its `i` go in. Each slot between the same two elements gets its text, written into the page's own text nodes, and no node moves. Only when the translation changed the order of the elements are the run's nodes moved within their parent. Text nodes and elements keep their identity, so frameworks that hold them keep working (React: tested on react.dev, below); Chrome wraps the text in `<font>` instead. A run whose answer lost or doubled a tag is translated again node by node, the spaces at its ends kept.
- **Order.** Runs on screen go first, then those nearest to it, hidden ones last. The first batch is up to 3 000 characters, the next ones 10 000 (at most 128 runs), up to three requests at once.
- **Later text.** A MutationObserver (open shadow roots included) sees text the page adds and a text node the page rewrites; after 300 ms of quiet, or 1 s at most, their runs are translated in turn. The main side waits for that with a call the engine settles (`wait()`); a navigation or a closed tab rejects it (measured), which ends that document's run. A text node the page rewrites more than three times is left as the page writes it.
- **Restore.** Every text node written keeps its value from before (a value the page writes later replaces it), nodes the engine made are removed, and reordered parents get their order back: the page's `body.innerHTML` is the same as before translation (tested).

## The tab's mode

Translation is a mode of the tab (`translations` in `pageTranslate.ts`): the pages it goes to next are translated too, from `dom-ready` of each new document (`did-navigate`), until the command runs again. A single-page app's navigation keeps the document, and the observer translates what it shows. The first batch of each page decides: when most of it (by characters) is in the target language, the page is left as it is, and the command says `This page is already in <language>` and ends the mode. Otherwise the command says `Translated from <language>`; pages translated by the mode say nothing.

If the first request fails, the mode ends and the notice says why: `Google Translate refused the request` (429, 403, 503 or its traffic page), `Could not reach Google Translate`, or an answer Sygn cannot read; the command then tries again from the start. A failure later leaves the part already translated, and says so.

Not for `browser://`, extension, `data:` or `about:` pages (`This page cannot be translated`). The mode is not kept over a tab's sleep, a restart, or a move to another window (the notices of a moved tab's mode go to its first window; not tested).

## The page's menu

A right-click where nothing else of the page is clicked (no link, image, video, audio, canvas, text field or selection) on an http(s) or `file:` page shows Translate, as Chrome does (`translateItems` in `src/main/contextMenu.ts`): `Translate to <language>`, or `Show Original` on a tab in the mode, the same as the command. Before it the menu showed nothing there unless an extension had an item for it.

The first time, `Translate to <language>…` opens browser://settings searched for "Translate" (`browser://settings?search=Translate`, `src/shared/settingsPage.ts`), the language row on top, instead of translating, and sets the hidden setting `translateLanguageShown`; from then on the item translates. The hotkey and the palette translate at once, also the first time. Resetting the settings resets `translateLanguageShown` with the rest. A new Settings tab goes right after the page, so back returns there; an open Settings tab is the one shown, its search replaced (`TabManager.openInternalPage`).

## The language

browser://settings → General → Translate pages to (`translateTarget`): one of Google's languages (`TRANSLATE_LANGUAGES`, named with `Intl.DisplayNames`), or `''`, the default, for the first of `app.getPreferredSystemLanguages()` that Google has, English when none is. The Settings page names the system language from the overlay's `navigator.languages`, which may differ from main's list (not compared). Locales map to Google's codes in `translateCodeOf` (`zh-Hant-TW` → `zh-TW`, `pt-PT`, `nb` → `no`; Google's old `iw`, `jw`, `tl` for a detected language count as `he`, `jv`, `fil`).

## Tested

`tests/unit/translate.test.ts`: the language codes and names, the request, the answer's shapes, refusals and network errors, `tidyTranslation`. `tests/e2e/translate.test.ts`, against a translator of the test's own on the test server (`SYGN_TRANSLATE_URL`, honoured only with `SYGN_E2E=1`): text nodes, a link and code keep their identity and place; `.notranslate`, `translate="no"` and `pre` stay; the title is translated; elements moved by the translation and back; a run with lost tags node by node; the original restored to the same `innerHTML`; text added later and a rewritten heading; the mode on the next page and off after the second run; a page in the target language; a refused request, then a second try; a `browser://` page; the page's menu on an empty spot (Settings searched for Translate the first time, after the page; then Translate and Show Original; none on a link or a selection); an open Settings tab given the search, and still the one Settings tab. Seen once by hand (a screenshot): Settings searched for Translate shows the language row and the hotkey. Not tested: the dev server's Settings (`npm run dev` loads it by URL, the tests the built file); the menu in an iframe (it translates the main frame).

Measured once by hand with Google (December 2026, Russian, a fresh profile): an English Wikipedia article, 40 000 characters in 7 requests, the screen translated in ~150 ms; react.dev, where a link in the sidebar (client-side navigation) showed its page translated, with no error in the page's console; an MDN page with `code` left as it was. Not tested: iframes (not translated), closed shadow roots (not translated), attributes such as `title`, `alt` and `placeholder` (not translated), `<select>` options (not translated), right-to-left targets, pages whose text is in `white-space: pre-wrap` (the trimmed whitespace may show), Google's limits on how much one machine may send.
