import { expect, test } from "bun:test";
import { startMetricsServer } from "../ipc/metrics-server.ts";
import { asPlatformInitError } from "./index.ts";
import { explainTakenPort, namingTheTakenPort } from "./port-in-use.ts";
import { explainStartFailure } from "./start-failure.ts";

const RUN = { socketPath: "/run/nimbus.sock", dataDir: "data" };
const noDb = (): never => {
  throw new Error("not read");
};

/** What the owner sees: the platform setup wraps an error first, then the start explains it. */
const said = (err: unknown): unknown => explainStartFailure(asPlatformInitError(err), RUN);

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return undefined;
}

test("a taken port is one sentence with the port and its setting: Bun.listen and Bun.serve", () => {
  const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    const { port } = taken;
    const lan = thrownBy(() =>
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(),
    );
    const chosen = { what: "LAN access", port, setting: "[lan] port in nimbus.toml" };
    expect(said(explainTakenPort(lan, chosen))).toBe(
      `LAN access cannot start: another program already uses port ${port}. Stop that program, or choose another port with [lan] port in nimbus.toml.`,
    );
    const metrics = thrownBy(() =>
      namingTheTakenPort({ what: "The metrics server", port, setting: "NIMBUS_METRICS_PORT" }, () =>
        startMetricsServer(noDb, port).stop(),
      ),
    );
    expect(said(metrics)).toContain(`port ${port}. Stop that program`);
    expect(said(metrics)).toContain("NIMBUS_METRICS_PORT");
  } finally {
    taken.stop(true);
  }
});

test("any other error is passed on, and a free port gives what listens", () => {
  const other = new Error("no");
  const chosen = { what: "X", port: 1, setting: "Y" };
  expect(explainTakenPort(other, chosen)).toBe(other);
  expect(explainTakenPort("text", chosen)).toBe("text");
  expect(namingTheTakenPort(chosen, () => 7)).toBe(7);
});
