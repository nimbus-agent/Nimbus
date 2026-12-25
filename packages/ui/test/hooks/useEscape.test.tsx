import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FormDialog } from "../../src/components/chrome/FormDialog";
import { useEscape } from "../../src/hooks/useEscape";

afterEach(cleanup);

function Window({ close, isOpen }: { readonly close?: () => void; readonly isOpen?: boolean }) {
  useEscape(close, isOpen);
  return null;
}
const pressEscape = () => fireEvent.keyDown(document.body, { key: "Escape" });

describe("useEscape", () => {
  it("closes a form window from inside a field and from anywhere else", () => {
    const onClose = vi.fn();
    render(
      <FormDialog
        label="Create watcher"
        title="t"
        widthClass=""
        error={null}
        submitDisabled={false}
        submitText="Create"
        onSubmit={() => {}}
        onClose={onClose}
      >
        <input aria-label="Name" />
      </FormDialog>,
    );
    expect(screen.getByRole("dialog", { name: "Create watcher" })).toHaveAttribute(
      "aria-modal",
      "true",
    );
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Escape" });
    pressEscape();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("closes only the newest window, then the one under it", () => {
    const under = vi.fn();
    const top = vi.fn();
    const view = render(
      <>
        <Window close={under} />
        <Window close={top} />
      </>,
    );
    pressEscape();
    expect([under.mock.calls.length, top.mock.calls.length]).toEqual([0, 1]);
    view.rerender(<Window close={under} />);
    pressEscape();
    expect([under.mock.calls.length, top.mock.calls.length]).toEqual([1, 1]);
  });

  it("a window that must stay open keeps Escape; one that is not on screen does not", () => {
    const under = vi.fn();
    const view = render(
      <>
        <Window close={under} />
        <Window />
      </>,
    );
    pressEscape();
    expect(under).not.toHaveBeenCalled();
    view.rerender(
      <>
        <Window close={under} />
        <Window isOpen={false} />
      </>,
    );
    pressEscape();
    expect(under).toHaveBeenCalledTimes(1);
  });
});
