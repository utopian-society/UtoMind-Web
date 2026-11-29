<script lang="ts">
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import AiErrorMessage from './AiErrorMessage.svelte';
  import { AiSettingsChangedError, type AiConsent, type AiDraftGrant, type AiSettingsRepository, type ConsentedAiSettings, type SavedAiSettings } from './lib/ai-settings';
  import { AiServiceError, normalizeAiBaseUrl, relayUnavailable } from './lib/openai-client';
  import { getWorkspaceChanges } from './lib/workspace-sync';

  let { repository, visible = true, disabled = false, onload, children }: {
    repository: AiSettingsRepository;
    visible?: boolean;
    disabled?: boolean;
    onload?: (relayEnabled: boolean, hasConsent: boolean) => void;
    children?: Snippet<[ConsentedAiSettings | null]>;
  } = $props();
  let saved = $state.raw<SavedAiSettings | null>(null);
  let draftGrant = $state.raw<AiDraftGrant | null>(null);
  let draftConsent = $state.raw<AiConsent | null>(null);
  let baseUrl = $state('');
  let apiKey = $state('');
  let model = $state('');
  let models = $state.raw<string[]>([]);
  let ready = $state(false);
  let relayEnabled = $state(false);
  let operation = $state<'load' | 'approve' | 'list' | 'save' | 'withdraw' | null>('load');
  let error = $state<string | AiServiceError>('');
  let notice = $state('');
  let refreshPending = $state(false);
  let staleDraft = $state(false);

  const locked = $derived(disabled || operation !== null);
  const canonicalUrl = $derived(normalizedAddress(baseUrl));
  const matchingSavedConsent = $derived(!staleDraft && saved?.consent?.baseUrl === canonicalUrl ? saved.consent : null);
  const matchingDraftConsent = $derived(!staleDraft && draftConsent?.baseUrl === canonicalUrl ? draftConsent : null);
  const consent = $derived(matchingDraftConsent ?? matchingSavedConsent);
  const changed = $derived((canonicalUrl ?? baseUrl) !== (saved?.settings.baseUrl ?? '')
    || apiKey.trim() !== (saved?.settings.apiKey ?? '') || model !== (saved?.settings.model ?? ''));
  const usable = $derived(ready && relayEnabled && !locked && !changed && saved && matchingSavedConsent
    ? { settings: saved.settings, version: saved.version, consent: matchingSavedConsent } : null);

  const lifetime = new AbortController();
  const subscribe = getWorkspaceChanges();
  onMount(() => {
    void load();
    return subscribe((change) => {
      if (change.kind === 'reconcile' || (change.kind === 'aiSettings' && change.version > (saved?.version ?? 0))) {
        refreshPending = true;
      }
    });
  });
  onDestroy(() => lifetime.abort());

  $effect(() => {
    if (refreshPending && operation === null) untrack(() => { void load(true); });
  });

  async function load(background = false) {
    refreshPending = false;
    operation = 'load';
    if (!background) {
      error = '';
      notice = '';
    }
    try {
      const loaded = await repository.load();
      if (lifetime.signal.aborted) return;
      const versionChanged = loaded.saved?.version !== saved?.version;
      const preserveDraft = background && ready && (changed || draftConsent !== null || staleDraft);
      if (preserveDraft && versionChanged) {
        staleDraft = true;
      }
      saved = loaded.saved;
      draftGrant = loaded.draft;
      if (!background || versionChanged || draftGrant?.consent.destination !== draftConsent?.destination) draftConsent = null;
      relayEnabled = loaded.relayEnabled;
      if (!preserveDraft && (!background || !ready || versionChanged)) {
        staleDraft = false;
        baseUrl = saved?.settings.baseUrl ?? '';
        apiKey = saved?.settings.apiKey ?? '';
        model = saved?.settings.model ?? '';
        models = model ? [model] : [];
      }
      ready = true;
      onload?.(relayEnabled, saved?.consent != null);
    } catch {
      error = '無法讀取已儲存的 AI 設定，請重新讀取或改用手動模式。';
    } finally {
      operation = null;
    }
  }

  function reload() {
    if ((changed || draftConsent || staleDraft) && !window.confirm('確定放棄未儲存的 AI 設定並載入已儲存版本？')) return;
    void load();
  }

  function normalizedAddress(value: string) {
    try { return normalizeAiBaseUrl(value); }
    catch { return null; }
  }

  function clearFeedback() {
    error = '';
    notice = '';
  }

  function changeUrl(value: string) {
    const next = normalizedAddress(value);
    if (next !== canonicalUrl) {
      model = next === saved?.settings.baseUrl ? saved.settings.model : '';
      models = model ? [model] : [];
    }
    clearFeedback();
  }

  function showError(failure: unknown, fallback: string) {
    if (lifetime.signal.aborted) return;
    error = failure instanceof AiSettingsChangedError
      ? '另一台裝置已更新 AI 設定或同意，請重新讀取後再修改。'
      : failure instanceof AiServiceError ? failure : fallback;
  }

  async function approve() {
    if (staleDraft) return;
    operation = 'approve';
    clearFeedback();
    try {
      const approved = await repository.approveDraft(baseUrl, saved?.version ?? 0);
      draftConsent = approved.consent;
      draftGrant = approved.grant;
      notice = '已同意這個網址的 AI 轉發。儲存 AI 設定後，其他裝置才能沿用。';
    } catch (failure) {
      showError(failure, '無法記錄 AI 轉發同意，請重試或改用手動模式。');
    } finally {
      operation = null;
    }
  }

  async function listModels() {
    if (!relayEnabled || !consent) return;
    operation = 'list';
    clearFeedback();
    try {
      models = await repository.listModels({ baseUrl, apiKey }, {
        ...consent, version: saved?.version ?? 0, kind: matchingDraftConsent ? 'draft' : 'saved',
      }, lifetime.signal);
      if (!models.includes(model)) model = '';
      if (models.length === 0) notice = '此服務沒有可選模型，可改用手動模式。';
    } catch (failure) {
      showError(failure, '無法列出模型，請重試或改用手動模式。');
    } finally {
      operation = null;
    }
  }

  async function save() {
    if (staleDraft) return;
    operation = 'save';
    clearFeedback();
    try {
      saved = await repository.save({ baseUrl, apiKey, model }, saved?.version ?? 0, consent);
      draftConsent = null;
      draftGrant = null;
      baseUrl = saved.settings.baseUrl;
      apiKey = saved.settings.apiKey;
      notice = 'AI 設定已儲存。';
    } catch (failure) {
      showError(failure, '無法儲存 AI 設定，請重試。');
    } finally {
      operation = null;
    }
  }

  async function withdraw() {
    if (!saved?.hasStoredConsent) return;
    operation = 'withdraw';
    clearFeedback();
    try {
      const version = await repository.withdraw(saved.version);
      saved = { ...saved, version, consent: null, hasStoredConsent: false };
      draftConsent = null;
      draftGrant = null;
      notice = '已撤回 AI 轉發同意。連線設定仍保留；已送往服務的請求無法收回。';
    } catch (failure) {
      showError(failure, '無法撤回 AI 轉發同意，請重試。');
    } finally {
      operation = null;
    }
  }

  async function withdrawDraft() {
    if (!draftGrant) return;
    operation = 'withdraw';
    clearFeedback();
    try {
      await repository.withdrawDraft(draftGrant);
      draftConsent = null;
      draftGrant = null;
      notice = '已撤回草稿的 AI 轉發同意。已送往服務的請求無法收回。';
    } catch (failure) {
      showError(failure, '無法撤回草稿的 AI 轉發同意，請重試。');
    } finally {
      operation = null;
    }
  }
</script>

{#if visible}
  <fieldset disabled={locked || !ready}>
    <legend>AI 連線設定</legend>
    <label>
      服務網址
      <input type="url" bind:value={baseUrl} oninput={(event) => changeUrl(event.currentTarget.value)} placeholder="https://example.com/v1" autocomplete="off" spellcheck="false" />
    </label>
    <label>
      API 金鑰
      <input type="password" bind:value={apiKey} oninput={clearFeedback} autocomplete="off" />
    </label>
    {#if ready && !relayEnabled}
      <p>{relayUnavailable}</p>
    {:else if relayEnabled && !consent}
      <div class="consent" role="group" aria-label="AI 轉發同意">
        <p>Worker 在這次請求中可看見明文 API 金鑰、連線資料，以及提示詞與 AI 回覆（如有）。這些資料只用於該次轉發，不會寫入儲存、日誌、追蹤或快取。</p>
        <p>同意只適用於這個 API 基底網址及上述資料範圍。每次操作仍由你送出，也可以撤回草稿或已儲存的同意。</p>
        <button type="button" class="secondary-button" onclick={approve} disabled={staleDraft || !baseUrl.trim()}>同意 AI 轉發</button>
      </div>
    {/if}
    <div class="actions">
      <button type="button" class="secondary-button" onclick={listModels} disabled={!relayEnabled || !consent || !apiKey.trim()}>列出模型</button>
    </div>
    <label>
      模型
      <select bind:value={model} disabled={models.length === 0}>
        <option value="">請選擇模型</option>
        {#each models as option (option)}<option value={option}>{option}</option>{/each}
      </select>
    </label>
    <div class="actions">
      <button type="button" class="secondary-button" onclick={save} disabled={staleDraft || !model || (!changed && !matchingDraftConsent)}>儲存 AI 設定</button>
      {#if saved?.hasStoredConsent}
        <button type="button" class="secondary-button" onclick={withdraw}>撤回 AI 轉發同意</button>
      {/if}
      {#if draftGrant}
        <button type="button" class="secondary-button" onclick={withdrawDraft}>撤回草稿的 AI 轉發同意</button>
      {/if}
    </div>
  </fieldset>
  <button type="button" class="secondary-button" onclick={reload} disabled={locked}>重新讀取設定</button>
  {#if staleDraft}<p role="status">另一台裝置已更新 AI 設定或同意。此裝置的草稿仍保留，可在重新讀取前先複製。</p>{/if}
  {#if operation === 'load'}<p aria-live="polite">正在讀取已儲存的 AI 設定…</p>{/if}
  {#if operation === 'list'}<p aria-live="polite">正在從所選服務讀取模型…</p>{/if}
  <AiErrorMessage {error} />
  {#if notice}<p aria-live="polite">{notice}</p>{/if}
  {@render children?.(usable)}
{/if}

<style>
  fieldset { box-sizing: border-box; display: grid; gap: 0.65rem; width: min(100%, 32rem); min-width: 0; border: 1px solid var(--edge); border-radius: 0.55rem; }
  label { display: grid; gap: 0.35rem; }
  .consent { display: grid; justify-items: start; gap: 0.5rem; padding: 0.65rem; background: var(--green-soft); border-radius: 0.5rem; }
  input, select { min-width: 0; padding: 0.55rem 0.65rem; color: var(--ink); background: #fffaf1; border: 1px solid var(--edge); border-radius: 0.5rem; font: inherit; }
  p { margin: 0; }
</style>
