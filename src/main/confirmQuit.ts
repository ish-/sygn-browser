import { app, BrowserWindow, dialog, MenuItemConstructorOptions } from 'electron';

/**
 * ⌘Q, a key away from ⌘W, asks before it quits (setting `confirmQuit`, on by default).
 *
 * The question belongs to our menu item, not to 'before-quit': that event also comes when macOS
 * logs out or shuts down, which a question would hold up, and its other listeners (downloads.ts,
 * tabCrash.ts) take it as the quit itself. The Dock's Quit, picked on purpose, does not ask either.
 * An item with the role 'quit' never runs its `click`, so the item has no role.
 */

/** The menu item's id: without a role, extensionCommands.ts knows by it whose ⌘Q is. */
export const QUIT_MENU_ID = 'quit';

/** The question is on screen: ⌘Q again asks no second one. */
let asking = false;

async function confirmed(): Promise<boolean> {
  const focused = BrowserWindow.getFocusedWindow();
  // An extension popup closes when it loses the focus: the sheet goes on the window it belongs to.
  const win = focused?.getParentWindow() ?? focused;
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    message: `Quit ${app.name}?`,
    buttons: ['Quit', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return response === 0;
}

/** Quit for the application menu, named and keyed as Electron's role. `shouldAsk` is read on each click. */
export function quitMenuItem(shouldAsk: () => boolean): MenuItemConstructorOptions {
  return {
    id: QUIT_MENU_ID,
    label: process.platform === 'darwin' ? `Quit ${app.name}` : process.platform === 'win32' ? 'Exit' : 'Quit',
    accelerator: process.platform === 'win32' ? undefined : 'CmdOrCtrl+Q',
    click: async () => {
      if (asking) return;
      if (shouldAsk()) {
        asking = true;
        try {
          if (!(await confirmed())) return;
        } finally {
          asking = false;
        }
      }
      app.quit();
    },
  };
}
