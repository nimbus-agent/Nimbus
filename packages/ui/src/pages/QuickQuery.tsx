import { getCurrentWindow } from "@tauri-apps/api/window";
import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from "react";
import { useQuickAnswer } from "../hooks/useQuickAnswer";
import { useNimbusStore } from "../store";

/** How long closing waits for the gateway to hear that the answer is no longer wanted. */
const STOP_GRACE_MS = 300;

/** The answer so far, what went wrong, or a word about what belongs here. */
function AnswerText() {
  const tokens = useNimbusStore((s) => s.tokens);
  const error = useNimbusStore((s) => s.answerError);
  const waiting = useNimbusStore((s) => s.streamId !== null && s.doneAt === null);
  if (tokens.length === 0 && error === null) {
    return (
      <span style={{ opacity: 0.4 }}>
        {waiting ? "Waiting for the answer…" : "Streaming response appears here…"}
      </span>
    );
  }
  return (
    <>
      {tokens.join("")}
      {error === null ? null : (
        <p role="alert" style={{ color: "var(--color-error)" }}>
          {error}
        </p>
      )}
    </>
  );
}

export function QuickQuery() {
  const [prompt, setPrompt] = useState("");
  const streamId = useNimbusStore((s) => s.streamId);
  const modelLabel = useNimbusStore((s) => s.modelLabel);
  const { ask, stop } = useQuickAnswer();
  const promptRef = useRef<HTMLInputElement>(null);

  // Focused imperatively rather than with the `autoFocus` attribute. This window exists only to
  // take one question, so the caret belongs in the box the moment it opens -- but `autoFocus`
  // is an accessibility smell precisely because it steals focus from wherever the reader was, and
  // that objection does not apply to a spotlight window that just appeared with nothing else in it.
  useEffect(() => {
    promptRef.current?.focus();
  }, []);

  const close = useCallback(async () => {
    // Nobody reads the rest of the answer, so the model stops; a silent gateway holds up nothing.
    await Promise.race([stop(), new Promise((done) => setTimeout(done, STOP_GRACE_MS))]);
    await getCurrentWindow().close();
  }, [stop]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void close();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [close]);

  const onSubmit = (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (prompt.trim()) void ask(prompt);
  };

  return (
    <div
      style={{
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        background: "var(--color-surface)",
      }}
    >
      <form onSubmit={onSubmit} style={{ borderBottom: "1px solid var(--color-border)" }}>
        <input
          ref={promptRef}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Ask Nimbus…"
          style={{
            width: "100%",
            padding: "16px 18px",
            background: "transparent",
            border: "none",
            outline: "none",
            color: "var(--color-fg)",
            fontSize: 15,
            boxSizing: "border-box",
          }}
        />
      </form>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          whiteSpace: "pre-wrap",
          padding: "14px 18px",
          fontSize: 13,
          lineHeight: 1.55,
          color: "var(--color-fg)",
          opacity: 0.9,
        }}
      >
        <AnswerText />
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          padding: "8px 14px",
          fontSize: 11,
          borderTop: "1px solid var(--color-border)",
          opacity: 0.55,
          fontFamily: "monospace",
        }}
      >
        <span>⏎ submit · Esc close{streamId ? ` · ${streamId}` : ""}</span>
        <span>{modelLabel ?? ""}</span>
      </div>
    </div>
  );
}
