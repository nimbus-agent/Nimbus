import { describe, expect, test } from "bun:test";

import type { NetSocketHandlers } from "../net-forward-host.ts";
import { startProbeConnect } from "./start-probe.ts";

function recorder(): { handlers: NetSocketHandlers; events: string[] } {
  const events: string[] = [];
  const handlers: NetSocketHandlers = {
    data: (chunk) => events.push(`data ${new TextDecoder().decode(chunk)}`),
    drain: () => events.push("drain"),
    end: () => events.push("end"),
    close: () => events.push("close"),
  };
  return { handlers, events };
}

describe("the start probe's stand-in for a real connection", () => {
  test("takes a request whole and answers it with the byte the probe waits for", async () => {
    const socket = await startProbeConnect();
    const { handlers, events } = recorder();
    socket.setHandlers(handlers);
    expect(socket.write(new Uint8Array(7))).toBe(7);
    expect(events).toEqual(["data K"]);
  });

  test("a request sent before anyone listens is taken and never answered later", async () => {
    const socket = await startProbeConnect();
    expect(socket.write(new Uint8Array(3))).toBe(3);
    const { handlers, events } = recorder();
    socket.setHandlers(handlers);
    expect(events).toEqual([]);
  });

  test("pausing, resuming, half-closing and closing send nothing back", async () => {
    const socket = await startProbeConnect();
    const { handlers, events } = recorder();
    socket.setHandlers(handlers);
    socket.pause();
    socket.resume();
    socket.shutdownWrite();
    socket.close();
    expect(events).toEqual([]);
  });

  test("each connection answers its own listener", async () => {
    const [first, second] = await Promise.all([startProbeConnect(), startProbeConnect()]);
    const a = recorder();
    const b = recorder();
    first.setHandlers(a.handlers);
    second.setHandlers(b.handlers);
    second.write(new Uint8Array(1));
    expect(a.events).toEqual([]);
    expect(b.events).toEqual(["data K"]);
  });
});
