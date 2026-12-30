import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { confirmUnencrypted } from "./connector/auth-appliers-prometheus.ts";
import {
  AUTH_ENV_KEYS,
  runConnector,
  setupConnectorTests,
} from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();
const OK = { ok: true, serviceId: "prometheus", scopesGranted: [], verified: "verified" };
const UNENCRYPTED = new Error(
  "ERR_MONITORING_UNENCRYPTED: The address is not encrypted. To accept that, add --allow-http. Nothing was stored.",
);
const HTTP = "http://10.0.0.5:9090";
const CANCELLED = Symbol.for("clack:cancel");

let savedEnv: NodeJS.ProcessEnv;
const ttyBefore = [process.stdin, process.stdout].map(
  (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
);

beforeEach(() => {
  out.reset();
  savedEnv = { ...process.env };
  for (const k of AUTH_ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  clearFixture();
  for (const [stream, before] of ttyBefore) {
    if (before === undefined) Reflect.deleteProperty(stream, "isTTY");
    else Object.defineProperty(stream, "isTTY", before);
  }
});

type Run = { calls: Record<string, unknown>[]; questions: number; error: string | null };

async function signIn(
  args: string[],
  setup: { replies?: unknown[]; answer?: boolean | symbol; terminal?: boolean } = {},
): Promise<Run> {
  for (const [stream] of ttyBefore) {
    Object.defineProperty(stream, "isTTY", { value: setup.terminal ?? true, configurable: true });
  }
  const mock = createMockIpcClient(setup.replies ?? [OK]);
  let questions = 0;
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: mock.client,
    get clackAnswer(): boolean | symbol {
      questions += 1;
      return setup.answer ?? true;
    },
  });
  let error: string | null = null;
  try {
    await runConnector(["auth", "prometheus", ...args]);
  } catch (err) {
    error = (err as Error).message;
  }
  return { calls: mock.calls.map((c) => c.params as Record<string, unknown>), questions, error };
}

describe("nimbus connector auth prometheus", () => {
  test("every flag reaches the gateway", async () => {
    const run = await signIn([
      ...["--api-base", "https://prom.example/", "--username", "me", "--password", "pw"],
      ...["--alertmanager-url", "https://am.example/", "--alertmanager-token", "am"],
      "--allow-http",
    ]);
    expect(run.error).toBeNull();
    expect(run.calls).toEqual([
      {
        service: "prometheus",
        apiBaseUrl: "https://prom.example",
        username: "me",
        password: "pw",
        alertmanagerUrl: "https://am.example",
        alertmanagerToken: "am",
        allowHttp: true,
      },
    ]);
    expect(out.stdout).toContain("Verified: prometheus");
  });

  test("the address alone is enough", async () => {
    const run = await signIn(["--api-base", "https://prom.example"]);
    expect(run.calls).toEqual([{ service: "prometheus", apiBaseUrl: "https://prom.example" }]);
  });

  test("the environment is read for what no flag gives", async () => {
    process.env["NIMBUS_PROMETHEUS_URL"] = "https://prom.example/";
    process.env["NIMBUS_PROMETHEUS_TOKEN"] = "tok";
    process.env["NIMBUS_ALERTMANAGER_URL"] = "https://am.example";
    process.env["NIMBUS_ALERTMANAGER_USERNAME"] = "am-me";
    process.env["NIMBUS_ALERTMANAGER_PASSWORD"] = "am-pw";
    expect((await signIn([])).calls).toEqual([
      {
        service: "prometheus",
        apiBaseUrl: "https://prom.example",
        personalAccessToken: "tok",
        alertmanagerUrl: "https://am.example",
        alertmanagerUsername: "am-me",
        alertmanagerPassword: "am-pw",
      },
    ]);
  });

  test("a user name on the command line is joined by the password of the environment, not by its token", async () => {
    process.env["NIMBUS_PROMETHEUS_TOKEN"] = "tok";
    process.env["NIMBUS_PROMETHEUS_USERNAME"] = "other";
    process.env["NIMBUS_PROMETHEUS_PASSWORD"] = "pw";
    const base = ["--api-base", "https://prom.example"];
    expect((await signIn([...base, "--username", "me"])).calls[0]).toEqual({
      service: "prometheus",
      apiBaseUrl: "https://prom.example",
      username: "me",
      password: "pw",
    });
    expect((await signIn([...base, "--token", "flag"])).calls[0]).toEqual({
      service: "prometheus",
      apiBaseUrl: "https://prom.example",
      personalAccessToken: "flag",
    });
  });

  test("without an address nothing is asked of the gateway", async () => {
    const run = await signIn([]);
    expect(run.error).toContain("--api-base");
    expect(run.error).toContain("NIMBUS_PROMETHEUS_URL");
    expect(run.calls).toEqual([]);
  });

  test("the help names every flag and variable", async () => {
    await runConnector(["auth", "prometheus", "--help"]);
    for (const flag of ["--api-base", "--token", "--username", "--password", "--allow-http"]) {
      expect(out.stdout).toContain(flag);
    }
    for (const part of ["url", "token", "username", "password"]) {
      expect(out.stdout).toContain(`--alertmanager-${part}`);
      expect(out.stdout).toContain(`NIMBUS_PROMETHEUS_${part.toUpperCase()}`);
      expect(out.stdout).toContain(`NIMBUS_ALERTMANAGER_${part.toUpperCase()}`);
    }
  });
});

describe("an address without encryption", () => {
  test("yes repeats the sign-in once, with the owner's answer", async () => {
    const run = await signIn(["--api-base", HTTP], { replies: [UNENCRYPTED, OK] });
    const first = { service: "prometheus", apiBaseUrl: HTTP };
    expect(run).toEqual({
      calls: [first, { ...first, allowHttp: true }],
      questions: 1,
      error: null,
    });
  });

  test.each([false, CANCELLED])(
    "no, Esc and Ctrl+C store nothing and fail (%p)",
    async (answer) => {
      const run = await signIn(["--api-base", HTTP], { replies: [UNENCRYPTED], answer });
      expect(run.calls).toHaveLength(1);
      expect(run.error).toBe("Not connected. Nothing was stored.");
    },
  );

  test("without a terminal it asks nothing and names the flag", async () => {
    const run = await signIn(["--api-base", HTTP], { replies: [UNENCRYPTED], terminal: false });
    expect([run.calls.length, run.questions]).toEqual([1, 0]);
    expect(run.error).toContain("--allow-http");
    expect(run.error).not.toContain("ERR_");
  });

  test("another refusal is not a question", async () => {
    const refused = new Error("prometheus rejected the credential (HTTP 401). Nothing was stored.");
    const run = await signIn(["--api-base", HTTP], { replies: [refused] });
    expect(run).toMatchObject({ questions: 0, error: refused.message });
  });

  test("the question says what can happen, with no preselected", async () => {
    const asked: unknown[] = [];
    await confirmUnencrypted(async (options) => {
      asked.push(options);
      return true;
    });
    expect(asked).toEqual([
      {
        message:
          "This address is not encrypted. Others on the same network could read the alerts, invent some or hide some. Connect anyway?",
        initialValue: false,
      },
    ]);
  });
});
