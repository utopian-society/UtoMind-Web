<script lang="ts">
  import { onMount } from 'svelte';
  import App from './App.svelte';
  import { createAiSettingsRepository } from './lib/ai-settings';
  import { createCardRepository } from './lib/cards';
  import type { ContentKeys } from './lib/content-crypto';
  import { createCourseRepository } from './lib/courses';
  import { createNoteRepository } from './lib/notes';
  import { createDataKeyEnvelope, createOwnerKdfParameters, DataKeyUnlockError, deriveOwnerKeys, unlockDataKey } from './lib/owner-key';
  import {
    getOwnerSession, initializeOwner, OwnerAuthError, revokeOwnerSession, signInOwner,
    type OwnerSessionStatus, type SignedInOwner,
  } from './lib/owner-session';
  import type { WorkspaceRequest } from './lib/workspace-request';
  import { watchWorkspace, type ConnectWorkspace } from './lib/workspace-sync';

  let session = $state.raw<OwnerSessionStatus>();
  let workspace = $state.raw<ReturnType<typeof workspaceFor>>();
  let busy = $state(false);
  let error = $state('');

  function forgetSession(current: SignedInOwner) {
    if (session !== current) return;
    workspace = undefined;
    session = { state: 'signedOut', parameters: current.parameters };
  }

  function workspaceFor(current: SignedInOwner, keys: ContentKeys) {
    const request: WorkspaceRequest = async (path, init) => {
      const response = await fetch(path, init);
      if (response.status === 401) forgetSession(current);
      return response;
    };
    const connectWorkspace: ConnectWorkspace = (receive) => watchWorkspace(receive, () => forgetSession(current));
    return {
      notes: createNoteRepository(keys, request),
      cards: createCardRepository(keys.dataKey, request),
      courses: createCourseRepository(keys.dataKey, request),
      aiSettings: createAiSettingsRepository(keys.dataKey, request),
      connectWorkspace,
    };
  }

  async function checkSession() {
    busy = true;
    error = '';
    try {
      const current = await getOwnerSession();
      session = current;
      return current;
    } catch {
      error = '無法確認登入狀態，請重試。';
    } finally {
      busy = false;
    }
  }

  onMount(() => { void checkSession(); });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !session) return;
    const form = event.currentTarget as HTMLFormElement;
    const fields = new FormData(form);
    const credential = String(fields.get('bootstrap') ?? '');
    const passphrase = String(fields.get('passphrase') ?? '');
    form.reset();

    const startingState = session.state;
    error = '';
    if (startingState === 'uninitialized' && credential === passphrase) {
      error = '主密語須與初始化憑證不同。';
      return;
    }
    busy = true;
    try {
      if (session.state === 'signedIn') {
        session = await getOwnerSession();
        if (session.state === 'uninitialized') {
          error = '擁有者尚未初始化。';
          return;
        }
      }
      const parameters = session.state === 'uninitialized' ? createOwnerKdfParameters() : session.parameters;
      const { loginHash, wrappingKey } = await deriveOwnerKeys(passphrase, parameters);
      if (session.state === 'uninitialized') {
        const envelope = await createDataKeyEnvelope(wrappingKey);
        session = await initializeOwner(credential, { parameters, loginHash, envelope });
      } else if (session.state === 'signedOut') {
        session = await signInOwner(loginHash);
      }
      const current = session;
      const keys = await unlockDataKey(wrappingKey, current.envelope);
      if (session === current) workspace = workspaceFor(current, keys);
    } catch (failure) {
      if (failure instanceof OwnerAuthError && failure.status === 409 && startingState === 'uninitialized') {
        const current = await checkSession();
        if (current?.state === 'signedOut') error = '擁有者已初始化，請登入。';
      } else if (failure instanceof OwnerAuthError && failure.status === 401 && startingState === 'uninitialized') {
        error = '初始化憑證不正確。';
      } else if (failure instanceof DataKeyUnlockError || (failure instanceof OwnerAuthError && failure.status === 401)) {
        error = '主密語錯誤，無法解鎖。';
      } else {
        error = '無法完成操作，請重試。';
      }
    } finally {
      busy = false;
    }
  }

  async function signOut() {
    if (busy || session?.state !== 'signedIn') return;
    const current = session;
    busy = true;
    error = '';
    workspace = undefined;
    try {
      await revokeOwnerSession();
      forgetSession(current);
    } catch {
      error = '無法完成登出，請重試。';
    } finally {
      busy = false;
    }
  }
</script>

{#snippet accountControls()}
  {#if session?.state === 'signedIn'}
    <button type="button" class="secondary-button" disabled={busy} onclick={signOut}>登出</button>
  {:else}
    <span class="site-caption">個人工作台</span>
  {/if}
{/snippet}

{#snippet lockedContent()}
  <div class="owner-panel">
    {#if session}
      {@const initializing = session.state === 'uninitialized'}
      {#if initializing}
        <p>請用部署者提供的初始化憑證設定擁有者。主密語用來登入和解鎖，遺失後無法由伺服器復原。</p>
      {/if}
      <form onsubmit={submit} aria-busy={busy}>
        {#if initializing}
          <label>初始化憑證 <input type="password" name="bootstrap" autocomplete="off" required /></label>
        {/if}
        <label>主密語 <input type="password" name="passphrase" autocomplete={initializing ? 'new-password' : 'current-password'} required /></label>
        <button type="submit" class="primary-button" disabled={busy}>
          {initializing ? '初始化擁有者' : session.state === 'signedIn' ? '解鎖' : '登入並解鎖'}
        </button>
      </form>
    {:else if busy}
      <p role="status">正在確認登入狀態…</p>
    {:else}
      <button type="button" class="secondary-button" onclick={checkSession}>重試</button>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>
{/snippet}

<App {...workspace} {lockedContent} {accountControls} />

<style>
  .owner-panel { max-width: 28rem; }
  form, label { display: grid; gap: 0.55rem; }
  form { gap: 1rem; justify-items: start; }
  label { width: 100%; font-weight: 650; }
  input { padding: 0.55rem 0.75rem; font: inherit; border: 1px solid var(--edge); border-radius: 0.55rem; }
  .error { color: var(--coral-ink); }
</style>
