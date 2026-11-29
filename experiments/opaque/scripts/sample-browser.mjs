import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { chromium } from "playwright";

const paths = ["/api/registration/start", "/api/registration/finish", "/api/login/start", "/api/login/finish"];
const scenarios = {
  success: "已登入並解鎖",
  "wrong-passphrase": "未通過主密語驗證，未解鎖",
  "invalid-ke3": "已拒絕無效登入確認，未解鎖",
};
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const challenge = 'Basic realm="OPAQUE lab"';
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const timeout = 30_000;

class MeasurementError extends Error {}

async function checkAccess(origin) {
  const staticPaths = ["/", "/app.mjs", "/client.mjs", "/pkg/opaque_lab.js", "/pkg/opaque_lab_bg.wasm"];
  for (const [method, route] of [
    ...staticPaths.map((path) => ["GET", path]),
    ...paths.map((path) => ["POST", path]),
  ]) {
    const response = await fetch(new URL(route, origin), {
      method, redirect: "manual", signal: AbortSignal.timeout(timeout),
    });
    await response.body?.cancel();
    if (response.status !== 401 || response.headers.get("WWW-Authenticate") !== challenge
        || response.headers.has("X-Opaque-Lab-Isolate")) {
      throw new MeasurementError(`Anonymous ${method} ${route}: unexpected HTTP ${response.status}`);
    }
    console.error(`Anonymous ${method} ${route}: 401`);
  }
}

async function openFixture(seed) {
  const file = process.env.OPAQUE_LAB_FIXTURE_FILE ?? ".wrangler/browser-fixture.json";
  if (!seed) return JSON.parse(await readFile(file, "utf8"));
  const fixture = { passphrase: randomBytes(32).toString("hex"), note: `合成筆記 ${randomUUID()}` };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(fixture), { flag: "wx", mode: 0o600 });
  return fixture;
}

function wrangle(config, ...args) {
  const result = spawnSync(process.execPath, [wrangler, ...args, "--config", config], {
    encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, timeout: 120_000,
  });
  if (result.status !== 0) {
    const code = result.stderr?.match(/\[code: (\d+)\]/i)?.[1];
    const detail = code ? ` (Cloudflare code ${code})` : "";
    throw new MeasurementError(`Wrangler ${args.slice(0, 2).join(" ")} failed${detail}`);
  }
  return result.stdout;
}

async function activate(version, config) {
  wrangle(config, "versions", "deploy", `${version}@100`, "--yes");
  // Let the deployment propagate without sending a request that could warm the new version.
  await setTimeout(1500);
}

async function checkLabConfig(config, url) {
  const source = await readFile(config, "utf8");
  const name = source.match(/^name = "(utomind-opaque-lab-[a-z0-9-]+)"$/m)?.[1];
  const routes = source.match(/^routes\s*=\s*(.+)$/m)?.[1] ?? "";
  const workersDev = /^workers_dev\s*=\s*true$/m.test(source);
  const matchesSubdomain = workersDev && routes === "[]"
    && url.hostname.startsWith(`${name}.`) && url.hostname.endsWith(".workers.dev");
  const matchesCustomDomain = /^workers_dev\s*=\s*false$/m.test(source)
    && routes === `[{ pattern = "${url.hostname}", custom_domain = true }]`;
  if (!name || !/^preview_urls\s*=\s*false$/m.test(source) || (!matchesSubdomain && !matchesCustomDomain)) {
    throw new MeasurementError("Use the dedicated lab Wrangler configuration with one matching HTTPS hostname and no Preview URLs");
  }
}

async function fill(page, selector, value) {
  // Keep fixture inputs out of action logs, including on failure.
  await page.locator(selector).evaluate((input, text) => { input.value = text; }, value);
}

async function report(page, scenario, phase, expectedVersion) {
  for (const line of (await page.locator("#requests").textContent()).trim().split("\n")) {
    const [utc, path, http, sample, isolate, first, ray] = line.split("\t");
    if (!paths.includes(path) || !uuid.test(sample) || !Number.isFinite(Date.parse(utc))) continue;
    console.log(JSON.stringify({
      utc, path, sample, scenario, phase, expected_version: expectedVersion,
      http: /^\d{3}$/.test(http) ? Number(http) : null,
      isolate: /^[0-9a-f]{24}$/.test(isolate) ? isolate : null,
      first: first === "1" ? 1 : first === "0" ? 0 : null,
      ray: /^[0-9a-f]+-[A-Z]{3}$/.test(ray) ? ray : null,
    }));
  }
}

async function sample(page, fixture, scenario, phase, switchVersion, config, spacing) {
  const coldFinish = phase === "cold-finish";
  const seed = scenario === "registration";
  const button = seed ? "#register" : scenario === "invalid-ke3" ? "#reject" : "#login";
  await page.locator("#requests").evaluate((requests) => { requests.textContent = ""; });
  await page.locator("#pause").setChecked(!seed && (coldFinish || spacing > 0));
  await fill(page, "#passphrase", scenario === "wrong-passphrase" ? randomUUID() : fixture.passphrase);
  if (seed) await fill(page, "#note-plaintext", fixture.note);
  if (phase === "cold-start") await activate(switchVersion, config);
  try {
    await page.locator(button).click();
    if (!seed && (coldFinish || spacing > 0)) {
      await page.waitForFunction(() => !document.querySelector("#login").disabled
        || !document.querySelector("#send").disabled);
      if (await page.locator("#send").isEnabled()) {
        if (coldFinish) await activate(switchVersion, config);
        if (spacing > 0) await setTimeout(spacing);
        await page.locator("#send").click();
      }
    }
    await page.waitForFunction(() => !document.querySelector("#login").disabled);
  } finally {
    await report(page, scenario, phase, switchVersion);
  }
  const status = await page.locator("#status").textContent();
  const expected = seed ? "已註冊測試資料" : scenarios[scenario];
  const content = await page.locator("#unlocked-content").textContent();
  return status === expected && content === (scenario === "success" ? fixture.note : "");
}

async function main() {
  const [mode, rawOrigin, arg, ...versions] = process.argv.slice(2);
  if (!["check", "seed", "warm", "cold-start", "cold-finish"].includes(mode) || !rawOrigin) {
    throw new MeasurementError("Usage: sample-browser.mjs check|seed ORIGIN; warm ORIGIN COUNT [SCENARIO]; cold-start|cold-finish ORIGIN SCENARIO VERSION...");
  }
  const url = new URL(rawOrigin);
  if (rawOrigin !== url.origin || (url.protocol !== "https:" && url.hostname !== "127.0.0.1")) {
    throw new MeasurementError("Use the dedicated HTTPS origin or local loopback origin, without a path or credentials");
  }
  if (mode === "check" || mode === "seed") await checkAccess(url);
  if (mode === "check") return;

  const config = process.env.OPAQUE_LAB_CONFIG ?? ".cloud.toml";
  if (url.protocol === "https:") await checkLabConfig(config, url);
  if (mode.startsWith("cold-")) {
    if (url.protocol !== "https:" || !Object.hasOwn(scenarios, arg) || (mode === "cold-finish" && arg === "wrong-passphrase")
        || versions.length === 0 || versions.some((id) => !uuid.test(id))) {
      throw new MeasurementError("Provide an HTTPS lab origin, an applicable scenario and one or more new Worker version IDs");
    }
  }
  const count = mode === "warm" ? Number(arg) : 0;
  const warmScenario = mode === "warm" ? versions[0] : undefined;
  if (mode === "warm" && (versions.length > 1 || (warmScenario && !Object.hasOwn(scenarios, warmScenario)))) {
    throw new MeasurementError("Invalid warm scenario");
  }
  const spacing = Number(process.env.OPAQUE_LAB_SPACING_MS ?? 0);
  if ((mode === "warm" && (!Number.isInteger(count) || count < 1 || count > 500))
      || !Number.isInteger(spacing) || spacing < 0 || spacing > 10_000) {
    throw new MeasurementError("Invalid warm count (1–500) or request spacing (0–10000 ms)");
  }
  const { OPAQUE_LAB_GATE: password } = parseEnv(await readFile(
    process.env.OPAQUE_LAB_SECRET_FILE ?? ".dev.vars.free", "utf8",
  ));
  if (!/^[0-9a-f]{64}$/.test(password)) throw new MeasurementError("Missing dedicated lab gate Secret");
  const fixture = await openFixture(mode === "seed");
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ httpCredentials: { username: "opaque-lab", password, origin: url.origin } });
    const page = await context.newPage();
    await page.goto(url.origin);
    await page.getByText("就緒", { exact: true }).waitFor();
    let checks = 0;
    let verified = 0;
    async function run(scenario, version) {
      checks++;
      if (await sample(page, fixture, scenario, mode, version, config, spacing)) verified++;
      if (spacing > 0) await setTimeout(spacing);
    }
    if (mode === "seed") await run("registration");
    else if (mode === "warm") {
      const selected = warmScenario ? [warmScenario] : Object.keys(scenarios);
      for (let attempt = 0; attempt < count; attempt++) {
        for (const scenario of selected) await run(scenario);
      }
    } else {
      for (const version of versions) await run(arg, version);
    }
    console.error(`Browser outcomes verified: ${verified}/${checks}`);
    if (verified !== checks) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof MeasurementError ? error.message : "Measurement stopped; inspect the configured origin, fixture and browser setup.");
  process.exitCode = 1;
}
