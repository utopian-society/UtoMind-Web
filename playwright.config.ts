import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const artifactRoot = resolve('.artifacts');
mkdirSync(artifactRoot, { recursive: true });
const fixtureOrigin = `http://127.0.0.1:${process.env.UTOMIND_FIXTURE_PORT ?? '8787'}`;
const edgeOrigin = `http://127.0.0.1:${process.env.UTOMIND_EDGE_PORT ?? '8788'}`;
const testRun = process.env.UTOMIND_E2E_DIR ?? mkdtempSync(resolve(artifactRoot, 'e2e-'));
const edgeSecretsFile = resolve(testRun, 'edge.env');
if (!existsSync(edgeSecretsFile)) {
  writeFileSync(edgeSecretsFile, `OWNER_BOOTSTRAP_SECRET=${randomBytes(32).toString('hex')}\n`, {
    flag: 'wx', mode: 0o600,
  });
}
process.env.UTOMIND_E2E_DIR = testRun;
process.env.UTOMIND_FIXTURE_LOG = resolve(testRun, 'fixture.log');
process.env.UTOMIND_FIXTURE_STATE = resolve(testRun, 'fixture-d1');
process.env.UTOMIND_EDGE_LOG = resolve(testRun, 'edge.log');
process.env.UTOMIND_EDGE_STATE = resolve(testRun, 'edge-d1');

export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: '.artifacts/test-results',
  use: { baseURL: fixtureOrigin, viewport: { width: 1440, height: 900 } },
  webServer: [
    {
      command: 'npm run dev:fixture > "$UTOMIND_FIXTURE_LOG" 2>&1',
      url: fixtureOrigin,
      timeout: 180_000,
      reuseExistingServer: false,
    },
    {
      command: 'npm run dev -- --env-file "$UTOMIND_E2E_DIR/edge.env" > "$UTOMIND_EDGE_LOG" 2>&1',
      env: { CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'true' },
      url: edgeOrigin,
      timeout: 180_000,
      reuseExistingServer: false,
    },
  ],
});
