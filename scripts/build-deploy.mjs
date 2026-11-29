import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const worktree = process.cwd();
const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' }).trim();
const staging = mkdtempSync(join(tmpdir(), 'utomind-deploy-'));

try {
  const archive = join(staging, 'utomind-web-source.tar.gz');
  const snapshot = join(staging, 'UtoMind-Web');
  execFileSync('git', ['archive', '--format=tar.gz', '--prefix=UtoMind-Web/', `--output=${archive}`, commit]);
  // Give extracted files fresh mtimes so Cargo can invalidate cached workspace builds.
  execFileSync('tar', ['-xmzf', archive, '-C', staging]);

  const env = {
    ...process.env,
    CARGO_TARGET_DIR: resolve(worktree, process.env.CARGO_TARGET_DIR ?? 'target'),
    UTOMIND_SOURCE_ARCHIVE: archive,
  };
  if (env.WASM_BINDGEN_BIN?.includes('/')) env.WASM_BINDGEN_BIN = resolve(worktree, env.WASM_BINDGEN_BIN);
  const options = { cwd: snapshot, env, stdio: 'inherit' };
  execFileSync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], options);
  execFileSync('npm', ['run', 'build'], options);
  execFileSync('npm', ['run', 'build:worker'], options);

  for (const output of ['.artifacts/web', 'worker/build']) {
    const destination = join(worktree, output);
    mkdirSync(dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    cpSync(join(snapshot, output), destination, { recursive: true });
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
