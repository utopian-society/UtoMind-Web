import { readFile } from "node:fs/promises";

async function readRows(path) {
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
}

// Workers Tail can redact the query string and reports the Ray ID without the colo suffix.
function requestKey(row) {
  return row.ray?.split("-")[0] ?? row.sample;
}

function expected(row, event) {
  if (event?.outcome !== "ok") return false;
  if (row.path.endsWith("/start")) return event.http === 200;
  if (row.scenario === "invalid-ke3") return event.http === 401 && event.reached_ke3;
  return event.http === 200 && event.reached_ke3;
}

function roundGroup(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return {
    n: values.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: sorted.at(-1) ?? null,
    above10: values.filter((value) => value > 10).length,
    at10: values.filter((value) => value === 10).length,
  };
}

async function main() {
  const [tailFile, ...browserFiles] = process.argv.slice(2);
  if (!tailFile || browserFiles.length === 0) {
    console.error("Usage: node scripts/report-cpu.mjs TAIL.jsonl BROWSER.jsonl [BROWSER.jsonl ...]");
    process.exitCode = 1;
    return;
  }
  const [tail, browserGroups] = await Promise.all([readRows(tailFile), Promise.all(browserFiles.map(readRows))]);
  const browser = browserGroups.flat().sort((a, b) => a.utc.localeCompare(b.utc));
  const logged = new Map();
  for (const row of tail) {
    const key = requestKey(row);
    if (key) logged.set(key, logged.has(key) ? null : row);
  }
  const warmed = new Set();
  const coldIsolates = new Set();
  const groups = new Map();
  let unmatched = 0;
  let unexpected = 0;
  let cpuExceeded = 0;
  const columns = ["utc", "sample", "edge_location", "version", "path", "scenario", "phase", "expected_version",
    "classification", "isolate", "first", "reached_ke3", "http", "ray", "outcome", "cpu_ms", "wall_ms"];
  console.log(columns.join(","));
  for (const row of browser) {
    let event = logged.get(requestKey(row));
    if (event?.path !== row.path || (row.isolate && row.isolate !== event?.isolate)) event = null;
    const cpu = event?.cpuTimeMs ?? event?.cpuTime;
    const wall = event?.wallTimeMs ?? event?.wallTime;
    const isolate = event?.isolate && `${event.version}:${event.isolate}`;
    const isStart = row.path === "/api/login/start";
    const isFinish = row.path === "/api/login/finish";
    const target = (isStart && row.phase === "cold-start") || (isFinish && row.phase === "cold-finish");
    let classification = "unclassified";
    if (isolate && event.version && target && event.first === 1 && event.version === row.expected_version
        && !coldIsolates.has(isolate)) {
      coldIsolates.add(isolate);
      classification = "cold";
    } else if (event?.isolate && event.first === 0 && row.phase === "warm" && warmed.has(event.isolate)) {
      classification = "warm";
    }
    if (isStart && row.http === 200 && row.isolate) warmed.add(row.isolate);
    if (isStart || isFinish) {
      if (!event || !Number.isFinite(cpu)) unmatched++;
      if (event && !expected(row, event)) unexpected++;
      if (event?.outcome === "exceededCpu") cpuExceeded++;
      if (classification !== "unclassified") {
        const key = `${classification},${row.path},${row.scenario}`;
        const group = groups.get(key) ?? { cpu: [], missing: 0, unexpected: 0, exceededCpu: 0 };
        if (Number.isFinite(cpu)) group.cpu.push(cpu);
        else group.missing++;
        if (!expected(row, event)) group.unexpected++;
        if (event.outcome === "exceededCpu") group.exceededCpu++;
        groups.set(key, group);
      }
    }
    console.log([
      event?.utc ?? row.utc, row.sample, event?.edge_location, event?.version, row.path, row.scenario, row.phase,
      row.expected_version, classification, event?.isolate ?? row.isolate, event?.first ?? row.first,
      event?.reached_ke3, row.http ?? event?.http, row.ray ?? event?.ray, event?.outcome, cpu, wall,
    ].join(","));
  }
  for (const [group, { cpu, ...details }] of [...groups].sort()) {
    console.error(JSON.stringify({ group, ...roundGroup(cpu), ...details }));
  }
  console.error(JSON.stringify({ samples: browser.length, unmatched, unexpected, cpuExceeded }));
}

try {
  await main();
} catch {
  console.error("Could not report platform CPU from the supplied sanitized browser and Tail files");
  process.exitCode = 1;
}
