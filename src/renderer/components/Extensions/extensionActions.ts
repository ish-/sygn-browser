import type { BrowserActionState, ExtensionActionState } from '@/preload/preload-ui';

/** browserAction APIs take a session partition; '_self' is the overlay's own (default) session. */
export const PARTITION = '_self';

let windowPartition: Promise<string | null> | undefined;

/**
 * The partition whose extensions act in this overlay's window: '_self' for a window of the profile,
 * a private window's session on disk with its own copies (src/main/privateExtensions.ts), or null
 * for a private window in memory, which runs none. Asked once: a window's never changes.
 */
export function actionsPartition(): Promise<string | null> {
  windowPartition ??= window.browserAPI?.extensionsPartition().catch(() => PARTITION) ?? Promise.resolve(PARTITION);
  return windowPartition;
}

/** Per-tab action values (title, badge, popup) override the extension-wide ones. */
export function actionValue<K extends 'title' | 'popup' | 'text' | 'color' | 'iconModified'>(
  state: BrowserActionState,
  action: ExtensionActionState | undefined,
  key: K,
) {
  if (!action) return undefined;
  const tabId = state.activeTabId;
  const perTab = tabId !== undefined ? action.tabs?.[tabId]?.[key] : undefined;
  return perTab ?? action[key];
}

/**
 * Do what clicking an extension's toolbar button does: open its popup, as a window
 * below `anchor` (the overlay panel's top-left corner, in overlay coordinates), or
 * send the click to chrome.action.onClicked and close the overlay.
 */
export function runExtensionAction(extensionId: string, state: BrowserActionState, anchor: { x: number; y: number }) {
  const popup = actionValue(state, state.actions.find((a) => a.id === extensionId), 'popup');
  if (popup) {
    const anchorRect = { x: anchor.x, y: anchor.y - 5, width: 0, height: 0 };
    window.browserAPI?.extensionsOpenPopup(extensionId, popup, anchorRect, 'bottom right');
    return;
  }
  // Through main: a restricted extension first gets the page's site (src/main/extensionMenu.ts)
  window.browserAPI?.extensionsClick(extensionId);
  window.browserAPI?.hideUi();
}
