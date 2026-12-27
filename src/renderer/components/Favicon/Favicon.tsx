import { createEffect, createSignal, on, Show } from 'solid-js';
import { PageKindIcon } from '@/renderer/components/PageKindIcon/PageKindIcon';

/** The page's icon (a data URL from src/main/favicon.ts); without one or if it fails to decode, a globe or a local file's kind. */
export function Favicon(props: { src?: string; url: string; class: string }) {
  const [failed, setFailed] = createSignal(false);
  createEffect(on(() => props.src, () => setFailed(false), { defer: true }));
  return (
    <Show when={props.src && !failed()} fallback={<PageKindIcon url={props.url} size={16} />}>
      <img class={props.class} src={props.src} alt="" onError={() => setFailed(true)} />
    </Show>
  );
}
