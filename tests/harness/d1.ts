import { execFileSync } from 'node:child_process';

export function fixtureD1(sql: string): string {
  const state = process.env.UTOMIND_FIXTURE_STATE;
  if (!state) throw new Error('Missing fixture D1 state');
  return execFileSync('wrangler', [
    'd1', 'execute', 'DB', '--local', '--config', 'tests/harness/wrangler.toml',
    '--persist-to', state, '--json', '--command', sql,
  ], { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
}
