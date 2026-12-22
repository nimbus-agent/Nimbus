import { useEffect, useMemo, useState } from "react";
import zxcvbn from "zxcvbn";

/** The new backup passphrase and its confirmation, dropped when the wizard goes away. */
export function usePassphrase() {
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");

  useEffect(() => {
    return () => {
      setPassphrase("");
      setConfirmPassphrase("");
    };
  }, []);

  const score = useMemo(
    () => (passphrase.length === 0 ? 0 : zxcvbn(passphrase).score),
    [passphrase],
  );
  const valid = passphrase.length >= 12 && passphrase === confirmPassphrase && score >= 3;

  return { passphrase, setPassphrase, confirmPassphrase, setConfirmPassphrase, score, valid };
}
