import { act, fireEvent, screen, within } from "@testing-library/react";

/** Presses a button of the app's own "are you sure?" dialog, which has to be on screen with this title. */
export async function answerDialog(title: string, button: string): Promise<void> {
  const dialog = await screen.findByRole("dialog", { name: title });
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: button }));
  });
}
