export const TTY = { stdin: true, stdout: true };

type Call = [string, unknown];

export function fake(impl: (m: string, p: unknown) => unknown) {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      call: async <T>(m: string, p?: unknown): Promise<T> => {
        calls.push([m, p]);
        return impl(m, p) as T;
      },
    },
  };
}

export function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, s: { out: (x: string) => out.push(x), err: (x: string) => err.push(x) } };
}

export const ROW = {
  id: "cap_aaaa",
  actionType: "jira.comment.add",
  wave: 2,
  typedConfirm: false,
  label: "claude-code",
  labelSource: "declared",
  summary: "comment on PROJ-1",
  createdAt: 1_000,
  expiresAt: 1_000 + 3_600_000,
};

export const NO_TTY = { stdin: false, stdout: false };
