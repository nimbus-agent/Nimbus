import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lintWorkflow, makeBashChecker } from "../../../../scripts/audit/workflow-lint.ts";
import {
  CHECKOUT_ACTION,
  DOWNLOAD_ARTIFACT_ACTION,
  REGISTRY_ACTION_PATH,
  ROOT_KEY_SECRET,
  SCORES_ARTIFACT,
  SCORES_DIR,
  UPLOAD_ARTIFACT_ACTION,
} from "./registry-templates/workflows.ts";
import {
  checkoutStep,
  GATEWAY_PATH,
  job,
  runLines,
  setupRegistryMaintainGithubTests,
  steps,
  usesStep,
  workflow,
} from "./testing/registry-maintain.github.test-helpers.ts";

const { initGithub } = setupRegistryMaintainGithubTests();

describe("registry maintain init --github", () => {
  test.each([
    ["checkout", `${CHECKOUT_ACTION} # v`],
    ["upload-artifact", UPLOAD_ARTIFACT_ACTION],
    ["download-artifact", DOWNLOAD_ARTIFACT_ACTION],
  ])("the %s pin is one this repository's own workflows use", (_what, pinned) => {
    expect(pinned).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40} # v/);
    const workflows = join(import.meta.dir, "..", "..", "..", "..", ".github", "workflows");
    const own = readdirSync(workflows).filter((f) => f.endsWith(".yml"));
    expect(own.some((f) => readFileSync(join(workflows, f), "utf8").includes(pinned))).toBe(true);
  });

  test("lintWorkflow finds nothing in either workflow, bash syntax included where bash runs", async () => {
    const { dir } = await initGithub();
    const bash = makeBashChecker() ?? undefined;
    for (const name of ["registry-check.yml", "registry-liveness.yml", "registry-sign.yml"]) {
      expect(lintWorkflow(name, workflow(dir, name).text, bash)).toEqual([]);
    }
  });

  test("the check workflow: pull_request, read-only, no environment, full history, no credentials", async () => {
    const { dir } = await initGithub();
    const { doc } = workflow(dir, "registry-check.yml");
    expect(doc["on"]).toEqual({ pull_request: { branches: ["main"] } });
    expect(doc["permissions"]).toEqual({ contents: "read" });
    expect(doc["concurrency"]).toBeUndefined();
    expect(Object.keys(doc["jobs"] as object)).toEqual(["check"]);
    expect(job(doc, "check")["environment"]).toBeUndefined();
    expect(job(doc, "check")["permissions"]).toBeUndefined();
    // The action finds the pull request's merge base, which a depth-1 checkout cannot.
    expect(checkoutStep(doc, "check").with?.["fetch-depth"]).toBe(0);
    expect(checkoutStep(doc, "check").with?.["persist-credentials"]).toBe(false);
    const action = steps(doc, "check").find((s) => s.uses?.startsWith(REGISTRY_ACTION_PATH));
    // The check job runs the pull request's eval suites, so it holds no token at all (R8);
    // build provenance is left to the sign job.
    expect(action?.with).toEqual({ mode: "check", "nimbus-gateway": GATEWAY_PATH });
  });

  test("the check job holds no secret or token and sets up the gateway before the check", async () => {
    const { dir } = await initGithub();
    const { text, doc } = workflow(dir, "registry-check.yml");
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("github.token");
    expect(job(doc, "check")["timeout-minutes"]).toBe(20);
    const names = steps(doc, "check").map((s) => s.name);
    const check = names.indexOf("Check");
    for (const before of ["Set up the sandbox", "Download the Nimbus gateway"]) {
      expect(names.indexOf(before)).toBeGreaterThan(-1);
      expect(names.indexOf(before)).toBeLessThan(check);
    }
  });

  test("the sign workflow: push to main + dispatch, environment, write, serialised, keeps credentials", async () => {
    const { dir } = await initGithub();
    const { doc } = workflow(dir, "registry-sign.yml");
    expect(doc["on"]).toEqual({ push: { branches: ["main"] }, workflow_dispatch: null });
    expect(doc["permissions"]).toEqual({ contents: "write" });
    expect(doc["concurrency"]).toEqual({ group: "registry-sign", "cancel-in-progress": false });
    expect(Object.keys(doc["jobs"] as object)).toEqual(["score", "sign"]);
    expect(job(doc, "sign")["needs"]).toBe("score");
    expect(job(doc, "sign")["environment"]).toBe("registry-signing");
    // The action pushes gh-pages with the token the checkout persisted.
    const checkout = checkoutStep(doc, "sign");
    expect(checkout.with?.["persist-credentials"]).toBeUndefined();
    // The sign mode fetches main and gh-pages itself and needs no history.
    expect(checkout.with?.["fetch-depth"]).toBeUndefined();
    const action = steps(doc, "sign").find((s) => s.uses?.startsWith(REGISTRY_ACTION_PATH));
    expect(action?.with).toEqual({
      mode: "sign",
      "default-branch": "main",
      "root-key": `\${{ secrets.${ROOT_KEY_SECRET} }}`,
      "github-token": `\${{ github.token }}`,
      // The downloaded artifact's file, outside the checkout.
      scores: `\${{ runner.temp }}/registry-scores/scores.json`,
    });
  });

  test("the sign job downloads the score job's scores.json before signing", async () => {
    const { dir } = await initGithub();
    const { doc } = workflow(dir, "registry-sign.yml");
    const download = usesStep(doc, "sign", "actions/download-artifact@");
    expect(download.uses).toBe(DOWNLOAD_ARTIFACT_ACTION.split(" #")[0]);
    expect(download.with).toEqual({ name: SCORES_ARTIFACT, path: SCORES_DIR });
    // Extracted under the runner's temp dir, never into the checkout (whose .git/ the score job's
    // artifact could otherwise write into, in the job holding the root key).
    expect(SCORES_DIR).toBe(`\${{ runner.temp }}/registry-scores`);
    // The sign action reads exactly the file the download put there.
    expect(usesStep(doc, "sign", REGISTRY_ACTION_PATH).with?.["scores"]).toBe(
      `${SCORES_DIR}/scores.json`,
    );
    const all = steps(doc, "sign");
    expect(all.indexOf(download)).toBeLessThan(
      all.indexOf(usesStep(doc, "sign", REGISTRY_ACTION_PATH)),
    );
    // No extension code, and no shell at all, runs in the job that holds the key.
    expect(runLines(doc, "sign")).toEqual([]);
  });

  test("no step of the sign job extracts an artifact into the workspace", async () => {
    const { dir } = await initGithub();
    const { doc } = workflow(dir, "registry-sign.yml");
    // Any action that unpacks artifacts or caches writes files somewhere; in the job that holds the
    // root key, that must be the runner's temp dir, never the checkout.
    const writers = steps(doc, "sign").filter((s) =>
      /^actions\/(?:download-artifact|cache)(?:\/restore)?@/.test(s.uses ?? ""),
    );
    expect(writers.length).toBeGreaterThan(0);
    for (const s of writers) {
      const path = String(s.with?.["path"] ?? "");
      expect(path.startsWith(`\${{ runner.temp }}/`)).toBe(true);
      expect(path).not.toContain("..");
      expect(path).not.toContain("github.workspace");
    }
  });

  test("the score job: no environment, read-only, no persisted credentials, no secret or token", async () => {
    const { dir } = await initGithub();
    const { doc } = workflow(dir, "registry-sign.yml");
    const score = job(doc, "score");
    expect(score["runs-on"]).toBe("ubuntu-24.04");
    expect(score["timeout-minutes"]).toBe(20);
    expect(score["environment"]).toBeUndefined();
    expect(score["needs"]).toBeUndefined();
    expect(score["permissions"]).toEqual({ contents: "read" });
    expect(checkoutStep(doc, "score").with?.["persist-credentials"]).toBe(false);
    const text = JSON.stringify(score);
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("github.token");
    expect(usesStep(doc, "score", REGISTRY_ACTION_PATH).with).toEqual({
      mode: "score",
      "default-branch": "main",
      "nimbus-gateway": GATEWAY_PATH,
    });
    const upload = usesStep(doc, "score", "actions/upload-artifact@");
    expect(upload.uses).toBe(UPLOAD_ARTIFACT_ACTION.split(" #")[0]);
    expect(upload.with).toEqual({
      name: SCORES_ARTIFACT,
      path: "scores.json",
      "if-no-files-found": "error",
    });
    const all = steps(doc, "score");
    expect(all.indexOf(usesStep(doc, "score", REGISTRY_ACTION_PATH))).toBeLessThan(
      all.indexOf(upload),
    );
  });

  test.each([
    ["registry-sign.yml", "score"],
    ["registry-check.yml", "check"],
  ])("%s %s: sudo for system changes, the smoke probe as the runner user", async (file, name) => {
    const { dir } = await initGithub();
    const lines = runLines(workflow(dir, file).doc, name);
    for (const line of [
      "sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o Acquire::Retries=3 update -qq < /dev/null",
      "sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o Acquire::Retries=3 install -y -qq bubblewrap < /dev/null",
      "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0",
      "sudo sysctl -w kernel.unprivileged_userns_clone=1 || true",
    ]) {
      expect(lines).toContain(line);
    }
    const probes = lines.filter((l) => l.includes("--unshare-user"));
    expect(probes).toHaveLength(1);
    const probe = probes[0] ?? "";
    // Root bypasses the userns restriction, so a probe under sudo would be a false green.
    expect(probe).not.toContain("sudo");
    expect(probe.startsWith("bwrap --unshare-user ")).toBe(true);
    for (const part of [
      "--unshare-net",
      "--ro-bind /usr /usr",
      "--ro-bind /etc /etc",
      "--ro-bind /lib /lib",
      "--proc /proc",
      "--dev /dev",
      "/usr/bin/true",
      `"\${lib64[@]}"`,
    ]) {
      expect(probe).toContain(part);
    }
    expect(lines.some((l) => l.includes("--ro-bind /lib64 /lib64"))).toBe(true);
  });

  test.each([
    ["registry-sign.yml", "score"],
    ["registry-check.yml", "check"],
  ])(
    "%s %s: downloads the pinned version's gateway, verifies only its line",
    async (file, name) => {
      const { dir } = await initGithub();
      const lines = runLines(workflow(dir, file).doc, name);
      const joined = lines.join("\n");
      const base = "https://github.com/nimbus-agent/Nimbus/releases/download/v9.9.9";
      expect(joined).toContain(base);
      expect(joined).toContain("nimbus-gateway-linux-x64");
      expect(joined).toContain("SHA256SUMS");
      const grep = lines.indexOf(
        "grep -E '^[0-9a-f]{64}  nimbus-gateway-linux-x64$' SHA256SUMS > CHECKSUM.txt",
      );
      const count = lines.indexOf('test "$(wc -l < CHECKSUM.txt)" -eq 1');
      const verify = lines.indexOf("sha256sum -c CHECKSUM.txt");
      const chmod = lines.indexOf("chmod +x nimbus-gateway-linux-x64");
      expect(grep).toBeGreaterThan(-1);
      expect(count).toBeGreaterThan(grep);
      expect(verify).toBeGreaterThan(count);
      expect(chmod).toBeGreaterThan(verify);
      // Checking the whole file fails on every asset this job did not download.
      expect(joined).not.toContain("sha256sum -c SHA256SUMS");
    },
  );
});
