import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FormDialog } from "../../src/components/chrome/FormDialog";
import { WizardDialog } from "../../src/components/settings/data/wizard-chrome";
import { useModal } from "../../src/hooks/useModal";

afterEach(cleanup);

function Window({ close, isOpen }: { readonly close?: () => void; readonly isOpen?: boolean }) {
  useModal(close, isOpen);
  return null;
}
const pressEscape = () => fireEvent.keyDown(document.body, { key: "Escape" });

describe("useModal", () => {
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

  it("moves focus into the window, keeps Tab inside it, and gives focus back", () => {
    const form = (
      <FormDialog
        label="Create watcher"
        title="t"
        widthClass=""
        error={null}
        submitDisabled={false}
        submitText="Create"
        onSubmit={() => {}}
        onClose={() => {}}
      >
        <input aria-label="Name" />
      </FormDialog>
    );
    const page = (dialog: ReactNode) => (
      <>
        <button type="button">Opener</button>
        {dialog}
      </>
    );
    const view = render(page(null));
    const opener = screen.getByText("Opener");
    opener.focus();
    view.rerender(page(form));
    const name = screen.getByLabelText("Name");
    const submit = screen.getByText("Create");
    expect(name).toHaveFocus();
    fireEvent.keyDown(name, { key: "Tab", shiftKey: true });
    expect(submit).toHaveFocus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(name).toHaveFocus();
    // Between the ends the browser moves the focus itself.
    screen.getByText("Cancel").focus();
    expect(fireEvent.keyDown(screen.getByText("Cancel"), { key: "Tab" })).toBe(true);
    // Focus that got out comes back.
    opener.focus();
    fireEvent.keyDown(opener, { key: "Tab" });
    expect(name).toHaveFocus();
    view.rerender(page(null));
    expect(opener).toHaveFocus();
  });

  it("a window with no control takes the focus itself", () => {
    render(
      <WizardDialog testId="w" onEscape={undefined}>
        <p>Creating backup…</p>
      </WizardDialog>,
    );
    const dialog = screen.getByTestId("w");
    expect(dialog).toHaveFocus();
    expect(fireEvent.keyDown(dialog, { key: "Tab" })).toBe(false);
    expect(dialog).toHaveFocus();
  });
});
