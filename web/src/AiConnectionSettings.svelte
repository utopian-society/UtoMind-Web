<script lang="ts">
  import { onDestroy, onMount, type Snippet } from 'svelte';
  import AiErrorMessage from './AiErrorMessage.svelte';
  import { AiSettingsChangedError, type AiSettingsRepository, type SavedAiSettings } from './lib/ai-settings';
  import { AiServiceError, listAiModels, type AiSettings } from './lib/openai-client';

  let { repository, disabled, children }: {
    repository: AiSettingsRepository;
    disabled: boolean;
    children: Snippet<[AiSettings | null]>;
  } = $props();
  let saved = $state.raw<SavedAiSettings | null>(null);
  let baseUrl = $state('');
  let apiKey = $state('');
  let model = $state('');
  let models = $state.raw<string[]>([]);
  let ready = $state(false);
  let operation = $state<'load' | 'list' | 'save' | null>('load');
  let error = $state<string | AiServiceError>('');
  let notice = $state('');

  const locked = $derived(disabled || operation !== null);
  const changed = $derived(baseUrl !== (saved?.settings.baseUrl ?? '')
    || apiKey !== (saved?.settings.apiKey ?? '') || model !== (saved?.settings.model ?? ''));
  const usable = $derived(ready && !locked && !changed ? saved?.settings ?? null : null);

  const lifetime = new AbortController();
  onMount(() => { void load(); });
  onDestroy(() => lifetime.abort());

  async function load() {
    operation = 'load';
    ready = false;
    error = '';
    notice = '';
    try {
      saved = await repository.load();
      baseUrl = saved?.settings.baseUrl ?? '';
      apiKey = saved?.settings.apiKey ?? '';
      model = saved?.settings.model ?? '';
      models = model ? [model] : [];
      ready = true;
    } catch {
      error = '無法讀取已儲存的 AI 設定，請重新讀取或改用手動模式。';
    } finally {
      operation = null;
    }
  }

  function changeConnection() {
    model = '';
    models = [];
    error = '';
    notice = '';
  }

  async function listModels() {
    operation = 'list';
    error = '';
    notice = '';
    try {
      models = await listAiModels({ baseUrl, apiKey }, lifetime.signal);
      if (!models.includes(model)) model = '';
      if (models.length === 0) notice = '此服務沒有可選模型，可改用手動模式。';
    } catch (failure) {
      if (!lifetime.signal.aborted) {
        error = failure instanceof AiServiceError ? failure : '無法列出模型，請重試或改用手動模式。';
      }
    } finally {
      operation = null;
    }
  }

  async function save() {
    operation = 'save';
    error = '';
    notice = '';
    try {
      saved = await repository.save({ baseUrl, apiKey, model }, saved?.version ?? 0);
      baseUrl = saved.settings.baseUrl;
      apiKey = saved.settings.apiKey;
      notice = 'AI 設定已儲存。';
    } catch (failure) {
      if (failure instanceof AiSettingsChangedError) {
        error = '另一台裝置已更新 AI 設定，請重新讀取後再修改。';
      } else {
        error = failure instanceof AiServiceError ? failure : '無法儲存 AI 設定，請重試。';
      }
    } finally {
      operation = null;
    }
  }
</script>

<fieldset disabled={locked || !ready}>
  <legend>AI 連線設定</legend>
  <label>
    服務網址
    <input type="url" bind:value={baseUrl} oninput={changeConnection} placeholder="https://example.com/v1" autocomplete="off" spellcheck="false" />
  </label>
  <label>
    API 金鑰
    <input type="password" bind:value={apiKey} oninput={changeConnection} autocomplete="off" />
  </label>
  <div class="actions">
    <button type="button" class="secondary-button" onclick={listModels} disabled={!baseUrl.trim() || !apiKey.trim()}>列出模型</button>
  </div>
  <label>
    模型
    <select bind:value={model} disabled={models.length === 0}>
      <option value="">請選擇模型</option>
      {#each models as option (option)}<option value={option}>{option}</option>{/each}
    </select>
  </label>
  <div class="actions">
    <button type="button" class="secondary-button" onclick={save} disabled={!model || !changed}>儲存 AI 設定</button>
  </div>
</fieldset>

{#if !ready || changed}
  <button type="button" class="secondary-button" onclick={load} disabled={locked}>重新讀取設定</button>
{/if}
{#if operation === 'load'}<p aria-live="polite">正在讀取已儲存的 AI 設定…</p>{/if}
{#if operation === 'list'}<p aria-live="polite">正在從所選服務讀取模型…</p>{/if}
<AiErrorMessage {error} />
{#if notice}<p aria-live="polite">{notice}</p>{/if}
{@render children(usable)}

<style>
  fieldset { box-sizing: border-box; display: grid; gap: 0.65rem; width: min(100%, 32rem); min-width: 0; border: 1px solid var(--edge); border-radius: 0.55rem; }
  label { display: grid; gap: 0.35rem; }
  input, select { min-width: 0; padding: 0.55rem 0.65rem; color: var(--ink); background: #fffaf1; border: 1px solid var(--edge); border-radius: 0.5rem; font: inherit; }
  p { margin: 0; }
</style>
