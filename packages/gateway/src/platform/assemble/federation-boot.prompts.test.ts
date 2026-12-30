import { afterEach, describe, expect, test } from "bun:test";
import {
  RAISE_TEAM_REQUEST,
  resetTeamRequests,
} from "../../federation/testing/team-requests.test-helpers.ts";
import { bindFederationPrompts } from "./federation-boot.ts";
import type { KindNotifier } from "./owner-prompt-send.ts";

afterEach(resetTeamRequests);

/** Notes each prompt with the kind of connection it was sent to. */
function recorder() {
  const sent: Array<{ kind: string; method: string; params: unknown }> = [];
  const ipc: KindNotifier = {
    notifyKind: (kind, method, params) => {
      sent.push({ kind, method, params });
      return 1;
    },
  };
  return { sent, ipc };
}

describe("bindFederationPrompts", () => {
  test.each(Object.entries(RAISE_TEAM_REQUEST))(
    "%s goes to the terminal and the desktop app, the same to both",
    (method, raise) => {
      const { sent, ipc } = recorder();
      bindFederationPrompts(ipc, {} as never);
      void raise(5_000);
      expect(sent.map((s) => [s.kind, s.method])).toEqual([
        ["cli", method],
        ["ui", method],
      ]);
      expect(sent[0]?.params).toMatchObject({ requestId: expect.any(String) });
      expect(sent[1]?.params).toEqual(sent[0]?.params);
    },
  );

  test("a federation that did not boot binds nothing", () => {
    const { sent, ipc } = recorder();
    bindFederationPrompts(ipc, undefined);
    for (const raise of Object.values(RAISE_TEAM_REQUEST)) void raise(5_000);
    expect(sent).toEqual([]);
  });
});
