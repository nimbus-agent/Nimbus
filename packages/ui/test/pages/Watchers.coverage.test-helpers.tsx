import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect } from "vitest";
import { callMock } from "../../src/ipc/__mocks__/client";
import { Watchers } from "../../src/pages/Watchers";

/** What an older gateway lists: more than the one relation a watcher can fire with. */
export const CANDIDATES = [
  { relation: "owned_by", description: "Owned by the target", underlyingRelationTypes: [] },
  { relation: "upstream_of", description: "Feeds into the target", underlyingRelationTypes: [] },
];

function stubList(rows: unknown[]): void {
  callMock.mockImplementation(async (method: string) => {
    if (method === "watcher.list") return { watchers: rows };
    throw new Error(`unexpected method: ${method}`);
  });
}

export function listCalls(): number {
  return callMock.mock.calls.filter(([m]) => m === "watcher.list").length;
}

export async function renderPage(rows: unknown[] = []): Promise<void> {
  stubList(rows);
  render(
    <MemoryRouter>
      <Watchers />
    </MemoryRouter>,
  );
  await waitFor(() => expect(listCalls()).toBe(1));
  await act(async () => {});
}

export async function openDialog(): Promise<HTMLElement> {
  await renderPage();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "New watcher" }));
  });
  return screen.getByRole("dialog", { name: "Create watcher" });
}

export function enableGraph(): void {
  fireEvent.click(screen.getByLabelText("Narrow with a graph predicate"));
}

export function fillTargets(type: string, id: string): void {
  fireEvent.change(screen.getByLabelText("Target entity type"), { target: { value: type } });
  fireEvent.change(screen.getByLabelText("Target entity ID"), { target: { value: id } });
}

export async function submit(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
}
