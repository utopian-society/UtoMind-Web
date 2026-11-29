import { spawnSync } from 'node:child_process';
import fixture from './fixture.json' with { type: 'json' };

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { ...options, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const config = 'tests/harness/wrangler.toml';
const state = process.env.UTOMIND_FIXTURE_STATE ?? '.artifacts/fixture-state';
const port = process.env.UTOMIND_FIXTURE_PORT ?? '8787';
const logLevel = process.env.UTOMIND_FIXTURE_LOG ? 'debug' : 'info';
const wranglerEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' };

run('vite', ['build', '--config', 'tests/harness/vite.config.ts']);
run('worker-build', ['--release', '--locked'], { cwd: 'tests/harness/worker' });
run('wrangler', ['d1', 'migrations', 'apply', 'DB', '--local', '--config', config, '--persist-to', state], { env: wranglerEnv });
run('wrangler', [
  'dev', '--local', '--config', config, '--persist-to', state,
  '--ip', '127.0.0.1', '--port', port, '--inspector-port', '0',
  '--var', `UTOMIND_FIXTURE_TOKEN:${fixture.token}`,
  '--log-level', logLevel, '--show-interactive-dev-session', 'false',
], { env: wranglerEnv });
