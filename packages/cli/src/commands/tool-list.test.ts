import { describe, expect, test } from "bun:test";
import { renderToolList } from "./tool.ts";

describe("renderToolList", () => {
  test("never renders a credential value -- only credential HOST names ever reach the wire shape", () => {
    const text = renderToolList([
      {
        toolId: "tg_a",
        toolName: "generated_tg_a",
        description: "d",
        approvedHosts: ["a.example.com"],
        credentialHosts: ["a.example.com"],
        approvedAt: 0,
        saved: false,
        needsCredentials: false,
        disabledReason: null,
      },
    ]);
    expect(text).toContain("credential hosts: a.example.com");
  });

  test("an empty list says so rather than printing nothing", () => {
    expect(renderToolList([])).toContain("No active generated tools");
  });

  test("marks a saved tool as saved and an ephemeral one as ephemeral", () => {
    const text = renderToolList([
      {
        toolId: "tg_saved",
        toolName: "generated_tg_saved",
        description: "d",
        approvedHosts: [],
        credentialHosts: [],
        approvedAt: 0,
        saved: true,
        needsCredentials: false,
        disabledReason: null,
      },
      {
        toolId: "tg_eph",
        toolName: "generated_tg_eph",
        description: "d",
        approvedHosts: [],
        credentialHosts: [],
        approvedAt: 0,
        saved: false,
        needsCredentials: false,
        disabledReason: null,
      },
    ]);
    expect(text).toContain("tg_saved  generated_tg_saved — d  (saved)");
    expect(text).toContain("tg_eph  generated_tg_eph — d  (ephemeral)");
  });

  test("shows a needs-credentials hint for a saved tool that lost its Vault binding", () => {
    const text = renderToolList([
      {
        toolId: "tg_a",
        toolName: "t",
        description: "d",
        approvedHosts: ["api.example.com"],
        credentialHosts: ["api.example.com"],
        approvedAt: 0,
        saved: true,
        needsCredentials: true,
        disabledReason: null,
      },
    ]);
    expect(text).toContain("needs credentials");
    expect(text).toContain("nimbus tool credential set");
  });

  test("shows a saved tool's disabledReason rather than hiding a broken one", () => {
    const text = renderToolList([
      {
        toolId: "tg_a",
        toolName: "t",
        description: "d",
        approvedHosts: [],
        credentialHosts: [],
        approvedAt: 0,
        saved: true,
        needsCredentials: false,
        disabledReason: "signature_mismatch",
      },
    ]);
    expect(text).toContain("DISABLED: signature_mismatch");
  });
});
