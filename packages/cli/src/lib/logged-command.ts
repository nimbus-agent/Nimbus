/**
 * What the CLI log keeps of a command line: the command's name, the names of its options and how
 * many other words there were. Never a value: `vault set <key> <value>`, `connector auth --token`
 * and `data export --passphrase` carry secrets, and the words of `ask` or `search` are private.
 */
export type LoggedCommand = {
  readonly command: string;
  readonly options: readonly string[];
  /** Words that are neither the command nor an option's name; option values are among them. */
  readonly values: number;
};

/** The spelling of every option Nimbus has. A value that merely starts with dashes rarely fits it. */
const OPTION_NAME = /^--?[a-z][a-z0-9-]{0,39}$/;

type Words = { readonly options: string[]; readonly values: string[] };

/** Every word after the command, sorted into option names and values. */
function sortWords(words: readonly string[]): Words {
  const options: string[] = [];
  const values: string[] = [];
  let ownOptions = true;
  for (const word of words) {
    // After `--` comes another program's command line.
    if (word === "--") {
      ownOptions = false;
      continue;
    }
    const eq = word.indexOf("=");
    const name = eq === -1 ? word : word.slice(0, eq);
    if (!ownOptions || !OPTION_NAME.test(name)) {
      values.push(word);
      continue;
    }
    options.push(name);
    if (eq !== -1) values.push(word.slice(eq + 1));
  }
  return { options, values };
}

export function loggedCommand(
  argv: readonly string[],
  isKnownCommand: (command: string) => boolean,
): LoggedCommand {
  const [first, ...rest] = argv;
  if (first === undefined) return { command: "", options: [], values: 0 };
  const { options, values } = sortWords(rest);
  return isKnownCommand(first)
    ? { command: first, options, values: values.length }
    : { command: "(not a command)", options, values: values.length + 1 };
}

/** Shorter words are ordinary ones (`set`, `on`); replacing them would make a message unreadable. */
const MIN_VALUE_LENGTH = 5;

/** An error's text for the log: a message may quote the command line (`unexpected argument: …`). */
export function withoutValues(text: string, argv: readonly string[]): string {
  const { values } = sortWords(argv);
  return values
    .filter((v) => v.length >= MIN_VALUE_LENGTH)
    .toSorted((a, b) => b.length - a.length)
    .reduce((t, v) => t.replaceAll(v, "<value>"), text);
}
