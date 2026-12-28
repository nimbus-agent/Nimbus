import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");

import {
  callMock,
  workflowDeleteMock,
  workflowRunMock,
  workflowSaveMock,
} from "../../src/ipc/__mocks__/client";
import { Workflows } from "../../src/pages/Workflows";
import { useNimbusStore } from "../../src/store";

const QUERY_STEP = {
  kind: "query",
  label: "old-mail",
  query: { service: "gmail", type: "email", select: "external_id", limit: 5 },
};

function workflow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "wf-1",
    name: "Deploy",
    description: null,
    steps_json: JSON.stringify([{ run: "Tag main" }]),
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

async function renderWith(rows: unknown[]): Promise<void> {
  callMock.mockImplementation(async (method: string) => {
    if (method === "workflow.list") return { workflows: rows };
    throw new Error(`unexpected method: ${method}`);
  });
  render(
    <MemoryRouter>
      <Workflows />
    </MemoryRouter>,
  );
  await screen.findByRole("button", { name: "Edit workflow Deploy" });
}

function openEdit(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Edit workflow Deploy" }));
  return screen.getByRole("dialog", { name: "Save workflow" });
}

async function click(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

function savedSteps(): unknown {
  const arg = workflowSaveMock.mock.calls[0]?.[0] as { stepsJson: string } | undefined;
  return arg === undefined ? undefined : JSON.parse(arg.stepsJson);
}

beforeEach(() => {
  callMock.mockReset();
  workflowSaveMock.mockReset();
  workflowSaveMock.mockResolvedValue({ id: "wf-1" });
  workflowDeleteMock.mockReset();
  workflowRunMock.mockReset();
  useNimbusStore.setState({ connectionState: "connected" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Workflows — what Save keeps", () => {
  it("gives a workflow made with the CLI back unchanged", async () => {
    const steps = [
      { run: "Summarise", label: "sum", continueOnError: true },
      QUERY_STEP,
      { kind: "run", run: "Post it", when: [{ count: "old-mail", gt: 0 }] },
    ];
    await renderWith([workflow({ steps_json: JSON.stringify(steps) })]);
    openEdit();
    expect(screen.getByLabelText("Step 1 prompt")).toHaveValue("Summarise");
    expect(screen.getByLabelText("Step 3 prompt")).toHaveValue("Post it");
    await click("Save");
    expect(savedSteps()).toEqual(steps);
  });

  it.each([
    ["a prompt step is empty", "Step 1 prompt", "  ", "Step 1 has no prompt."],
    ["the JSON does not parse", "Step 2 (JSON)", "{oops", "Step 2 is not valid JSON."],
    ["the JSON is not an object", "Step 2 (JSON)", "[1]", "Step 2 is not a JSON object."],
    [
      "a JSON step could never run",
      "Step 2 (JSON)",
      '{"tool":"github.tag"}',
      "Step 2 has no prompt and no kind, so it would never run.",
    ],
    ["a JSON prompt step is empty", "Step 2 (JSON)", '{"kind":"run"}', "Step 2 has no prompt."],
  ])("sends nothing when %s", async (_label, field, value, message) => {
    await renderWith([workflow({ steps_json: JSON.stringify([{ run: "Tag main" }, QUERY_STEP]) })]);
    const dialog = openEdit();
    fireEvent.change(screen.getByLabelText(field), { target: { value } });
    await click("Save");
    expect(within(dialog).getByText(message)).toBeInTheDocument();
    expect(workflowSaveMock).not.toHaveBeenCalled();
  });

  it("does not write a new workflow over one that has the name already", async () => {
    await renderWith([workflow()]);
    await click("New workflow");
    const dialog = screen.getByRole("dialog", { name: "Save workflow" });
    fireEvent.change(screen.getByLabelText("Workflow name"), { target: { value: " Deploy " } });
    fireEvent.change(screen.getByLabelText("Step 1 prompt"), { target: { value: "Tag it" } });
    await click("Save");
    expect(
      within(dialog).getByText('A workflow named "Deploy" exists already. Use Edit to change it.'),
    ).toBeInTheDocument();
    expect(workflowSaveMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Workflow name"), { target: { value: "Deploy 2" } });
    await click("Save");
    expect(workflowSaveMock).toHaveBeenCalledWith(expect.objectContaining({ name: "Deploy 2" }));
  });

  it("sends a schedule back as it was and says so", async () => {
    await renderWith([
      workflow({
        steps_json: JSON.stringify([QUERY_STEP]),
        schedule: "0 9 * * 1",
        schedule_tz: "Europe/Berlin",
      }),
    ]);
    const dialog = openEdit();
    expect(
      within(dialog).getByText("Runs on a schedule: 0 9 * * 1 (Europe/Berlin). Saving keeps it."),
    ).toBeInTheDocument();
    await click("Save");
    expect(workflowSaveMock).toHaveBeenCalledWith(
      expect.objectContaining({ schedule: "0 9 * * 1", scheduleTz: "Europe/Berlin" }),
    );
  });

  it("sends no schedule for a workflow without one", async () => {
    await renderWith([workflow({ schedule: null, schedule_tz: null })]);
    const dialog = openEdit();
    expect(within(dialog).queryByText(/Runs on a schedule/)).toBeNull();
    await click("Save");
    const arg = workflowSaveMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(arg).sort()).toEqual(["name", "stepsJson"]);
  });
});

describe("Workflows — a failure is shown", () => {
  it("names the workflow and the reason when a run is refused", async () => {
    workflowRunMock.mockRejectedValue(new Error("no model is configured"));
    await renderWith([workflow()]);
    await click("Run workflow Deploy");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Run of Deploy failed: no model is configured",
    );
    expect(screen.getByRole("button", { name: "Run workflow Deploy" })).not.toBeDisabled();
  });

  it("shows the failed step's reason when the run itself ends in error", async () => {
    workflowRunMock.mockResolvedValue({
      runId: "r1",
      status: "error",
      dryRun: false,
      stepResults: [
        { label: "a", status: "error", error: "earlier, carried on" },
        { label: "b", status: "error", error: "Slack refused the message" },
      ],
    });
    await renderWith([workflow()]);
    await click("Run workflow Deploy");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Run of Deploy failed: Slack refused the message",
    );
  });

  it("shows it for a run with params too", async () => {
    workflowRunMock.mockResolvedValue({
      status: "error",
      dryRun: false,
      stepResults: [{ status: "error", error: "Slack refused the message" }],
    });
    await renderWith([workflow()]);
    await click("Run with params for Deploy");
    await click("Confirm run");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Run of Deploy failed: Slack refused the message",
    );
  });

  it("clears it with the next run, and shows nothing when that ends well", async () => {
    workflowRunMock.mockRejectedValueOnce(new Error("no model is configured"));
    workflowRunMock.mockResolvedValue({ status: "done", dryRun: false, stepResults: [] });
    await renderWith([workflow()]);
    await click("Run workflow Deploy");
    expect(screen.getByRole("alert")).toBeInTheDocument();
    await click("Run workflow Deploy");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows why a delete failed, and clears it with the next action", async () => {
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    workflowDeleteMock.mockRejectedValue("database is locked");
    await renderWith([workflow()]);
    await click("Delete workflow Deploy");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Delete of Deploy failed: database is locked",
    );
    openEdit();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
