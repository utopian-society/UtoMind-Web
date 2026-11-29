import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import fixture from './fixture.json' with { type: 'json' };

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { ...options, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const config = 'tests/harness/wrangler.toml';
const state = process.env.UTOMIND_FIXTURE_STATE ?? '.artifacts/fixture-state';
const port = Number(process.env.UTOMIND_FIXTURE_PORT ?? '8787');
const wranglerEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' };

run('vite', ['build', '--config', 'tests/harness/vite.config.ts']);
run('worker-build', ['--release', '--locked'], { cwd: 'tests/harness/worker' });
run('wrangler', ['d1', 'migrations', 'apply', 'DB', '--local', '--config', config, '--persist-to', state], { env: wranglerEnv });

process.env.WRANGLER_SEND_METRICS = 'false';
const { unstable_startWorker } = await import('wrangler');
const worker = await unstable_startWorker({
  config,
  bindings: { UTOMIND_FIXTURE_TOKEN: { type: 'secret_text', value: fixture.token } },
  dev: {
    remote: false,
    server: { hostname: '127.0.0.1', port },
    persist: resolve(state),
    inspector: false,
    watch: false,
    // Simulate egress only at the local runtime boundary. The shared Worker validates a
    // public-looking HTTPS URL and makes the same global fetch as the production build.
    async outboundService(request) {
      const url = new URL(request.url);
      if (url.protocol !== 'https:' || url.hostname !== fixture.aiProviderHost || !url.port) {
        throw new TypeError('Unknown fixture destination');
      }
      try {
        return await fetch(`http://127.0.0.1:${url.port}${url.pathname}${url.search}`, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          duplex: 'half',
          redirect: 'manual',
          cache: 'no-store',
        });
      } catch {
        throw new TypeError('Fixture provider connection failed');
      }
    },
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => worker.dispose());
await worker.ready;
console.log(`Fixture ready on ${await worker.url}`);
