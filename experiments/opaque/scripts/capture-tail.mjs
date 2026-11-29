import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const config = process.argv[2] ?? ".cloud.toml";
const child = spawn(process.execPath, [wrangler, "tail", "--format", "json", "--config", config], {
  stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill("SIGTERM"));
child.on("error", () => { console.error("Could not start Wrangler tail"); process.exitCode = 1; });
child.on("exit", (code, signal) => {
  if (!signal && code !== 0) {
    console.error(`Wrangler tail exited with status ${code}`);
    process.exitCode = 1;
  }
});

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const requestPath = /^\/api\/(?:registration|login)\/(?:start|finish)$/;
const marker = /^opaque-lab isolate=([0-9a-f]{24}) first=([01])$/;

function extract(entry) {
  const request = entry.event?.request;
  if (request?.method !== "POST" || !request.url || !Number.isFinite(entry.eventTimestamp)) return;
  const url = new URL(request.url);
  const sample = url.searchParams.get("sample");
  if (!requestPath.test(url.pathname)) return;
  const messages = entry.logs?.flatMap((log) => log.message) ?? [];
  const isolate = messages.find((message) => typeof message === "string" && marker.test(message))?.match(marker);
  const version = entry.scriptVersion?.id;
  const ray = request.headers?.["cf-ray"];
  const edge = request.cf?.colo;
  const header = request.headers?.authorization;
  console.log(JSON.stringify({
    utc: new Date(entry.eventTimestamp).toISOString(), sample: uuid.test(sample) ? sample : null, path: url.pathname,
    version: uuid.test(version) ? version : null,
    edge_location: /^[A-Z]{3}$/.test(edge) ? edge : null,
    ray: /^[0-9a-f]+(?:-[A-Z]{3})?$/.test(ray) ? ray : null,
    outcome: typeof entry.outcome === "string" && /^[a-zA-Z]+$/.test(entry.outcome) ? entry.outcome : null,
    http: entry.event.response?.status ?? null,
    isolate: isolate?.[1] ?? null, first: isolate ? Number(isolate[2]) : null,
    reached_ke3: messages.includes("opaque-lab verify-ke3"),
    authorization_redacted: header === undefined || /redacted/i.test(header),
    cpuTime: Number.isFinite(entry.cpuTime) ? entry.cpuTime : null,
    cpuTimeMs: Number.isFinite(entry.cpuTimeMs) ? entry.cpuTimeMs : null,
    wallTime: Number.isFinite(entry.wallTime) ? entry.wallTime : null,
    wallTimeMs: Number.isFinite(entry.wallTimeMs) ? entry.wallTimeMs : null,
  }));
}

// Wrangler writes each event as a pretty-printed JSON object.
let lines = [];
for await (const line of createInterface({ input: child.stdout })) {
  if (line.startsWith("{")) lines = [];
  if (lines.length === 0 && !line.startsWith("{")) continue;
  lines.push(line);
  if (line !== "}" && !(lines.length === 1 && line.endsWith("}"))) continue;
  try {
    extract(JSON.parse(lines.join("\n")));
  } catch {
    console.error("Ignored an unreadable Tail event");
  }
  lines = [];
}
