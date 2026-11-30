import { spawnSync } from 'node:child_process';
import { cpSync } from 'node:fs';
import { join, resolve } from 'node:path';

const crate = resolve(process.argv[2] ?? 'worker');
const result = spawnSync('worker-build', ['--release', '--locked'], { cwd: crate, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

// Keep the existing Wrangler entry path and package the wrapper from the same Git snapshot as Wasm.
const output = join(crate, 'build', 'worker');
cpSync(new URL('../worker/core/js', import.meta.url), join(output, 'native'), { recursive: true });
cpSync(join(crate, 'shim.mjs'), join(output, 'shim.mjs'));
