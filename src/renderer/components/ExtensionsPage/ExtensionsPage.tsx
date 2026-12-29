import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { Check, ChevronDown, Copy, Puzzle, RefreshCw, Search, Store, X } from 'lucide-solid';
import type { AutoUpdateMode, ExtensionDetails, ExtensionUpdatesState } from '../../../preload/preload-ui';
import { SiteAccess, siteAccessSummary } from '@/renderer/components/SiteAccess/SiteAccess';
import { ExtensionShortcuts } from './ExtensionShortcuts';
import './ExtensionsPage.css';

/*
 * browser://extensions: every installed extension, on or off, with its details,
 * options page, removal and its offered update. Main side: src/main/installedExtensions.ts,
 * updates src/main/extensionUpdates.ts (offered here, installed by themselves only by an
 * extension's Auto-update choice: after the wait set in browser://settings, or at once).
 * The Cmd+Shift+E overlay (../Extensions) runs their actions; this page manages them.
 */

const CHROME_WEB_STORE_URL = 'https://chromewebstore.google.com/';
const isMac = navigator.platform.startsWith('Mac');

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // ipcRenderer.invoke wraps the main-side error: "Error invoking remote method '…': Error: …"
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

type UpdateStatus =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'done'; available: number }
  | { kind: 'error'; message: string };

type ExtensionUpdateEntry = ExtensionUpdatesState['extensions'][string];

const formatDay = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** The data the user agreed to, from the extension's Web Store listing (src/main/extensionPrivacy.ts). */
function dataAgreedText(agreed: ExtensionDetails['dataAgreed']): string {
  if (!agreed) return 'Not agreed to yet: the next update shows what its Web Store listing says';
  const when = agreed.at ? ` (agreed ${formatDay(agreed.at)})` : '';
  if (agreed.kind === 'none') return `None, its developer says${when}`;
  if (agreed.kind === 'undisclosed') return `Its developer says nothing about it${when}`;
  return `${agreed.handles.join(', ')}${when}`;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Google's verdicts from the update check, worst first. */
function flagText(flags: ExtensionUpdateEntry['flags'] | undefined): string {
  if (!flags) return '';
  return [
    flags.malware && 'Google marked this extension as malware',
    flags.policyViolation && 'Google found it breaks Chrome Web Store policy',
    flags.potentiallyUnwanted && 'Google marked it as potentially unwanted',
    flags.notInStore && 'No longer in the Chrome Web Store',
  ]
    .filter(Boolean)
    .join('. ');
}

/** Listed first, as the title bar's button promises: an update waits, or Google flagged it. */
function needsAttention(entry: ExtensionUpdateEntry | undefined): boolean {
  const f = entry?.flags;
  return Boolean(entry?.update || entry?.turnedOffBy?.length || f?.malware || f?.policyViolation || f?.potentiallyUnwanted);
}

export function ExtensionsPage() {
  // Reconciled by id, so a card keeps its state (details open, errors) across refreshes
  const [store, setStore] = createStore<{ items: ExtensionDetails[] }>({ items: [] });
  const extensions = () => store.items;
  const setExtensions = (list: ExtensionDetails[]) => setStore('items', reconcile(list, { key: 'id' }));
  const [loaded, setLoaded] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [update, setUpdate] = createSignal<UpdateStatus>({ kind: 'idle' });
  const [updates, setUpdates] = createSignal<ExtensionUpdatesState | null>(null);
  let searchInput: HTMLInputElement | undefined;

  async function refresh() {
    try {
      const [list, state] = await Promise.all([window.browserAPI.extensionsInstalled(), window.browserAPI.extensionsUpdates()]);
      setExtensions(list);
      setUpdates(state);
    } catch (err) {
      console.warn('[ExtensionsPage] Failed to load the list', err);
    } finally {
      setLoaded(true);
    }
  }

  onMount(() => {
    window.browserAPI.onExtensionsChanged(() => void refresh());
    void refresh();
    // Installed from the Web Store in another tab meanwhile, or files changed on disk
    window.addEventListener('focus', () => void refresh());
    searchInput?.focus();
  });

  const visible = createMemo(() => {
    const q = query().trim().toLowerCase();
    const matching = !q
      ? extensions()
      : extensions().filter(
          (e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q) || e.id.includes(q),
        );
    // Updates and Google's verdicts first; by name within each part (the list comes sorted)
    const entries = updates()?.extensions ?? {};
    const first = matching.filter((e) => needsAttention(entries[e.id]));
    return first.length ? [...first, ...matching.filter((e) => !needsAttention(entries[e.id]))] : matching;
  });

  async function checkForUpdates() {
    setUpdate({ kind: 'checking' });
    try {
      const state = await window.browserAPI.extensionsCheckUpdates();
      setUpdates(state);
      const available = Object.values(state.extensions).filter((e) => e.update).length;
      setUpdate(state.lastError ? { kind: 'error', message: state.lastError } : { kind: 'done', available });
    } catch (err) {
      setUpdate({ kind: 'error', message: errorText(err) });
    }
  }

  const checking = () => update().kind === 'checking' || updates()?.checking === true;
  const lastCheckTitle = () => {
    const at = updates()?.lastCheck;
    return at ? ` Last checked ${new Date(at).toLocaleString()}.` : '';
  };

  const updateText = () => {
    const status = update();
    switch (status.kind) {
      case 'idle':
        return '';
      case 'checking':
        return 'Checking for updates…';
      case 'error':
        return `Update check failed: ${status.message}`;
      case 'done':
        return status.available === 0 ? 'No updates found' : `${plural(status.available, 'update')} available`;
    }
  };

  return (
    <div class="ExtensionsPage">
      <div class="ExtensionsPage__header">
        <Puzzle size={18} class="text-gray-500" />
        <span class="ExtensionsPage__title">Extensions</span>
        <div class="ExtensionsPage__search">
          <Search size={14} class="ExtensionsPage__search-icon" />
          <input
            ref={searchInput}
            class="ExtensionsPage__search-input"
            placeholder="Search extensions"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query()) {
                e.preventDefault();
                setQuery('');
              }
            }}
          />
        </div>
        <button
          class="ExtensionsPage__header-btn"
          disabled={checking() || !extensions().some((e) => e.enabled)}
          title={`Ask the Chrome Web Store for newer versions of the extensions that are on. Updates are offered here, not installed by themselves.${lastCheckTitle()}`}
          onClick={checkForUpdates}
        >
          <RefreshCw size={14} class={checking() ? 'ExtensionsPage__spin' : ''} />
          Check for updates
        </button>
        <button class="ExtensionsPage__header-btn" onClick={() => window.browserAPI.openUrl(CHROME_WEB_STORE_URL)}>
          <Store size={14} />
          Chrome Web Store
        </button>
        <div class="ExtensionsPage__close" onClick={() => window.browserAPI.closeCurrentTab()}>
          <X size={18} />
        </div>
      </div>

      <div class="ExtensionsPage__content">
        <div class="ExtensionsPage__list">
          <Show when={updateText()}>
            <div class={`ExtensionsPage__notice${update().kind === 'error' ? ' --error' : ''}`}>{updateText()}</div>
          </Show>
          <Show
            when={visible().length > 0}
            fallback={
              <Show when={loaded()}>
                <div class="ExtensionsPage__empty">
                  <Show when={!query()} fallback="No matching extensions">
                    <p>No extensions yet</p>
                    <button class="ExtensionsPage__link" onClick={() => window.browserAPI.openUrl(CHROME_WEB_STORE_URL)}>
                      Get extensions from the Chrome Web Store
                    </button>
                  </Show>
                </div>
              </Show>
            }
          >
            <For each={visible()}>
              {(ext) => (
                <ExtensionCard
                  ext={ext}
                  updates={updates()?.extensions[ext.id]}
                  waitDays={updates()?.minimumReleaseAgeDays ?? 10}
                  onList={setExtensions}
                  onUpdates={setUpdates}
                />
              )}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}

/* ────── One extension ────── */

function ExtensionCard(props: {
  ext: ExtensionDetails;
  updates: ExtensionUpdateEntry | undefined;
  /** extensionsMinimumReleaseAge */
  waitDays: number;
  onList: (list: ExtensionDetails[]) => void;
  onUpdates: (state: ExtensionUpdatesState) => void;
}) {
  const e = () => props.ext;
  const offer = () => props.updates?.update;
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [confirmRemove, setConfirmRemove] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [iconFailed, setIconFailed] = createSignal(false);
  let confirmTimer: number | undefined;
  let copiedTimer: number | undefined;
  onCleanup(() => {
    clearTimeout(confirmTimer);
    clearTimeout(copiedTimer);
  });

  async function run(action: () => Promise<ExtensionDetails[]>) {
    setBusy(true);
    setError('');
    try {
      props.onList(await action());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  /** Google marks it as malware: main refuses to turn it on (extensionUpdates.ts assertMayEnable). */
  const locked = () => !e().enabled && props.updates?.flags.malware === true;

  const toggle = () => {
    if (!busy() && !locked()) void run(() => window.browserAPI.extensionsSetEnabled(e().id, !e().enabled));
  };

  const turnedOffText = () => {
    const by = props.updates?.turnedOffBy;
    if (e().enabled || !by?.length) return '';
    return by.includes('malware')
      ? 'Turned off for this. It cannot be turned on while Google says so, and comes back on if Google withdraws it'
      : 'Turned off for this. You can turn it on again; it also comes back on if Google withdraws it';
  };

  async function installUpdate() {
    if (busy()) return;
    setBusy(true);
    setError('');
    try {
      props.onUpdates(await window.browserAPI.extensionsInstallUpdate(e().id));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const autoUpdate = (): AutoUpdateMode => props.updates?.autoUpdate ?? 'off';

  const setAutoUpdate = async (mode: AutoUpdateMode) => {
    try {
      props.onUpdates(await window.browserAPI.extensionsSetAutoUpdate(e().id, mode));
    } catch (err) {
      setError(errorText(err));
    }
  };

  // First click arms the button, a second one within 4 s removes.
  const remove = () => {
    if (busy()) return;
    if (!confirmRemove()) {
      setConfirmRemove(true);
      clearTimeout(confirmTimer);
      confirmTimer = window.setTimeout(() => setConfirmRemove(false), 4000);
      return;
    }
    setConfirmRemove(false);
    void run(() => window.browserAPI.extensionsUninstall(e().id));
  };

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(e().id);
      setCopied(true);
      clearTimeout(copiedTimer);
      copiedTimer = window.setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.warn('[ExtensionsPage] copy failed', err);
    }
  };

  const openUrl = (url: string) => {
    if (/^https?:\/\//.test(url)) window.browserAPI.openUrl(url);
  };

  return (
    <div class={`ExtensionsPage__item${e().enabled ? '' : ' --off'}`}>
      <div class="ExtensionsPage__row">
        <div class="ExtensionsPage__icon">
          <Show when={e().icon && !iconFailed()} fallback={<Puzzle size={22} />}>
            <img src={e().icon} alt="" onError={() => setIconFailed(true)} />
          </Show>
        </div>

        <div class="ExtensionsPage__main">
          <div class="ExtensionsPage__name">
            {e().name}
            <span class="ExtensionsPage__version">{e().version}</span>
          </div>
          <Show when={e().description}>
            <div class="ExtensionsPage__description" title={e().description}>
              {e().description}
            </div>
          </Show>
          <Show when={siteAccessSummary(e().siteAccess)}>
            {(text) => <div class="ExtensionsPage__access">{text()}</div>}
          </Show>
          <Show when={flagText(props.updates?.flags)}>
            {(text) => <div class="ExtensionsPage__flag">{text()}</div>}
          </Show>
          <Show when={turnedOffText()}>
            {(text) => <div class="ExtensionsPage__flag-note">{text()}</div>}
          </Show>
          <Show when={offer()}>
            {(u) => (
              <div class="ExtensionsPage__update">
                <div>
                  Version {u().version} available since {formatDay(u().since)}
                </div>
                <Show when={u().added.length > 0}>
                  <div class="ExtensionsPage__update-added">
                    Asks for more: {u().added.join(', ')}
                    {autoUpdate() !== 'off' ? '. Auto-update leaves this one to you' : ''}
                  </div>
                </Show>
                <Show when={u().dataAdded.length > 0}>
                  <div class="ExtensionsPage__update-added">
                    Handles data you did not agree to, its Web Store listing says: {u().dataAdded.join(', ')}. Updating agrees
                    {autoUpdate() !== 'off' ? '; Auto-update leaves this one to you' : ''}
                  </div>
                </Show>
                <Show when={u().dataError}>
                  <div class="ExtensionsPage__update-added">
                    What data it handles could not be read from the Web Store ({u().dataError})
                    {autoUpdate() !== 'off' ? '. Auto-update leaves this one to you' : ''}
                  </div>
                </Show>
                <Show when={u().error}>
                  <div class="ExtensionsPage__error">Cannot be installed: {u().error}</div>
                </Show>
                <Show when={u().autoAt}>
                  {(at) => (
                    <div>
                      Installs by itself {at() <= Date.now() ? 'at the next check' : `on ${formatDay(at())}`} unless a newer
                      version comes out
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>
          <Show when={error()}>
            <div class="ExtensionsPage__error">{error()}</div>
          </Show>
        </div>

        <button
          role="switch"
          aria-checked={e().enabled}
          aria-label={`${e().enabled ? 'Turn off' : 'Turn on'} ${e().name}`}
          aria-disabled={locked()}
          title={
            locked()
              ? 'Google marked this extension as malware: it stays off while Google says so'
              : e().enabled
                ? 'On'
                : 'Off: not loaded, not updated'
          }
          class={`ExtensionsPage__toggle${e().enabled ? ' --on' : ''}${busy() ? ' --busy' : ''}${locked() ? ' --locked' : ''}`}
          onClick={toggle}
        />
      </div>

      <div class="ExtensionsPage__actions">
        <Show when={offer()?.ready}>
          <button
            class="ExtensionsPage__btn --primary"
            disabled={busy()}
            title={
              [
                offer()!.added.length > 0 ? `Also allows: ${offer()!.added.join(', ')}` : '',
                offer()!.dataAdded.length > 0 ? `Agrees to the data it handles: ${offer()!.dataAdded.join(', ')}` : '',
              ].filter(Boolean).join('. ') || undefined
            }
            onClick={installUpdate}
          >
            Update to {offer()!.version}
          </button>
        </Show>
        <button class="ExtensionsPage__btn" aria-expanded={expanded()} onClick={() => setExpanded((v) => !v)}>
          Details
          <ChevronDown size={14} class={`ExtensionsPage__chevron${expanded() ? ' --open' : ''}`} />
        </button>
        <Show when={e().hasOptions}>
          <button
            class="ExtensionsPage__btn"
            disabled={!e().enabled}
            title={e().enabled ? undefined : 'Turn the extension on to open its options'}
            onClick={() => window.browserAPI.extensionsOpenOptions(e().id)}
          >
            Options
          </button>
        </Show>
        <button
          class={`ExtensionsPage__btn --danger${confirmRemove() ? ' --armed' : ''}`}
          disabled={busy()}
          onClick={remove}
          onBlur={() => setConfirmRemove(false)}
        >
          {confirmRemove() ? 'Click again to remove' : 'Remove'}
        </button>
        <div class="ExtensionsPage__options">
          {/* As Hide from Title Bar / Show in Title Bar in its menu (src/main/extensionVisibility.ts) */}
          <Show when={e().hasAction}>
            <label class="ExtensionsPage__auto" title="Its icon in the title bar. Hidden, it is still in the Extensions list and its menu">
              <input
                type="checkbox"
                checked={!e().hidden}
                onChange={(ev) => void run(() => window.browserAPI.extensionsSetHidden(e().id, !ev.currentTarget.checked))}
              />
              In title bar
            </label>
          </Show>
          <select
            class="ExtensionsPage__select"
            aria-label={`Updates of ${e().name}`}
            title={
              'No auto-update: new versions are only offered here. ' +
              `After ${plural(props.waitDays, 'day')}: once the Web Store has offered the same version that long with no newer one (the wait is set in Settings → Privacy & Security). ` +
              'Auto-update: as soon as a check finds one. Either way an update that asks for more permissions or sites, or an extension Google flags, waits for you.'
            }
            value={autoUpdate()}
            onChange={(ev) => void setAutoUpdate(ev.currentTarget.value as AutoUpdateMode)}
          >
            <option value="off">No auto-update</option>
            <option value="wait">Auto-update after {plural(props.waitDays, 'day')}</option>
            <option value="now">Auto-update</option>
          </select>
        </div>
      </div>

      <Show when={expanded()}>
        <dl class="ExtensionsPage__details">
          <dt>ID</dt>
          <dd>
            <code class="ExtensionsPage__code">{e().id}</code>
            <button class="ExtensionsPage__icon-btn" title="Copy ID" onClick={copyId}>
              <Show when={copied()} fallback={<Copy size={13} />}>
                <Check size={13} />
              </Show>
            </button>
          </dd>

          <dt>Version</dt>
          <dd>
            {e().version} · Manifest V{e().manifestVersion}
          </dd>

          {/* As "This Can Read and Change Site Data" in its menu (src/main/extensionMenu.ts) */}
          <Show
            when={e().siteAccess}
            fallback={
              <>
                <dt>Site access</dt>
                <dd>
                  <span class="ExtensionsPage__none">None</span>
                </dd>
              </>
            }
          >
            {(access) => <SiteAccess ext={e()} access={access()} onList={props.onList} />}
          </Show>

          {/* Closed by default to its content scripts (src/main/extensionSiteAccess.ts, excludeSearchPages) */}
          <Show when={e().searchPages}>
            {(searchPages) => (
              <>
                <dt>Search results</dt>
                <dd>
                  <label
                    class="ExtensionsPage__check"
                    title="Google, DuckDuckGo, Bing, Brave Search, Ecosia, Startpage. Scripts the extension injects itself are not kept off. Changing this restarts it"
                  >
                    <input
                      type="checkbox"
                      checked={searchPages() === 'allowed'}
                      disabled={busy()}
                      onChange={(ev) => void run(() => window.browserAPI.extensionsSetSearchPages(e().id, ev.currentTarget.checked))}
                    />
                    Allow on search results pages of the built-in engines
                  </label>
                </dd>
              </>
            )}
          </Show>

          {/* What the user agreed to before installing or updating (src/main/extensionPrivacy.ts) */}
          <dt>Data it handles</dt>
          <dd>{dataAgreedText(e().dataAgreed)}</dd>

          {/* Chrome's "Allow in Incognito", off by default (src/main/privateExtensions.ts) */}
          <dt>Private windows</dt>
          <dd>
            <label
              class="ExtensionsPage__check"
              title="A copy of it runs there, with storage of its own that starts empty. While one is allowed, private windows keep their data on disk until they close; one already open in memory stays without extensions"
            >
              <input
                type="checkbox"
                checked={e().privateWindows}
                disabled={busy()}
                onChange={(ev) => void run(() => window.browserAPI.extensionsSetPrivateWindows(e().id, ev.currentTarget.checked))}
              />
              Allow in private windows
            </label>
          </dd>

          {/* Chrome's "Allow access to file URLs", off by default (src/main/extensionPermissions.ts) */}
          <Show when={e().fileAccess}>
            {(fileAccess) => (
              <>
                <dt>File URLs</dt>
                <dd>
                  <label class="ExtensionsPage__check" title="Local files opened in tabs (file://). Changing this restarts it">
                    <input
                      type="checkbox"
                      checked={fileAccess() === 'on'}
                      disabled={busy()}
                      onChange={(ev) => void run(() => window.browserAPI.extensionsSetFileAccess(e().id, ev.currentTarget.checked))}
                    />
                    Allow access to file URLs
                  </label>
                </dd>
              </>
            )}
          </Show>

          <dt>Permissions</dt>
          <dd class="--stack">
            <Show when={e().permissions.length > 0} fallback={<span class="ExtensionsPage__none">None</span>}>
              <div class="ExtensionsPage__chips">
                <For each={e().permissions}>
                  {(permission) => {
                    const revoked = () => e().revokedPermissions.includes(permission);
                    return (
                      <button
                        class={`ExtensionsPage__chip --toggle${revoked() ? ' --revoked' : ''}`}
                        aria-pressed={!revoked()}
                        disabled={busy()}
                        title={revoked() ? `Give ${permission} back` : `Take ${permission} away: the extension may stop working`}
                        onClick={() => void run(() => window.browserAPI.extensionsSetPermission(e().id, permission, revoked()))}
                      >
                        {permission}
                      </button>
                    );
                  }}
                </For>
              </div>
              <span class={e().revokedPermissions.length > 0 ? 'ExtensionsPage__permissions-note' : 'ExtensionsPage__none'}>
                {e().revokedPermissions.length > 0
                  ? 'Struck out: taken away. The extension may not work without them; a click gives one back.'
                  : 'Click one to take it away. The extension restarts, and may not work without it.'}
              </span>
            </Show>
          </dd>

          <Show when={e().shortcuts.length > 0}>
            <dt>Shortcuts</dt>
            <dd class="--stack">
              <ExtensionShortcuts ext={e()} />
            </dd>
          </Show>

          <Show when={e().homepageUrl}>
            {(url) => (
              <>
                <dt>Homepage</dt>
                <dd>
                  <button class="ExtensionsPage__link" onClick={() => openUrl(url())}>
                    {url()}
                  </button>
                </dd>
              </>
            )}
          </Show>

          <dt>Source</dt>
          <dd>
            <button class="ExtensionsPage__link" onClick={() => openUrl(`${CHROME_WEB_STORE_URL}detail/${e().id}`)}>
              Chrome Web Store
            </button>
          </dd>

          <dt>Location</dt>
          <dd>
            <span class="ExtensionsPage__path" title={e().path}>
              {e().path}
            </span>
            <button class="ExtensionsPage__btn" onClick={() => window.browserAPI.extensionsShowInFolder(e().id)}>
              {isMac ? 'Show in Finder' : 'Show in folder'}
            </button>
          </dd>
        </dl>
      </Show>
    </div>
  );
}
