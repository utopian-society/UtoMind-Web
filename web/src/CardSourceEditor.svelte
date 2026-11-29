<script lang="ts">
  import type { CardQuote, CardSourceOption } from './lib/card-generation';

  let { options, sources, disabled = false, onedit }: {
    options: readonly CardSourceOption[];
    sources: readonly CardQuote[];
    disabled?: boolean;
    onedit: (next: readonly CardQuote[]) => void;
  } = $props();

  function toggle({ id, passages }: CardSourceOption, checked: boolean) {
    onedit(checked ? [...sources, { id, quote: passages[0] }] : sources.filter((source) => source.id !== id));
  }
</script>

<fieldset {disabled}>
  <legend>來源引用</legend>
  <p>App 只檢查摘錄是否出自所引用的區段。請核對答案實際取材處，必要時更改勾選。</p>
  {#each options as option (option.id)}
    {@const source = sources.find(({ id }) => id === option.id)}
    <label>
      <input type="checkbox" checked={source !== undefined} onchange={(event) => toggle(option, event.currentTarget.checked)} />
      {option.label}
    </label>
    {#if source}<blockquote>{source.quote}</blockquote>{/if}
  {/each}
</fieldset>

<style>
  fieldset { min-width: 0; margin-block: 0.75rem; border: 1px solid var(--edge); border-radius: 0.5rem; }
  p { margin: 0 0 0.4rem; }
  label { display: block; overflow-wrap: anywhere; }
  blockquote { margin: 0.25rem 0 0.5rem 1.4rem; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
