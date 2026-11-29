<script lang="ts">
  import { untrack } from 'svelte';
  import CardEditor from './CardEditor.svelte';
  import { hasCardContent, type CardSides } from './lib/card-content';

  let {
    initial, saving, onsave, oncancel, submitLabel = '儲存卡片', cancelLabel = '取消編輯', submitDisabled = false,
  }: {
    initial: CardSides;
    saving: boolean;
    onsave: (sides: CardSides, resetProgress: boolean) => void;
    oncancel: () => void;
    submitLabel?: string;
    cancelLabel?: string;
    submitDisabled?: boolean;
  } = $props();
  let draft = $state.raw(untrack(() => initial));
  let progress = $state<'keep' | 'reset'>('keep');
  const canSave = $derived(!submitDisabled && hasCardContent(draft.front) && hasCardContent(draft.back));

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!saving && canSave) onsave({ front: draft.front, back: draft.back }, progress === 'reset');
  }
</script>

<form onsubmit={submit}>
  <fieldset disabled={saving}>
    <CardEditor value={draft} onedit={(sides) => draft = { ...draft, ...sides }} />
    <fieldset class="progress">
      <legend>複習進度</legend>
      <label><input type="radio" name="review-progress" value="keep" bind:group={progress} /> 保留複習進度</label>
      <label><input type="radio" name="review-progress" value="reset" bind:group={progress} /> 重設複習進度</label>
    </fieldset>
    <div class="actions">
      <button type="button" class="secondary-button" onclick={oncancel}>{cancelLabel}</button>
      <button type="submit" class="primary-button" disabled={!canSave}>{submitLabel}</button>
    </div>
  </fieldset>
</form>

<style>
  fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
  .progress { margin-block: 0.85rem; }
  .progress legend { font-weight: 650; }
  .progress label { margin-inline-end: 1rem; }
  .actions { display: flex; gap: 0.5rem; justify-content: flex-end; }
</style>
