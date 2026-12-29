import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useRolePacks } from "../../hooks/useRolePacks";
import { signInThroughBrowser } from "../../onboarding/browser-sign-in";
import {
  connectedIds,
  type Suggestion,
  servicesToConnect,
} from "../../onboarding/connect-suggestions";
import { plainError } from "../../pages/onboarding/onboarding-ui";
import { useNimbusStore } from "../../store";
import { SignInBody } from "./SignInBody";

const BUTTON =
  "px-3 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50 shrink-0";

interface Props {
  /** The gateway's `connector.listStatus` answer; null until there is one. */
  readonly statuses: unknown;
  readonly offline: boolean;
  /** A sign-in went through: read the status again. */
  readonly onSignedIn: () => void;
  readonly onClose: () => void;
}

/**
 * Settings → Connectors → "Connect another service": every built-in service that is not connected,
 * each with its own way to sign in. A sign-in is confirmed when `connector.auth` answers; the service
 * leaves the list when the gateway reports it connected, which is after its first sync.
 */
export function ConnectAnother({ statuses, offline, onSignedIn, onClose }: Props): ReactNode {
  const { catalog } = useRolePacks();
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);

  const answered = Array.isArray(statuses);
  const services = useMemo(
    () => (answered ? servicesToConnect(catalog, connectedIds(statuses)) : []),
    [answered, catalog, statuses],
  );

  useEffect(() => searchRef.current?.focus(), []);

  // Names what left the list because it is connected now.
  const before = useRef<readonly Suggestion[]>([]);
  useEffect(() => {
    const connected = connectedIds(statuses);
    const arrived = before.current.filter((s) => connected.has(s.id));
    before.current = services;
    if (arrived.length === 0) return;
    const names = arrived.map((s) => s.displayName).join(", ");
    setMessage(`${names} ${arrived.length === 1 ? "is" : "are"} connected.`);
    if (arrived.some((s) => s.id === openId)) {
      setOpenId(null);
      messageRef.current?.focus();
    }
  }, [services, statuses, openId]);

  const wanted = search.trim().toLowerCase();
  const shown = services.filter(
    (s) =>
      s.id === openId ||
      s.displayName.toLowerCase().includes(wanted) ||
      s.id.toLowerCase().includes(wanted),
  );

  return (
    <section
      aria-label="Connect another service"
      className="border border-[var(--color-border)] rounded-md p-4 space-y-3"
    >
      <div className="flex items-center gap-3">
        <input
          ref={searchRef}
          type="search"
          aria-label="Search services"
          placeholder="Search services"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 px-2 py-1 text-sm rounded border border-[var(--color-border)] bg-[var(--color-bg-subtle)]"
        />
        <button type="button" onClick={onClose} className={BUTTON}>
          Close
        </button>
      </div>
      <p ref={messageRef} role="status" tabIndex={-1} className="text-sm">
        {message}
      </p>
      {services.length === 0 && (
        <p className="text-sm text-[var(--color-text-muted)]">
          {answered && catalog !== null
            ? "Every service is connected."
            : "Nimbus has not said yet which services are connected."}
        </p>
      )}
      {services.length > 0 && shown.length === 0 && (
        <p className="text-sm text-[var(--color-text-muted)]">No service matches.</p>
      )}
      <ul className="divide-y divide-[var(--color-border)] max-h-96 overflow-y-auto">
        {shown.map((s) => (
          <ServiceRow
            key={s.id}
            service={s}
            open={s.id === openId}
            signedIn={signedIn.has(s.id)}
            offline={offline}
            onToggle={() => setOpenId(s.id === openId ? null : s.id)}
            onSignedIn={() => {
              setSignedIn((prev) => new Set(prev).add(s.id));
              onSignedIn();
            }}
          />
        ))}
      </ul>
    </section>
  );
}

function ServiceRow({
  service,
  open,
  signedIn,
  offline,
  onToggle,
  onSignedIn,
}: {
  readonly service: Suggestion;
  readonly open: boolean;
  readonly signedIn: boolean;
  readonly offline: boolean;
  readonly onToggle: () => void;
  readonly onSignedIn: () => void;
}): ReactNode {
  return (
    <li className="py-2 pr-2">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-sm font-medium">{service.displayName}</div>
          <div className="text-xs text-[var(--color-text-muted)]">{service.description}</div>
        </div>
        <button
          type="button"
          aria-label={`Set up ${service.displayName}`}
          aria-expanded={open}
          onClick={onToggle}
          className={BUTTON}
        >
          Set up
        </button>
      </div>
      {open && <SignIn service={service} {...{ signedIn, offline, onSignedIn }} />}
    </li>
  );
}

function SignIn({
  service,
  signedIn,
  offline,
  onSignedIn,
}: {
  readonly service: Suggestion;
  readonly signedIn: boolean;
  readonly offline: boolean;
  readonly onSignedIn: () => void;
}): ReactNode {
  if (signedIn) {
    return (
      <p className="text-xs mt-2">
        Signed in. Nimbus reads it at its next sync; if it is switched off in the list below, turn
        it on.
      </p>
    );
  }
  if (service.signIn === "browser") {
    return <BrowserSignIn {...{ service, offline, onSignedIn }} />;
  }
  return <SignInBody service={service} onConnected={onSignedIn} />;
}

/** One at a time, so that the owner knows which browser page belongs to it. */
function BrowserSignIn({
  service,
  offline,
  onSignedIn,
}: {
  readonly service: Suggestion;
  readonly offline: boolean;
  readonly onSignedIn: () => void;
}): ReactNode {
  // In the store, so that closing this section does not make room for a second sign-in.
  const running = useNimbusStore((s) => s.browserSignIn);
  const [error, setError] = useState<string | null>(null);

  const start = async (): Promise<void> => {
    if (running !== null) return;
    setError(null);
    try {
      if ((await signInThroughBrowser(service, onSignedIn)) === "signed-in") onSignedIn();
    } catch (e) {
      setError(plainError(e));
    }
  };

  return (
    <div className="mt-2 space-y-1">
      <button
        type="button"
        aria-label={`Sign in to ${service.displayName}`}
        disabled={offline || running !== null}
        onClick={() => void start()}
        className={BUTTON}
      >
        Sign in
      </button>
      {running !== null && (
        <div className="flex items-center gap-3">
          <p className="text-xs">
            {running.service === service.id
              ? `Finish signing in to ${service.displayName} in your browser.`
              : `${running.displayName} is waiting for you in the browser.`}
          </p>
          <button
            type="button"
            aria-label={`Stop waiting for ${running.displayName}`}
            onClick={running.stop}
            className={BUTTON}
          >
            Stop waiting
          </button>
        </div>
      )}
      {error !== null && (
        <p role="alert" className="text-xs text-[var(--color-danger-text)]">
          {error}
        </p>
      )}
    </div>
  );
}
