import { describe, expect, test } from "bun:test";
import { PanicLatch } from "../panic/panic-latch.ts";
import { ChatopsService } from "./chatops-service.ts";
import type { ChatTransport } from "./transport/transport.ts";
import type { ChatMessage, ChatPlatform } from "./types.ts";

class FakeTransport implements ChatTransport {
  starts = 0;
  stops = 0;
  private up = false;
  private handler?: (m: ChatMessage) => Promise<void>;
  constructor(
    readonly platform: ChatPlatform,
    /** A lifecycle step that REJECTS (after counting the call) instead of succeeding. */
    private readonly failures: { readonly start?: Error; readonly stop?: Error } = {},
  ) {}
  onMessage(h: (m: ChatMessage) => Promise<void>): void {
    this.handler = h;
  }
  connected(): boolean {
    return this.up;
  }
  async start(): Promise<void> {
    this.starts++;
    if (this.failures.start !== undefined) throw this.failures.start;
    this.up = true;
  }
  async stop(): Promise<void> {
    this.stops++;
    if (this.failures.stop !== undefined) throw this.failures.stop;
    this.up = false;
  }
  async deliver(m: ChatMessage): Promise<void> {
    await this.handler?.(m);
  }
}

function makeService() {
  const slack = new FakeTransport("slack");
  const teams = new FakeTransport("teams");
  const handled: ChatMessage[] = [];
  const svc = new ChatopsService({
    enabled: true,
    transports: [slack, teams],
    handleMessage: async (m) => {
      handled.push(m);
    },
    channelsForPlatform: (p) => (p === "slack" ? 2 : 1),
    testParse: (text) => ({ kind: "read", query: text }),
    nowMs: () => 4_242,
  });
  return { svc, slack, teams, handled };
}

function serviceWith(transports: readonly ChatTransport[]): ChatopsService {
  return new ChatopsService({
    enabled: true,
    transports,
    handleMessage: async () => {},
    channelsForPlatform: () => 0,
    testParse: (text) => ({ kind: "read", query: text }),
  });
}

const msg: ChatMessage = {
  platform: "slack",
  channelId: "C1",
  userId: "U1",
  text: "@nimbus hi",
  ts: "1.1",
  addressedToBot: true,
};

describe("ChatopsService", () => {
  test("status reflects transport connected() + channel counts", async () => {
    const { svc, slack } = makeService();
    let s = svc.status();
    expect(s.enabled).toBe(true);
    expect(s.platforms).toEqual([
      { name: "slack", connected: false, channels: 2 },
      { name: "teams", connected: false, channels: 1 },
    ]);
    expect(s.lastEventAt).toBeUndefined();

    await svc.start();
    s = svc.status();
    expect(s.platforms[0]?.connected).toBe(true);
    expect(slack.connected()).toBe(true);
  });

  test("start()/stop() call each transport once", async () => {
    const { svc, slack, teams } = makeService();
    await svc.start();
    await svc.start(); // idempotent
    expect(slack.starts).toBe(1);
    expect(teams.starts).toBe(1);
    await svc.stop();
    expect(slack.stops).toBe(1);
    expect(teams.stops).toBe(1);
  });

  test("a transport that fails to start leaves the service stopped and retryable", async () => {
    const slack = new FakeTransport("slack");
    const teams = new FakeTransport("teams");
    let failTeams = true;
    const original = teams.start.bind(teams);
    teams.start = async () => {
      if (failTeams) throw new Error("tokens not provisioned");
      await original();
    };
    const svc = serviceWith([slack, teams]);
    await expect(svc.start()).rejects.toThrow("tokens not provisioned");
    expect(svc.isRunning()).toBe(false);
    expect(slack.connected()).toBe(false); // the one this attempt brought up is down again
    failTeams = false;
    await svc.start();
    expect(svc.isRunning()).toBe(true);
    expect(slack.connected()).toBe(true);
    expect(teams.connected()).toBe(true);
  });

  test("isRunning() is true between start() and stop() (`nimbus panic` step 2 reads it)", async () => {
    const { svc } = makeService();
    expect(svc.isRunning()).toBe(false);
    await svc.start();
    expect(svc.isRunning()).toBe(true);
    await svc.stop();
    expect(svc.isRunning()).toBe(false);
  });

  test("delivered message reaches handleMessage and stamps lastEventAt", async () => {
    const { svc, slack, handled } = makeService();
    await svc.start();
    await slack.deliver(msg);
    expect(handled).toEqual([msg]);
    expect(svc.status().lastEventAt).toBe(4_242);
  });

  test("testParse delegates", () => {
    const { svc } = makeService();
    expect(svc.testParse("who's on call?")).toEqual({ kind: "read", query: "who's on call?" });
  });

  // start() is sequential on purpose (the S9382 suppression on its loop): a concurrent start would
  // bring a later transport live even though start() reports failure.
  test("start() fails fast: a failed start keeps later transports from starting", async () => {
    const slack = new FakeTransport("slack", { start: new Error("socket open failed") });
    const teams = new FakeTransport("teams");
    const svc = serviceWith([slack, teams]);
    await expect(svc.start()).rejects.toThrow("socket open failed");
    expect(slack.starts).toBe(1);
    expect(teams.starts).toBe(0);
    expect(teams.connected()).toBe(false);
  });

  // stop() is concurrent on purpose: a transport that fails to stop must not leave the others
  // running, and the failure is still reported.
  test("stop() stops every transport even if an earlier one fails, and rejects", async () => {
    const slack = new FakeTransport("slack", { stop: new Error("close failed") });
    const teams = new FakeTransport("teams");
    const svc = serviceWith([slack, teams]);
    await svc.start();
    await expect(svc.stop()).rejects.toThrow("close failed");
    expect(slack.stops).toBe(1);
    expect(teams.stops).toBe(1);
    expect(teams.connected()).toBe(false);
  });
});

describe("ChatopsService under the panic latch", () => {
  function latched(transports: readonly ChatTransport[], panicLatch: PanicLatch): ChatopsService {
    return new ChatopsService({
      enabled: true,
      transports,
      handleMessage: async () => {},
      channelsForPlatform: () => 0,
      testParse: (text) => ({ kind: "read", query: text }),
      panicLatch,
    });
  }

  test("a tripped latch refuses start() with panic_latched and starts no transport", async () => {
    const slack = new FakeTransport("slack");
    const latch = new PanicLatch();
    latch.trip();
    const svc = latched([slack], latch);
    await expect(svc.start()).rejects.toThrow("panic_latched");
    expect(slack.starts).toBe(0);
    // Still refused on a second try: start() never recorded itself as started.
    await expect(svc.start()).rejects.toThrow("panic_latched");
  });

  test("after stop(), a latch tripped while running refuses the restart", async () => {
    const slack = new FakeTransport("slack");
    const latch = new PanicLatch();
    const svc = latched([slack], latch);
    await svc.start();
    latch.trip();
    await svc.stop();
    await expect(svc.start()).rejects.toThrow("panic_latched");
    expect(slack.starts).toBe(1);
    expect(slack.connected()).toBe(false);
  });

  test("a latch tripped while an earlier transport starts keeps later transports down", async () => {
    const latch = new PanicLatch();
    const slack = new FakeTransport("slack");
    const teams = new FakeTransport("teams");
    const original = slack.start.bind(slack);
    slack.start = async () => {
      await original();
      latch.trip(); // panic lands during start()'s await
    };
    const svc = latched([slack, teams], latch);
    await expect(svc.start()).rejects.toThrow("panic_latched");
    expect(teams.starts).toBe(0);
    // The transport that came up under the latch is taken down again, and nothing reads as running.
    expect(slack.connected()).toBe(false);
    expect(svc.isRunning()).toBe(false);
  });

  test("a latch tripped mid-start with no stop() leaves every transport down and isRunning() false", async () => {
    const latch = new PanicLatch();
    const slack = new FakeTransport("slack");
    const teams = new FakeTransport("teams");
    const original = teams.start.bind(teams);
    teams.start = async () => {
      await original();
      latch.trip();
    };
    const svc = latched([slack, teams], latch);
    await expect(svc.start()).rejects.toThrow("panic_latched");
    expect(slack.connected()).toBe(false);
    expect(teams.connected()).toBe(false);
    expect(svc.isRunning()).toBe(false);
  });

  /** A slack transport whose start() resolves only when `release()` is called. */
  function heldStart(slack: FakeTransport): { release: () => void; entered: Promise<void> } {
    let release = (): void => {};
    let enter = (): void => {};
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const original = slack.start.bind(slack);
    slack.start = async () => {
      enter();
      await gate;
      await original();
    };
    return { release, entered };
  }

  test("panic (latch, then stop) while a transport's start is in flight leaves it stopped", async () => {
    const latch = new PanicLatch();
    const slack = new FakeTransport("slack");
    const teams = new FakeTransport("teams");
    const held = heldStart(slack);
    const svc = latched([slack, teams], latch);
    const starting = svc.start();
    await held.entered;
    latch.trip();
    await svc.stop(); // runs slack.stop() BEFORE slack.start() completes
    held.release();
    await expect(starting).rejects.toThrow("panic_latched");
    expect(slack.connected()).toBe(false);
    expect(teams.starts).toBe(0);
    expect(svc.isRunning()).toBe(false);
  });

  test("a plain stop() while a transport's start is in flight leaves it stopped and starts no later one", async () => {
    const slack = new FakeTransport("slack");
    const teams = new FakeTransport("teams");
    const held = heldStart(slack);
    const svc = latched([slack, teams], new PanicLatch());
    const starting = svc.start();
    await held.entered;
    await svc.stop();
    held.release();
    await starting;
    expect(slack.connected()).toBe(false);
    expect(teams.starts).toBe(0);
    expect(svc.isRunning()).toBe(false);
  });

  test("stop() then a new start() during the first start: the newer start owns the transports", async () => {
    const slack = new FakeTransport("slack");
    const teams = new FakeTransport("teams");
    const held = heldStart(slack);
    const svc = latched([slack, teams], new PanicLatch());
    const first = svc.start();
    await held.entered;
    await svc.stop();
    const second = svc.start(); // waits on the same held slack start
    held.release();
    await Promise.all([first, second]);
    expect(slack.connected()).toBe(true);
    expect(teams.connected()).toBe(true);
    expect(teams.starts).toBe(1);
    expect(svc.isRunning()).toBe(true);
  });
});
