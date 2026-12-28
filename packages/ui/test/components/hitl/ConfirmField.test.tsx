import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmField } from "../../../src/components/hitl/HitlPopupPage/ConfirmField";

function renderField(onTyped = vi.fn()) {
  render(
    <ConfirmField
      confirmText="delete prod"
      typed=""
      disabled={false}
      inputRef={createRef<HTMLInputElement>()}
      onTyped={onTyped}
    />,
  );
  return screen.getByLabelText("Type the text above to enable Approve");
}

describe("ConfirmField", () => {
  it("swallows Enter, so it never approves a confirm prompt", () => {
    const input = renderField();
    const enter = createEvent.keyDown(input, { key: "Enter" });
    fireEvent(input, enter);
    expect(enter.defaultPrevented).toBe(true);
  });

  it("leaves every other key alone and reports what is typed", () => {
    const onTyped = vi.fn();
    const input = renderField(onTyped);
    const key = createEvent.keyDown(input, { key: "a" });
    fireEvent(input, key);
    expect(key.defaultPrevented).toBe(false);
    fireEvent.change(input, { target: { value: "delete" } });
    expect(onTyped).toHaveBeenCalledWith("delete");
    expect(screen.getByTestId("confirm-text")).toHaveTextContent("delete prod");
  });
});
