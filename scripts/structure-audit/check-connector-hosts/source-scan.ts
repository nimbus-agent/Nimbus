/**
 * Reads one TypeScript source for the hosts it names, the command lines it runs and the config it reads.
 *
 * TypeScript's parser rather than a regex over the file: a comment is not a call, and only a parser
 * knows where comments and template substitutions are. Through the `typescript-compiler-api` alias
 * for the reason scripts/cleanup/strip-comments.ts gives.
 */

import ts from "typescript-compiler-api";

export interface SourceScan {
  /** Network entries from URLs, in the form a manifest uses: `host`, or `host:port` when not 443. */
  readonly hosts: readonly string[];
  /** Whole literals that look like a hostname. Their port is unknown unless they state one. */
  readonly bareHosts: readonly string[];
  readonly dynamicUrls: readonly string[];
  readonly configHostEnv: readonly string[];
  readonly cliCommands: readonly string[];
  readonly shellsOut: boolean;
  readonly relativeImports: readonly string[];
}

const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]*):\/\/([^\s"'`/?#<>()\\,;]+)/gi;
const SCHEME_AT_END = /\b([a-z][a-z0-9+.-]*):\/\/$/i;
/** These name a local file or an inline value, not a host. */
const NOT_NETWORK_SCHEMES = new Set(["file", "fileb", "data"]);
const BARE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|dev|app|co|ai|me|us|uk|de|eu|gg|cloud|so|info|edu|gov|biz|xyz|tech|sh|fm|tv|in|jp|fr|ca|au)(?::\d{1,5})?$/i;
const CONFIG_HOST_ENV = /^[A-Z][A-Z0-9_]*_(?:URL|HOST|BASE|SITE)$/;
const SHELL_OUT_IMPORT = /(?:^|\/)(?:run-cli-json|nimbus-spawn)\.ts$|^(?:node:)?child_process$/;
const CLI_WORD = /^[a-z][a-z0-9-]*$/;
/** For these the second word picks the service, and so the host. */
const CLI_BINARIES = new Set([
  "aws",
  "az",
  "bq",
  "gcloud",
  "gsutil",
  "kubectl",
  "pulumi",
  "terraform",
]);
/** Connector default ports for the schemes it might name. An unknown one cannot match a list. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  http: "80",
  ws: "80",
  https: "443",
  wss: "443",
  imap: "143",
  imaps: "993",
  smtp: "25",
  smtps: "465",
};

/** The same form as `networkEntryFromUrl`: a bare entry means 443. */
function networkEntry(scheme: string, authority: string): string | null {
  let url: URL;
  try {
    url = new URL(`${scheme}://${authority}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host === "") return null;
  const port = url.port !== "" ? url.port : (DEFAULT_PORTS[scheme.toLowerCase()] ?? "?");
  return port === "443" ? host : `${host}:${port}`;
}

function endsWithNetworkScheme(text: string): boolean {
  const scheme = SCHEME_AT_END.exec(text)?.[1];
  return scheme !== undefined && !NOT_NETWORK_SCHEMES.has(scheme.toLowerCase());
}

/**
 * `endsAtSubstitution` is true for a template piece a `${...}` follows. A host running into one may
 * be whole (`https://api.foo.com${path}`) or a fragment (`https://api.${site}`). A trailing `.`,
 * `-` or `:`, or no dot at all, means a fragment. Anything else is treated as whole, so a misread
 * template fails loudly here rather than passing silently.
 */
function readUrlsInText(
  text: string,
  endsAtSubstitution: boolean,
): { readonly entries: string[]; readonly dynamic: boolean } {
  const entries: string[] = [];
  let dynamic = endsAtSubstitution && endsWithNetworkScheme(text);
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const scheme = match[1] ?? "";
    const authority = match[2] ?? "";
    if (NOT_NETWORK_SCHEMES.has(scheme.toLowerCase())) continue;
    const atEnd = match.index + match[0].length === text.length;
    if (endsAtSubstitution && atEnd && (/[.\-:]$/.test(authority) || !authority.includes("."))) {
      dynamic = true;
      continue;
    }
    const entry = networkEntry(scheme, authority.replace(/[.:]+$/, ""));
    if (entry !== null) entries.push(entry);
  }
  return { entries, dynamic };
}

function moduleSpecifierOf(node: ts.Node): string | null {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier.text;
  }
  if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteral(node.arguments[0])
  ) {
    return node.arguments[0].text;
  }
  return null;
}

function isBunSpawn(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Bun" &&
    (node.name.text === "spawn" || node.name.text === "spawnSync")
  );
}

/**
 * A bare `https://` that is compared against, or that sits in an array of schemes, is checking a URL
 * rather than building one. Every connector importing `join-api-path.ts` has the first shape.
 */
function isSchemeCheckNotBuild(parent: ts.Node | undefined): boolean {
  if (parent === undefined) return false;
  if (ts.isArrayLiteralExpression(parent)) return true;
  if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
    return ["startsWith", "endsWith", "includes", "indexOf", "replace"].includes(
      parent.expression.name.text,
    );
  }
  if (ts.isBinaryExpression(parent)) {
    return [
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ].includes(parent.operatorToken.kind);
  }
  return false;
}

function isModuleSpecifier(parent: ts.Node | undefined): boolean {
  return (
    parent !== undefined &&
    (ts.isImportDeclaration(parent) ||
      ts.isExportDeclaration(parent) ||
      ts.isExternalModuleReference(parent))
  );
}

/** A list of write-scope kinds or tool names is data, not a command. */
function isKnownDataArray(parent: ts.Node | undefined): boolean {
  if (parent === undefined) return false;
  if (ts.isPropertyAssignment(parent)) return parent.name.getText() === "scopeKinds";
  const target = ts.isAsExpression(parent) ? parent.parent : parent;
  return (
    target !== undefined &&
    ts.isVariableDeclaration(target) &&
    target.name.getText().endsWith("_TOOL_NAMES")
  );
}

function stringValue(node: ts.Expression | undefined): string | null {
  return node !== undefined &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null;
}

/**
 * `["aws", "ecs", ...]` is `aws ecs`. `["ecs", ...]`, the argument to a wrapper that prepends the
 * binary, is `ecs`, which is how `awsJson(["s3", "ls"])` shows up as a new command. Spreads ahead of
 * the first string are skipped, for `[...kubectlBase(), "scale", ...]`.
 */
function cliCommandOf(node: ts.ArrayLiteralExpression): string | null {
  const start = node.elements.findIndex((e) => !ts.isSpreadElement(e));
  const first = stringValue(node.elements[start]);
  if (first === null || !CLI_WORD.test(first)) return null;
  const second = stringValue(node.elements[start + 1]);
  return CLI_BINARIES.has(first) && second !== null && CLI_WORD.test(second)
    ? `${first} ${second}`
    : first;
}

export function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

export function scanSource(source: string): SourceScan {
  const file = ts.createSourceFile(
    "scan.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const hosts = new Set<string>();
  const bareHosts = new Set<string>();
  const dynamicUrls = new Set<string>();
  const configHostEnv = new Set<string>();
  const cliCommands = new Set<string>();
  const relativeImports: string[] = [];
  let shellsOut = false;

  const readTemplate = (node: ts.TemplateExpression): void => {
    const pieces = [node.head, ...node.templateSpans.map((span) => span.literal)];
    let dynamic = false;
    for (const piece of pieces) {
      const read = readUrlsInText(piece.text, !ts.isTemplateTail(piece));
      for (const entry of read.entries) hosts.add(entry);
      if (read.dynamic) dynamic = true;
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the marker written in a signal, not a placeholder.
    if (dynamic) dynamicUrls.add(pieces.map((piece) => piece.text).join("${}"));
  };

  const readLiteral = (text: string, parent: ts.Node | undefined): void => {
    for (const entry of readUrlsInText(text, false).entries) hosts.add(entry);
    if (endsWithNetworkScheme(text) && !isSchemeCheckNotBuild(parent)) dynamicUrls.add(text);
    if (BARE_HOST.test(text) && !isModuleSpecifier(parent)) bareHosts.add(text.toLowerCase());
    if (CONFIG_HOST_ENV.test(text)) configHostEnv.add(text);
  };

  const visit = (node: ts.Node): void => {
    const specifier = moduleSpecifierOf(node);
    if (specifier !== null) {
      if (SHELL_OUT_IMPORT.test(specifier)) shellsOut = true;
      if (specifier.startsWith(".")) relativeImports.push(specifier);
    }
    if (isBunSpawn(node)) shellsOut = true;
    if (ts.isTemplateExpression(node)) readTemplate(node);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      readLiteral(node.text, node.parent);
    }
    if (ts.isArrayLiteralExpression(node) && !isKnownDataArray(node.parent)) {
      const command = cliCommandOf(node);
      if (command !== null) cliCommands.add(command);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  return {
    hosts: sorted(hosts),
    bareHosts: sorted(bareHosts),
    dynamicUrls: sorted(dynamicUrls),
    configHostEnv: sorted(configHostEnv),
    cliCommands: sorted(cliCommands),
    shellsOut,
    relativeImports,
  };
}
