import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

const env = { ...process.env, WRANGLER_SEND_METRICS: "false", PLAYWRIGHT_BROWSERS_PATH: "0" };
const wrangler = ["node_modules/wrangler/bin/wrangler.js", "--config", "wrangler.toml"];

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", env: { ...env, ...extraEnv } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited unsuccessfully`);
}

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((done) => socket.close(done));
  return port;
}

async function ready(port, child) {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("local Worker stopped");
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(500),
    }).catch(() => null);
    if (response?.ok) return;
    await setTimeout(250);
  }
  throw new Error("local Worker did not become ready");
}

await mkdir(".wrangler", { recursive: true });
const fixture = await mkdtemp(resolve(".wrangler/smoke-"));
const database = `${fixture}/database`;
const secrets = `${fixture}/.dev.vars`;
const port = await freePort();
let child;
try {
  run("npm", ["run", "build:browser"]);
  run("cargo", ["run", "--locked", "--example", "setup", "--", secrets]);
  run(process.execPath, [...wrangler, "d1", "migrations", "apply", "LAB_DB",
    "--local", "--persist-to", database, "--force"]);
  child = spawn(process.execPath, [...wrangler, "dev", "--local", "--ip", "127.0.0.1",
    "--port", String(port), "--inspector-port", "0", "--persist-to", database,
    "--env-file", secrets, "--show-interactive-dev-session=false"], { stdio: "inherit", env });
  await once(child, "spawn");
  await ready(port, child);
  run(process.execPath, ["--test", "tests/browser.test.mjs"], {
    OPAQUE_LAB_PORT: String(port), OPAQUE_LAB_PROFILE_ROOT: fixture,
  });
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  await rm(fixture, { recursive: true, force: true });
}
