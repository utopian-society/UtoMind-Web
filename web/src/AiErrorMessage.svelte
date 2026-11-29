<script lang="ts">
  import type { AiRequestDiagnostic, AiServiceError } from './lib/openai-client';

  let { error }: { error: string | AiServiceError } = $props();
  const results: Record<AiRequestDiagnostic['outcome'], string> = {
    'no-response': '未取得可用的 HTTP 回應',
    'http-error': '服務回傳錯誤狀態',
    'invalid-json': '回應無法解析為 JSON',
    'invalid-format': '回應不符合 API 格式',
  };
</script>

{#if error}
  <p role="alert">{typeof error === 'string' ? error : error.message}</p>
  {#if typeof error !== 'string' && error.diagnostic}
    {@const { method, path, status, outcome, time } = error.diagnostic}
    <details aria-label="AI 轉發診斷">
      <summary>查看轉發診斷</summary>
      <dl>
        <dt>時間（UTC）</dt><dd><time datetime={time}>{time}</time></dd>
        <dt>請求</dt><dd><code>{method} {path}</code></dd>
        <dt>狀態</dt><dd>{status === null ? '無法取得 HTTP 狀態' : `HTTP ${status}`}</dd>
        <dt>結果</dt><dd>{results[outcome]}</dd>
      </dl>
    </details>
  {/if}
{/if}

<style>
  p { margin: 0; }
  [role='alert'] { color: var(--coral-ink); }
  details { width: min(100%, 32rem); padding: 0.65rem; border: 1px solid var(--edge); border-radius: 0.55rem; }
  summary { cursor: pointer; color: var(--green-ink); }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0.3rem 0.6rem; margin-block: 0.6rem; font-size: 0.88rem; }
  dt { font-weight: 650; }
  dd { margin: 0; overflow-wrap: anywhere; }
</style>
