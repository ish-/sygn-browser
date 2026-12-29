import { createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { RotateCcw, X } from 'lucide-solid';
import type { ExtensionDetails, ExtensionShortcutResult } from '../../../preload/preload-ui';
import { isMac, keysText } from '@/renderer/components/Hotkeys/hotkeyGroups';

/**
 * Details → Shortcuts on browser://extensions: each command of the extension with its keys. While
 * the extension is on, a click on the keys records new ones (src/main/keyBindings.ts holds them back
 * from the page and the menu meanwhile), × takes them away and ↺ gives back the suggested ones.
 * Keys of Sygn's menu and the overlays are refused; another extension's command loses them
 * (src/main/extensionCommands.ts).
 */

type Shortcut = ExtensionDetails['shortcuts'][number];

/** Below a row: what setting its keys did, or why it did not. */
interface Note {
  name: string;
  text: string;
  error?: boolean;
}

export function ExtensionShortcuts(props: { ext: ExtensionDetails }) {
  const api = window.browserAPI;
  const [recording, setRecording] = createSignal<string | null>(null);
  const [note, setNote] = createSignal<Note | null>(null);

  function report(name: string, keys: string, result: ExtensionShortcutResult) {
    const text = keysText(keys);
    if (result.ok) {
      setNote(result.tookFrom ? { name, text: `${text} was ${result.tookFrom}'s, which has no shortcut now` } : null);
    } else if (result.error === 'reserved') {
      setNote({ name, error: true, text: `${text} is ${result.owner} in Sygn` });
    } else if (result.error === 'modifier') {
      setNote({ name, error: true, text: `${text}: hold ${isMac ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'} with the key, or use an F key` });
    } else {
      setNote({ name, error: true, text: `${text || 'These keys'} cannot be a shortcut` });
    }
  }

  async function record(name: string) {
    if (!api?.keyBindingRecord) return;
    setNote(null);
    setRecording(name);
    const keys = await api.keyBindingRecord();
    // Another row started recording, or this one was cancelled
    if (recording() !== name) return;
    setRecording(null);
    if (!keys) return;
    report(name, keys, await api.extensionsSetShortcut(props.ext.id, name, keys));
  }

  function cancel() {
    if (!recording()) return;
    setRecording(null);
    api?.keyBindingRecordCancel?.();
  }

  async function remove(name: string) {
    cancel();
    setNote(null);
    await api.extensionsSetShortcut(props.ext.id, name, null);
  }

  async function reset(name: string) {
    cancel();
    setNote(null);
    await api.extensionsResetShortcut(props.ext.id, name);
  }

  onMount(() => window.addEventListener('blur', cancel));
  onCleanup(() => {
    window.removeEventListener('blur', cancel);
    cancel();
  });

  /** The keys as they show when not recording: its own, or the ones it lost, struck through. */
  const Keys = (s: Shortcut) => (
    <Show
      when={s.shortcut}
      fallback={
        <Show when={s.takenBy && s.wanted} fallback={<span class="ExtensionsPage__kbd --none">{props.ext.enabled ? 'Add' : '—'}</span>}>
          <span class="ExtensionsPage__kbd --taken" title={`Already used by ${s.takenBy}`}>
            {s.wanted}
          </span>
        </Show>
      }
    >
      <span class="ExtensionsPage__kbd">{s.shortcut}</span>
    </Show>
  );

  return (
    <For each={props.ext.shortcuts}>
      {(s) => (
        <div class="ExtensionsPage__shortcut-item">
          <div class="ExtensionsPage__shortcut">
            <Show when={props.ext.enabled} fallback={Keys(s)}>
              <button
                class={`ExtensionsPage__keys${recording() === s.name ? ' --recording' : ''}`}
                data-command={s.name}
                title={recording() === s.name ? 'Press the new keys, or Esc' : 'Change the shortcut'}
                onClick={() => (recording() === s.name ? cancel() : void record(s.name))}
              >
                <Show when={recording() !== s.name} fallback={<span class="ExtensionsPage__kbd --recording">Press keys…</span>}>
                  {Keys(s)}
                </Show>
              </button>
            </Show>
            <span>{s.description}</span>
            <Show when={s.takenBy}>
              <span class="ExtensionsPage__none">taken by {s.takenBy}</span>
            </Show>
            <Show when={props.ext.enabled}>
              <Show when={s.custom}>
                <button
                  class="ExtensionsPage__icon-btn"
                  title={s.suggested ? `Back to the suggested keys, ${s.suggested}` : 'Back to none, as the extension suggests'}
                  onClick={() => void reset(s.name)}
                >
                  <RotateCcw size={12} />
                </button>
              </Show>
              <Show when={s.shortcut && recording() !== s.name}>
                <button class="ExtensionsPage__icon-btn" title="Remove the shortcut" onClick={() => void remove(s.name)}>
                  <X size={12} />
                </button>
              </Show>
            </Show>
          </div>
          <Show when={note()?.name === s.name}>
            <div class={`ExtensionsPage__shortcut-note${note()!.error ? ' --error' : ''}`}>{note()!.text}</div>
          </Show>
        </div>
      )}
    </For>
  );
}
