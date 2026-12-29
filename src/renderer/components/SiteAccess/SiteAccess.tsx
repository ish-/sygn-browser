import { createSignal, For, Show } from 'solid-js';
import { X } from 'lucide-solid';
import type { ExtensionDetails } from '@/preload/preload-ui';
import './SiteAccess.css';

/*
 * An extension's site access on browser://extensions, as its menu in the title bar sets it
 * ("This Can Read and Change Site Data", src/main/extensionMenu.ts): Chrome's three choices and
 * Ask (a prompt when a page it wants opens, src/main/extensionAsk.ts), the sites allowed, those
 * allowed for a day, those a click gave it until quit, what it asks for. Rows of the card's Details
 * list (<dt>/<dd>). Main side: src/main/extensionSiteAccess.ts.
 */

type SiteAccessDetails = NonNullable<ExtensionDetails['siteAccess']>;

/** "14:05" today, "tomorrow 14:05" after: when a day grant ends. */
export function untilText(until: number): string {
  const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return new Date(until).toDateString() === new Date().toDateString() ? time : `tomorrow ${time}`;
}

/** One line for the card, always shown: where it may read and change pages now. */
export function siteAccessSummary(access: SiteAccessDetails | null): string {
  if (!access) return '';
  const untilQuit = access.untilQuit.length ? ` · until quit: ${access.untilQuit.join(', ')}` : '';
  const sites = [...access.allowed, ...access.forADay.map((d) => `${d.rule} (until ${untilText(d.until)})`)];
  switch (access.mode) {
    case 'all':
      return access.asksForAll ? 'Reads and changes all sites' : 'Reads and changes the sites it asks for';
    case 'specific':
      return `Reads and changes ${sites.join(', ')}; elsewhere when you click it${untilQuit}`;
    case 'ask':
      return `${sites.length ? `Reads and changes ${sites.join(', ')}; ` : ''}asks when you open a site it wants${untilQuit}`;
    case 'click':
      return `Reads and changes sites when you click it${untilQuit}`;
  }
}

const MODES = [
  { mode: 'click', label: 'When you click it' },
  { mode: 'ask', label: 'Ask when I open a site it wants' },
  { mode: 'specific', label: 'On specific sites' },
  { mode: 'all', label: 'On all sites' },
] as const;

/** What it asks for, shorter: patterns of any host read as "All sites". */
function asksList(patterns: string[]): string[] {
  const anyHost = (p: string) => p === '<all_urls>' || /^[^:]+:\/\/\*(:[^/]*)?\//.test(p);
  return patterns.some(anyHost) ? ['All sites', ...patterns.filter((p) => !anyHost(p))] : patterns;
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export function SiteAccess(props: { ext: ExtensionDetails; access: SiteAccessDetails; onList: (list: ExtensionDetails[]) => void }) {
  const a = () => props.access;
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [input, setInput] = createSignal('');
  /** On specific sites picked with none yet: the field to add one, before anything changes. */
  const [picking, setPicking] = createSignal(false);
  let inputRef: HTMLInputElement | undefined;

  const shownMode = () => (picking() ? 'specific' : a().mode);

  async function run(action: () => Promise<ExtensionDetails[]>): Promise<boolean> {
    if (busy()) return false;
    setBusy(true);
    setError('');
    try {
      props.onList(await action());
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const choose = (mode: (typeof MODES)[number]['mode']) => {
    // From Ask with sites: they stay, Ask goes. With none: the field to add one.
    if (mode === 'specific' && !(a().mode === 'ask' && (a().allowed.length > 0 || a().forADay.length > 0))) {
      setPicking(true);
      queueMicrotask(() => inputRef?.focus());
      return;
    }
    setPicking(false);
    if (mode !== a().mode) void run(() => window.browserAPI.extensionsSetSiteAccess(props.ext.id, mode));
  };

  const add = async () => {
    const site = input().trim();
    if (!site) return inputRef?.focus();
    if (await run(() => window.browserAPI.extensionsAddSite(props.ext.id, site))) {
      setInput('');
      setPicking(false);
    }
  };

  const remove = (rule: string, kind: 'site' | 'day' | 'quit') => void run(() => window.browserAPI.extensionsRemoveSite(props.ext.id, rule, kind));

  return (
    <>
      <dt>Site access</dt>
      <dd class="--stack">
        <div
          class={`SiteAccess__modes${busy() ? ' --busy' : ''}`}
          role="radiogroup"
          title="A change restarts the extension: pages open meanwhile lose its scripts until they load again"
        >
          <For each={MODES}>
            {(m) => (
              <label class="SiteAccess__mode">
                <input
                  type="radio"
                  name={`site-access-${props.ext.id}`}
                  checked={shownMode() === m.mode}
                  disabled={busy()}
                  onChange={() => choose(m.mode)}
                />
                {m.label}
              </label>
            )}
          </For>
        </div>
        <Show when={a().byDefault && a().mode === 'click'}>
          <span class="SiteAccess__note">The default for an extension that asks for every site</span>
        </Show>
        <span class="SiteAccess__note">Also in its menu: a right click on its icon in the title bar or on its row in the Extensions list</span>
      </dd>

      <dt>Asks for</dt>
      <dd>
        <div class="SiteAccess__chips">
          <For each={asksList(a().asks)}>{(p) => <span class="SiteAccess__chip">{p}</span>}</For>
        </div>
      </dd>

      <Show when={shownMode() !== 'all'}>
        <dt>Allowed sites</dt>
        <dd class="--stack">
          <div class="SiteAccess__chips">
            <For
              each={a().allowed}
              fallback={<span class="SiteAccess__note">{shownMode() === 'ask' ? 'None yet: Always in the prompt adds one' : 'None: only when you click it'}</span>}
            >
              {(rule) => (
                <span class="SiteAccess__chip --removable">
                  {rule}
                  <button class="SiteAccess__remove" title={`Take away ${rule}`} disabled={busy()} onClick={() => remove(rule, 'site')}>
                    <X size={11} />
                  </button>
                </span>
              )}
            </For>
          </div>
          <form
            class="SiteAccess__add"
            onSubmit={(ev) => {
              ev.preventDefault();
              void add();
            }}
          >
            <input
              ref={inputRef}
              class="SiteAccess__input"
              placeholder="example.com or *.example.com"
              value={input()}
              disabled={busy()}
              onInput={(ev) => {
                setInput(ev.currentTarget.value);
                setError('');
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') {
                  setInput('');
                  setPicking(false);
                }
              }}
            />
            <button class="SiteAccess__btn" type="submit" disabled={busy()}>
              Add
            </button>
          </form>
          <span class="SiteAccess__note">
            {a().asksForAll ? 'Any site: ' : 'A site it asks for: '}
            example.com with its www., *.example.com with every subdomain. Sites, not regular expressions: Chromium
            restricts extensions with match patterns
          </span>
          <Show when={error()}>
            <span class="SiteAccess__error">{error()}</span>
          </Show>
        </dd>
      </Show>

      <Show when={a().forADay.length > 0}>
        <dt>For a day</dt>
        <dd>
          <div class="SiteAccess__chips">
            <For each={a().forADay}>
              {(day) => (
                <span class="SiteAccess__chip --removable" title="Allowed for a day, from its menu or the prompt">
                  {day.rule}
                  <span class="SiteAccess__until">until {untilText(day.until)}</span>
                  <button class="SiteAccess__remove" title={`Take away ${day.rule}`} disabled={busy()} onClick={() => remove(day.rule, 'day')}>
                    <X size={11} />
                  </button>
                </span>
              )}
            </For>
          </div>
        </dd>
      </Show>

      <Show when={a().untilQuit.length > 0}>
        <dt>Until quit</dt>
        <dd>
          <div class="SiteAccess__chips">
            <For each={a().untilQuit}>
              {(rule) => (
                <span class="SiteAccess__chip --removable" title="Given by a click on the extension">
                  {rule}
                  <button class="SiteAccess__remove" title={`Take away ${rule}`} disabled={busy()} onClick={() => remove(rule, 'quit')}>
                    <X size={11} />
                  </button>
                </span>
              )}
            </For>
          </div>
        </dd>
      </Show>

      <Show when={a().optional.length > 0}>
        <dt>Optional sites</dt>
        <dd class="--stack">
          <div class="SiteAccess__chips">
            <For each={asksList(a().optional)}>{(p) => <span class="SiteAccess__chip --muted">{p}</span>}</For>
          </div>
          <span class="SiteAccess__note">It may ask for these while it runs; Electron grants none of them</span>
        </dd>
      </Show>
    </>
  );
}
