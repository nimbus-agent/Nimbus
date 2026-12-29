import type { ReactNode } from "react";
import type { Suggestion } from "../../onboarding/connect-suggestions";
import { AtlassianForm } from "../onboarding/AtlassianForm";
import { TokenForm } from "../onboarding/TokenForm";

/**
 * How a service that does not sign in through the browser is set up: its form, or its command. The
 * command does not always sign in (a billing reader's names the settings to store instead), so the
 * text promises neither.
 */
export function SignInBody({
  service,
  onConnected,
}: {
  readonly service: Suggestion;
  readonly onConnected: () => void;
}): ReactNode {
  const { id, displayName, signIn } = service;
  if (signIn === "atlassian") {
    return <AtlassianForm serviceId={id} displayName={displayName} onConnected={onConnected} />;
  }
  if (signIn === "token") {
    return <TokenForm serviceId={id} displayName={displayName} onConnected={onConnected} />;
  }
  if (signIn === "local") {
    return (
      <div style={{ fontSize: 11, marginTop: 6 }}>
        Nothing to sign in to: Nimbus reads this on your computer.
      </div>
    );
  }
  return (
    <>
      <div style={{ fontSize: 11, marginTop: 6 }}>Set up from a terminal:</div>
      <code style={{ fontSize: 11, userSelect: "all" }}>{`nimbus connector auth ${id}`}</code>
      <div style={{ fontSize: 11, marginTop: 4, color: "var(--color-fg-muted)" }}>
        It signs you in, or says what to set up instead.
      </div>
    </>
  );
}
