import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// ../shared/gha-io.ts
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
var DENY_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
function safeString(raw, maxLen) {
  const s = typeof raw === "string" ? raw : "";
  return s.replace(DENY_CHARS, "").slice(0, maxLen);
}
function safeInt(raw) {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}
function inputEnvName(name) {
  return `INPUT_${name.replaceAll(" ", "_").toUpperCase()}`;
}
function getInput(name) {
  return process.env[inputEnvName(name)] ?? "";
}
function getBooleanInput(name) {
  const raw = getInput(name).toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}
function getIntInput(name, fallback) {
  const raw = getInput(name);
  if (raw === "")
    return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) ? n : fallback;
}
var STEP_SUMMARY_MAX_BYTES = 64 * 1024;
function writeJobSummary(md) {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file === undefined)
    return;
  const safe = md.length > STEP_SUMMARY_MAX_BYTES ? md.slice(0, STEP_SUMMARY_MAX_BYTES) : md;
  appendFileSync(file, `${safe}
`);
}
function emitAnnotation(level, message) {
  const safe = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll(`
`, "%0A");
  process.stdout.write(`::${level}::${safe}
`);
}
function makeSetOutput(allowedNames) {
  return (name, value) => {
    if (!allowedNames.has(name)) {
      throw new Error(`refusing to set unknown output: ${name}`);
    }
    const outFile = process.env["GITHUB_OUTPUT"];
    if (outFile === undefined)
      return;
    let delim;
    do {
      delim = `EOF_${randomUUID().replaceAll("-", "")}`;
    } while (value.includes(delim));
    appendFileSync(outFile, `${name}<<${delim}
${value}
${delim}
`);
  };
}

// src/output.ts
var ALLOWED_OUTPUT_NAMES = new Set([
  "verdict",
  "incident-count",
  "failing-ci-count",
  "merge-conflict-count",
  "result-json"
]);
var setOutput = makeSetOutput(ALLOWED_OUTPUT_NAMES);

// src/render.ts
var CHECK_LABELS = {
  active_p1_incidents: "Active P1 incidents",
  failing_ci_runs: "Failing CI runs",
  merge_conflicts: "Merge conflicts"
};
var CHECK_ORDER = ["active_p1_incidents", "failing_ci_runs", "merge_conflicts"];
function renderJobSummary(env) {
  const lines = [];
  lines.push(`### Nimbus pre-deploy preflight — ${env.service} @ \`${env.target_ref}\``, "", `**Verdict:** \`${env.verdict}\``, `**Computed at:** ${env.computed_at}`, "", "| Check | Count | Gap |", "|---|---:|---|");
  for (const key of CHECK_ORDER) {
    const m = env.checks[key];
    const gap = m.gap === null ? "" : `\`${m.gap}\``;
    lines.push(`| ${CHECK_LABELS[key]} | ${m.count} | ${gap} |`);
  }
  for (const key of CHECK_ORDER) {
    const { note } = env.checks[key];
    if (note !== undefined)
      lines.push("", `**${CHECK_LABELS[key]}:** ${note}`);
  }
  for (const key of CHECK_ORDER) {
    const m = env.checks[key];
    if (m.findings.length === 0)
      continue;
    lines.push("", `<details><summary>${CHECK_LABELS[key]} (${m.count})</summary>`, "");
    for (const f of m.findings) {
      const linkPart = f.url ? ` — ${f.url}` : "";
      lines.push(`- \`${f.id}\` — ${f.title}${linkPart}`);
    }
    lines.push("</details>");
  }
  return lines.join(`
`);
}
function renderAnnotations(env, mode) {
  if (env.verdict === "ok")
    return [];
  const level = mode === "block" ? "error" : "warning";
  const out = [];
  for (const key of CHECK_ORDER) {
    const m = env.checks[key];
    for (const f of m.findings) {
      out.push({
        level,
        message: `[${CHECK_LABELS[key]}] ${f.title} (${f.id})`,
        url: f.url ?? null
      });
    }
  }
  return out;
}
function configErrorExitCode(mode) {
  return mode === "off" ? 0 : 1;
}
function decideExitCode(args) {
  if (args.unreachable) {
    if (args.allowGatewayFailure)
      return 0;
    return args.mode === "block" ? 1 : 0;
  }
  if (args.mode === "block" && args.verdict === "warn")
    return 1;
  return 0;
}

// src/main.ts
function safeVerdict(raw) {
  return raw === "ok" ? "ok" : "warn";
}
function safeFindings(raw) {
  if (!Array.isArray(raw))
    return [];
  return raw.map((f) => ({
    id: safeString(f.id, 256),
    title: safeString(f.title, 512),
    url: typeof f.url === "string" && f.url.length > 0 ? safeString(f.url, 2048) : null
  }));
}
function safeCheck(raw) {
  const note = safeString(raw.note, 1024);
  return {
    count: safeInt(raw.count),
    findings: safeFindings(raw.findings),
    gap: typeof raw.gap === "string" ? safeString(raw.gap, 64) : null,
    ...note === "" ? {} : { note }
  };
}
function sanitizeEnvelope(raw) {
  return {
    service: safeString(raw.service, 128),
    target_ref: safeString(raw.target_ref, 256),
    computed_at: safeString(raw.computed_at, 64),
    verdict: safeVerdict(raw.verdict),
    checks: {
      active_p1_incidents: safeCheck(raw.checks.active_p1_incidents),
      failing_ci_runs: safeCheck(raw.checks.failing_ci_runs),
      merge_conflicts: safeCheck(raw.checks.merge_conflicts)
    }
  };
}
function parseMode(raw) {
  if (raw === "block" || raw === "off")
    return raw;
  return "warn";
}
async function fetchEnvelope(gatewayUrl, service, targetRef, maxFindings, timeoutMs) {
  const url = new URL("/v1/preflight/deploy", gatewayUrl);
  url.searchParams.set("service", service);
  url.searchParams.set("target_ref", targetRef);
  url.searchParams.set("max_findings", String(maxFindings));
  const controller = new AbortController;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (res.status === 400) {
      const body = await res.text();
      let message = body.slice(0, 500);
      try {
        const parsed = JSON.parse(body);
        if (typeof parsed.error === "string")
          message = parsed.error;
      } catch {}
      return { status: "config_error", message };
    }
    if (!res.ok) {
      const body = await res.text();
      emitAnnotation("warning", `Gateway returned ${res.status} for /v1/preflight/deploy: ${body.slice(0, 200)}`);
      return { status: "unreachable" };
    }
    const envelope = await res.json();
    return { status: "ok", envelope };
  } catch (e) {
    emitAnnotation("warning", `Nimbus Gateway unreachable at ${gatewayUrl}: ${e instanceof Error ? e.message : String(e)}`);
    return { status: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}
async function main() {
  const service = getInput("service");
  if (service === "") {
    emitAnnotation("error", "missing required input: service");
    process.exit(1);
  }
  const targetRef = getInput("target-ref");
  if (targetRef === "") {
    emitAnnotation("error", "missing required input: target-ref");
    process.exit(1);
  }
  const gatewayUrl = getInput("gateway-url") || "http://localhost:7474";
  const mode = parseMode(getInput("mode"));
  const maxFindings = getIntInput("max-findings", 10);
  const timeoutMs = getIntInput("timeout-ms", 1e4);
  const allowGatewayFailure = getBooleanInput("allow-gateway-failure");
  const fetched = await fetchEnvelope(gatewayUrl, service, targetRef, maxFindings, timeoutMs);
  if (fetched.status === "config_error") {
    emitAnnotation("error", `Nimbus preflight refused the request: ${fetched.message}`);
    const code = configErrorExitCode(mode);
    setOutput("verdict", code === 1 ? "block" : "ok");
    setOutput("result-json", "{}");
    process.exit(code);
  }
  if (fetched.status === "unreachable") {
    const code = decideExitCode({
      verdict: "ok",
      mode,
      unreachable: true,
      allowGatewayFailure
    });
    const nonBlockVerdict = mode === "off" ? "ok" : "warn";
    setOutput("verdict", code === 1 ? "block" : nonBlockVerdict);
    setOutput("result-json", "{}");
    process.exit(code);
  }
  const env = sanitizeEnvelope(fetched.envelope);
  writeJobSummary(renderJobSummary(env));
  for (const ann of renderAnnotations(env, mode)) {
    const msg = ann.url ? `${ann.message} — ${ann.url}` : ann.message;
    emitAnnotation(ann.level, msg);
  }
  setOutput("verdict", env.verdict === "warn" && mode === "block" ? "block" : env.verdict);
  setOutput("incident-count", String(env.checks.active_p1_incidents.count));
  setOutput("failing-ci-count", String(env.checks.failing_ci_runs.count));
  setOutput("merge-conflict-count", String(env.checks.merge_conflicts.count));
  setOutput("result-json", JSON.stringify(env));
  const code = decideExitCode({
    verdict: env.verdict,
    mode,
    unreachable: false,
    allowGatewayFailure
  });
  process.exit(code);
}
if (__require.main == __require.module) {
  await main();
}
export {
  getBooleanInput,
  getInput,
  getIntInput,
  main,
  parseMode,
  safeString,
  sanitizeEnvelope
};
