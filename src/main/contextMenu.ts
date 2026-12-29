import { BrowserWindow, Menu, MenuItem, WebContents, MenuItemConstructorOptions, clipboard, nativeImage, type NativeImage } from 'electron';
import { getExtensionContextMenuItems } from './extensions';
import { downloadAsked } from './downloads';
import { mediaItems } from './mediaMenu';
import { isTranslated, toggleTranslation } from './pageTranslate';
import { languageName } from '../shared/translateLanguages';

/*
 * Right-click menus. Editing only in a text field, Copy for a selection. A web page's (`page`
 * given) adds the link's items, an image's, a video's, an audio's or a canvas's (mediaMenu.ts),
 * Translate where none of these applies (translateItems) and the items of extensions. The
 * browser's own pages (the overlay) have only the editing; their lists show their own
 * (popupListMenu, `ui:context-menu`) and cancel this one. Neither has Reload (⌘R) or Inspect
 * Element (DevTools: ⌘⌥I).
 */

/** What a web page's menu does through its tab (TabManager). */
export interface PageMenuHandlers {
  /** Open in a background tab next to this one, with the notice that says so. */
  openInNewTab: (url: string) => void;
  openInNewTabAndSwitch: (url: string) => void;
  /** A notice in the tab's window (toast.ts). */
  notice: (text: string, detail?: string) => void;
  /** browser://settings with `search` in its search, in the tab's window (TabManager.showSettings). */
  showSettings: (search: string) => void;
}

interface ContextMenuHost {
  /** Open a URL as the one tab of a new window (main.ts: createWindowWithUrls); from a private window, a private one in its session. */
  openInNewWindow: (url: string, from: WebContents) => void;
  /** The default search engine, for Search … for Image. */
  searchEngine: () => { name: string; url: string };
  /** Translate Page's language: the setting `translateTarget`, the system's for '' (translateLanguages.ts). */
  translateTarget: () => string;
  /** Whether Translate has opened Settings at the language once (setting `translateLanguageShown`). */
  translateLanguageShown: () => boolean;
  setTranslateLanguageShown: () => void;
}

let host: ContextMenuHost | null = null;

export function setupContextMenu(h: ContextMenuHost) {
  host = h;
}

type Template = Array<MenuItemConstructorOptions | MenuItem>;

const isSeparator = (item: MenuItemConstructorOptions | MenuItem) => item.type === 'separator';

/** Without separators at either end or two in a row. */
function tidy(template: Template): Template {
  const out: Template = [];
  for (const item of template) {
    if (isSeparator(item) && (out.length === 0 || isSeparator(out[out.length - 1]))) continue;
    out.push(item);
  }
  while (out.length && isSeparator(out[out.length - 1])) out.pop();
  return out;
}

/** A text field's menu, Copy for a selection, nothing elsewhere. */
function editItems(params: Electron.ContextMenuParams): Template {
  const flags = params.editFlags;
  if (params.isEditable) {
    // No Undo / Redo: ⌘Z / ⌘⇧Z do it, as the Edit menu says.
    return [
      { role: 'cut', enabled: flags.canCut },
      { role: 'copy', enabled: flags.canCopy },
      { role: 'paste', enabled: flags.canPaste },
      { role: 'selectAll', enabled: flags.canSelectAll },
    ];
  }
  return params.selectionText ? [{ role: 'copy' }] : [];
}

/**
 * Translate Page where nothing else of the page is clicked (no link, media, text field or
 * selection), as Chrome has it: Translate to {language}, or Show Original on a translated tab.
 * The first time it opens Settings searched for "Translate" instead, the language in view, and
 * translates from the next time on; the hotkey and the palette translate at once (commands.ts).
 */
function translateItems(webContents: WebContents, params: Electron.ContextMenuParams, page: PageMenuHandlers): Template {
  const spot = !params.linkURL && params.mediaType === 'none' && !params.isEditable && !params.selectionText;
  // A page Translate Page translates: as the command checks it
  if (!host || !spot || !/^(https?|file):/i.test(webContents.getURL())) return [];
  const target = host.translateTarget();
  const translate = () => toggleTranslation(webContents, target, page.notice);
  if (isTranslated(webContents)) return [{ label: 'Show Original', click: translate }];
  const label = `Translate to ${languageName(target)}`;
  if (host.translateLanguageShown()) return [{ label, click: translate }];
  return [{
    label: `${label}…`,
    click: () => {
      host?.setTranslateLanguageShown();
      page.showSettings('Translate');
    },
  }];
}

export function registerContextMenu(webContents: WebContents, page?: PageMenuHandlers) {
  webContents.on('context-menu', (_event, params) => {
    if (!page) {
      const template = editItems(params);
      if (template.length) Menu.buildFromTemplate(template).popup();
      return;
    }

    const template: Template = [];

    // Link-specific items
    if (params.linkURL) {
      template.push(
        {
          label: 'Open Link in New Tab',
          click: () => page.openInNewTab(params.linkURL)
        },
        {
          label: 'Open Link in New Tab and Switch',
          click: () => page.openInNewTabAndSwitch(params.linkURL)
        },
        {
          label: 'Open Link in New Window',
          click: () => host?.openInNewWindow(params.linkURL, webContents)
        },
        {
          label: 'Copy Link Address',
          click: () => {
            // Electron 44+: clipboard.writeText returns a Promise
            clipboard.writeText(params.linkURL).catch((err) => console.error('[contextMenu] copy failed:', err));
          }
        },
        // Alt+click follows a link instead of saving it (src/preload/altClick.ts); saving is here.
        // Into the Downloads folder, or the save dialog, as the settings say (downloads.ts).
        ...(/^(https?|data):/i.test(params.linkURL)
          ? [{ label: 'Download Link', click: () => downloadAsked(webContents, params.linkURL) }]
          : []),
        { type: 'separator' }
      );
    }

    // An image, a video, an audio or a canvas, a link's too, as Chrome lists them
    template.push(...mediaItems(webContents, params, {
      ...page,
      searchEngine: () => host?.searchEngine() ?? { name: '', url: '' },
    }), { type: 'separator' });

    template.push(...editItems(params), { type: 'separator' });

    template.push(...translateItems(webContents, params, page), { type: 'separator' });

    // chrome.contextMenus items registered by extensions
    template.push(...getExtensionContextMenuItems(webContents, params));

    const items = tidy(template);
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
}

/** One item of a list's own menu, from the page (browserAPI.showContextMenu). */
interface ListMenuItem {
  id?: unknown;
  label?: unknown;
  enabled?: unknown;
  /** Shown only: the list handles its keys itself */
  accelerator?: unknown;
  type?: unknown;
  /** A check mark before it */
  checked?: unknown;
  /** `#rrggbb`: a round swatch of that colour before the label (a space's colour) */
  color?: unknown;
  /** Items of a submenu, one level deep */
  submenu?: unknown;
}

/** Swatches by colour, made once. */
const swatches = new Map<string, NativeImage>();

/** A filled circle of `hex` (#rrggbb), 12 px, drawn at 2x: a menu item's icon. */
function swatch(hex: string): NativeImage {
  const made = swatches.get(hex);
  if (made) return made;
  const scale = 2;
  const px = 12 * scale;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  // BGRA, alpha premultiplied, as createFromBitmap takes it (Skia's N32 on desktop platforms)
  const pixels = Buffer.alloc(px * px * 4);
  const centre = px / 2;
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      // Coverage of the pixel by a circle of radius centre - 0.5, about: an edge half a pixel soft
      const a = Math.max(0, Math.min(1, centre - Math.hypot(x + 0.5 - centre, y + 0.5 - centre)));
      const at = (y * px + x) * 4;
      pixels[at] = Math.round(b * a);
      pixels[at + 1] = Math.round(g * a);
      pixels[at + 2] = Math.round(r * a);
      pixels[at + 3] = Math.round(255 * a);
    }
  }
  const image = nativeImage.createFromBitmap(pixels, { width: px, height: px, scaleFactor: scale });
  swatches.set(hex, image);
  return image;
}

/** A list's own menu at the pointer; resolves with the chosen item's id, or null. */
export function popupListMenu(webContents: WebContents, items: unknown): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(webContents);
  if (!window || !Array.isArray(items)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const build = (list: ListMenuItem[], depth: number): MenuItemConstructorOptions[] => list.slice(0, 40).map((raw): MenuItemConstructorOptions => {
      if (raw?.type === 'separator') return { type: 'separator' };
      const id = String(raw?.id ?? '');
      const label = String(raw?.label ?? id);
      if (depth === 0 && Array.isArray(raw?.submenu)) return { label, submenu: tidy(build(raw.submenu, 1)) as MenuItemConstructorOptions[] };
      const color = typeof raw?.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : undefined;
      return {
        label,
        enabled: raw?.enabled !== false,
        ...(typeof raw?.checked === 'boolean' ? { type: 'checkbox' as const, checked: raw.checked } : {}),
        icon: color ? swatch(color) : undefined,
        accelerator: typeof raw?.accelerator === 'string' ? raw.accelerator : undefined,
        registerAccelerator: false,
        click: () => resolve(id),
      };
    });
    const template: Template = build(items, 0);
    // Closed without a choice. The null waits a moment in case the click is reported after the
    // close (the order on each platform is not verified).
    Menu.buildFromTemplate(tidy(template)).popup({ window, callback: () => setTimeout(() => resolve(null), 100) });
  });
}
