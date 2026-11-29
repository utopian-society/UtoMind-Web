import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const limit = 1000;

async function readRows(path) {
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
}

function seconds(value) {
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function groupKey(utc, version, colo, http) {
  return JSON.stringify([seconds(utc), version, colo, http ?? 0]);
}

function indexBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
}

function wrangleJson(config, ...args) {
  return JSON.parse(execFileSync(process.execPath, [wrangler, ...args, "--config", config, "--json"], {
    stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  }));
}

async function query(account, token, name, from, to) {
  const query = `query Lab($account: string!, $filter: AccountWorkersInvocationsAdaptiveFilter_InputObject!) {
    viewer { accounts(filter: {accountTag: $account}) {
      workersInvocationsAdaptive(limit: ${limit}, filter: $filter) {
        dimensions { datetime scriptVersion coloCode httpResponseStatus usageModel status }
        sum { requests }
        avg { sampleInterval }
        max { cpuTime wallTime startupCpuTimeUs }
      }
    } }
  }`;
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ query, variables: { account, filter: {
      scriptName: name, eventType: "fetch", datetime_geq: seconds(from), datetime_lt: seconds(to),
    } } }),
  });
  const data = await response.json();
  const rows = data.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (!response.ok || data.errors?.length || !Array.isArray(rows) || rows.length >= limit) {
    throw new Error("GraphQL query failed or returned a truncated window");
  }
  return rows;
}

async function main() {
  const [tailFile, ...browserFiles] = process.argv.slice(2);
  if (!tailFile || browserFiles.length === 0) {
    console.error("Usage: node scripts/collect-graphql-cpu.mjs TAIL.jsonl BROWSER.jsonl [BROWSER.jsonl ...]");
    process.exitCode = 1;
    return;
  }
  const [tail, browserGroups] = await Promise.all([readRows(tailFile), Promise.all(browserFiles.map(readRows))]);
  const browser = browserGroups.flat();
  if (browser.length === 0) throw new Error("No browser samples");
  const sampleIds = new Set(browser.map((row) => row.sample));
  // `401` without the lab marker could be the Basic entry challenge; it cannot measure KE3.
  const logged = tail.filter((row) => sampleIds.has(row.sample)
    && (row.isolate || (row.outcome && row.outcome !== "ok")));
  const bySample = indexBy(logged, (row) => row.sample);
  const tailKey = (row) => groupKey(row.utc, row.version, row.edge_location, row.http);
  const byGroup = indexBy(logged, tailKey);
  const metrics = [];
  if (logged.length > 0) {
    const config = process.env.OPAQUE_LAB_CONFIG ?? ".cloud.toml";
    const source = await readFile(config, "utf8");
    const name = source.match(/^name = "(utomind-opaque-lab-[a-z0-9-]+)"$/m)?.[1];
    const account = source.match(/^account_id = "([0-9a-f]{32})"$/m)?.[1];
    const { token } = wrangleJson(config, "auth", "token");
    if (!name || !account || !token) throw new Error("Expected a dedicated lab configuration and Wrangler authentication");
    const times = logged.map((row) => Math.floor(Date.parse(row.utc) / 1000) * 1000);
    const end = Math.max(...times) + 1000;
    for (let from = Math.min(...times); from < end; from += 300_000) {
      metrics.push(...await query(account, token, name, from, Math.min(from + 300_000, end)));
    }
  }
  const graphGroups = indexBy(metrics, ({ dimensions: row }) => groupKey(
    row.datetime, row.scriptVersion, row.coloCode, row.httpResponseStatus,
  ));
  const columns = ["utc", "sample", "edge_location", "version", "path", "scenario", "phase", "expected_version",
    "isolate", "first", "reached_ke3", "http", "ray", "outcome", "cpu_ms", "wall_ms", "startup_cpu_ms", "usage_model"];
  console.log(columns.join(","));
  let matched = 0;
  for (const row of browser) {
    const events = bySample.get(row.sample) ?? [];
    const event = events.length === 1 ? events[0] : null;
    let measurement;
    if (event?.version && event.edge_location && byGroup.get(tailKey(event))?.length === 1) {
      const groups = graphGroups.get(tailKey(event)) ?? [];
      const result = groups[0];
      if (groups.length === 1 && result.sum.requests === 1 && result.avg.sampleInterval === 1
          && result.dimensions.status === event.outcome && Number.isFinite(result.max.cpuTime)) {
        measurement = result;
        matched++;
      }
    }
    console.log([
      event?.utc ?? row.utc, row.sample, event?.edge_location, event?.version, row.path, row.scenario, row.phase,
      row.expected_version, event?.isolate ?? row.isolate, event?.first ?? row.first, event?.reached_ke3,
      row.http ?? event?.http, row.ray ?? event?.ray, event?.outcome,
      ...[measurement?.max.cpuTime, measurement?.max.wallTime, measurement?.max.startupCpuTimeUs]
        .map((value) => Number.isFinite(value) ? value / 1000 : null),
      measurement?.dimensions.usageModel,
    ].join(","));
  }
  console.error(`Matched individual Cloudflare CPU measurements: ${matched}/${browser.length}`);
}

try {
  await main();
} catch {
  console.error("Could not collect Cloudflare CPU; verify the input files, authorized lab configuration and GraphQL access");
  process.exitCode = 1;
}
